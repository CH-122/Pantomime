import {
  createElement,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react';
import {
  toWireSnapshot,
  type ActHistoryEntry,
  type ActResultStatus,
  type AgentAct,
  type AgentEmbedOptions,
  type AgentLoopState,
  type ConversationTurn,
  type LoopCheckpoint,
  type PageRegion,
  type RuntimeDecision,
} from '@pantomime/agent-protocol';
import { readHandoffSessionFromLocation } from '../route/routeUtils';
import { scanA11yTree } from '../a11y/scanA11yTree';
import {
  mergeRegionsIntoSnapshot,
  scanPageRegions,
} from '../a11y/scanPageRegions';
import { postChat, postGoalContinuation } from '../chat/client';
import { AgentFocusFrame } from '../cursor/AgentFocusFrame';
import { UiExecutor } from '../executor/uiExecutor';
import {
  actInvalidatesSnapshotReuse,
  historyFailed,
  historyIssued,
  historyObserved,
  statusFromEntry,
} from './actHistory';
import { buildConversationPayload } from './conversationPayload';
import {
  enhanceMermaidDiagrams,
  renderMarkdown,
  statusLabelFromPhase,
} from './renderMarkdown';
import { isSnapshotThin, waitForPageReady } from './pageReady';
import {
  buildConfirmMessage,
  classifyActRisk,
  riskClassLabel,
  riskGrantLabel,
  SessionConfirmAllowlist,
  type RiskClass,
} from './confirmPolicy';
import {
  checkpointRouteAllowsResume,
  claimLoopOwnership,
  clearLocalCheckpoint,
  clearNavigationHandoff,
  clearSourceYielded,
  consumeResumePermit,
  scheduleClearHandoffIfStillOwner,
  createWidgetInstanceId,
  currentPageRoute,
  isForeignLoopOwner,
  loadResumeCheckpoint,
  markCheckpointIdle,
  markNavigationHandoff,
  markNeedsResume,
  markOwnerUnloadResume,
  markSourceYielded,
  persistSessionId,
  putServerCheckpoint,
  releaseLoopOwnership,
  resolveSessionId,
  saveLocalCheckpoint,
  subscribeLoopClaims,
  waitForForeignClaim,
} from './sessionCheckpoint';
import './styles.css';

const WELCOME_TEXT =
  '你好。我会读取当前页控件（a11y），逐步帮你操作。试试：「当前页有什么」或直接说想做的事。';

/** 卸载 / 新开闭环时递增，作废仍在跑的旧 runActLoop */
let actLoopGeneration = 0;

interface AskChoice {
  id: string;
  label: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'bot' | 'system' | 'activity';
  text: string;
  /** activity：工具短名，如 click / scan / hover */
  tool?: string;
  /** ask 结构化选项（如规划路径 / 协助操作） */
  choices?: AskChoice[];
}

export interface WidgetPosition {
  left: number;
  top: number;
}

export interface AgentWidgetProps extends AgentEmbedOptions {
  /** 挂载后默认展开，默认 false（收起为 FAB） */
  defaultOpen?: boolean;
  /** 是否可拖动，默认 true；false 时固定 */
  draggable?: boolean;
  /** 是否用 localStorage 记住位置，默认 true */
  persistPosition?: boolean;
  /** 初始位置（top-left）；开启持久化且有缓存时缓存优先 */
  position?: WidgetPosition;
}

interface DragSession {
  pointerId: number;
  startX: number;
  startY: number;
  origLeft: number;
  origTop: number;
  width: number;
  height: number;
  moved: boolean;
  /** 拖动的是展开面板时，需换算回 FAB 锚点再持久化 */
  isPanel: boolean;
}

const FAB_SIZE = 52;
const VIEW_MARGIN = 8;
const FAB_DEFAULT_INSET = 20;
const DRAG_THRESHOLD = 5;
/** 与 styles.css `.agent-widget` 宽度上限一致 */
const PANEL_WIDTH = 380;
/** 面板理想高度上限；实际还会被可用视口裁切 */
const PANEL_MAX_HEIGHT = 560;
const PANEL_MIN_HEIGHT = 160;
const STORAGE_PREFIX = 'pantomime-agent-widget-pos';

function newId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function storageKey(platformId: string) {
  return `${STORAGE_PREFIX}:${platformId}`;
}

function clampPos(
  pos: WidgetPosition,
  width: number,
  height: number,
): WidgetPosition {
  const maxL = Math.max(VIEW_MARGIN, window.innerWidth - width - VIEW_MARGIN);
  const maxT = Math.max(VIEW_MARGIN, window.innerHeight - height - VIEW_MARGIN);
  return {
    left: Math.min(maxL, Math.max(VIEW_MARGIN, pos.left)),
    top: Math.min(maxT, Math.max(VIEW_MARGIN, pos.top)),
  };
}

/** 底边锚定：可用高度 = 视口顶边距到面板底边之间 */
function panelMaxHeightFromBottom(bottomInset: number): number {
  const available = window.innerHeight - bottomInset - VIEW_MARGIN;
  return Math.min(PANEL_MAX_HEIGHT, Math.max(PANEL_MIN_HEIGHT, available));
}

/** left/top 自由定位：整板须落在视口上下 margin 内 */
function panelMaxHeightForXy(): number {
  return Math.min(
    PANEL_MAX_HEIGHT,
    Math.max(PANEL_MIN_HEIGHT, window.innerHeight - VIEW_MARGIN * 2),
  );
}

/** 与 CSS 一致的面板占位尺寸，禁止用 FAB 的 52px 去估算 */
function estimatePanelSize() {
  return {
    width: Math.min(
      PANEL_WIDTH,
      Math.max(160, window.innerWidth - VIEW_MARGIN * 2),
    ),
    height: panelMaxHeightForXy(),
  };
}

function defaultFabPos(): WidgetPosition {
  return {
    left: window.innerWidth - FAB_SIZE - FAB_DEFAULT_INSET,
    top: window.innerHeight - FAB_SIZE - FAB_DEFAULT_INSET,
  };
}

/** FAB 水平吸附到最近左右边，垂直只做视口钳制 */
function snapFabToEdge(pos: WidgetPosition): WidgetPosition {
  const clamped = clampPos(pos, FAB_SIZE, FAB_SIZE);
  const centerX = clamped.left + FAB_SIZE / 2;
  const snapLeft = centerX < window.innerWidth / 2;
  return {
    left: snapLeft
      ? VIEW_MARGIN
      : Math.max(VIEW_MARGIN, window.innerWidth - FAB_SIZE - VIEW_MARGIN),
    top: clamped.top,
  };
}

/**
 * 面板边距锚定：底边始终贴 FAB 底边（向上长），水平跟 FAB 左右侧。
 * 配合动态 maxHeight，避免顶栏/输入区被裁出视口。
 */
interface PanelEdges {
  left: number | 'auto';
  right: number | 'auto';
  top: number | 'auto';
  bottom: number | 'auto';
}

function fabToPanelEdges(fab: WidgetPosition): PanelEdges {
  const anchorRight = fab.left + FAB_SIZE / 2 >= window.innerWidth / 2;
  const bottom = Math.max(VIEW_MARGIN, window.innerHeight - fab.top - FAB_SIZE);
  return {
    left: anchorRight ? 'auto' : Math.max(VIEW_MARGIN, fab.left),
    right: anchorRight
      ? Math.max(VIEW_MARGIN, window.innerWidth - fab.left - FAB_SIZE)
      : 'auto',
    top: 'auto',
    bottom,
  };
}

/** 面板位置 → 收起后的 FAB 落点（贴面板近侧边 + 底边），再由调用方吸附 */
function panelToFabPos(
  panel: WidgetPosition,
  panelW: number,
  panelH: number,
): WidgetPosition {
  const preferLeft = panel.left + panelW / 2 < window.innerWidth / 2;
  return clampPos(
    {
      left: preferLeft ? panel.left : panel.left + panelW - FAB_SIZE,
      top: panel.top + panelH - FAB_SIZE,
    },
    FAB_SIZE,
    FAB_SIZE,
  );
}

function loadPos(platformId: string, persist: boolean): WidgetPosition | null {
  if (!persist) return null;
  try {
    const raw = localStorage.getItem(storageKey(platformId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as WidgetPosition;
    if (!Number.isFinite(parsed?.left) || !Number.isFinite(parsed?.top)) {
      return null;
    }
    return snapFabToEdge(parsed);
  } catch {
    return null;
  }
}

function saveFabPos(platformId: string, persist: boolean, pos: WidgetPosition) {
  if (!persist) return;
  try {
    localStorage.setItem(
      storageKey(platformId),
      JSON.stringify(snapFabToEdge(pos)),
    );
  } catch {
    /* private mode / quota */
  }
}

function resolveInitialPos(
  platformId: string,
  persistPosition: boolean,
  position: WidgetPosition | undefined,
): WidgetPosition | null {
  if (persistPosition) {
    const stored = loadPos(platformId, true);
    if (stored) return stored;
  }
  if (position) return snapFabToEdge(position);
  return null;
}

/**
 * 可嵌入宿主的操作助手 Widget。
 * v2：扫描精简 a11y tree → 服务端单步决策 → 本地执行 → 再扫描（闭环）。
 * 使用 createElement 而非 JSX，避免被宿主 Vue JSX 插件误编译。
 */
export function AgentWidget(props: AgentWidgetProps): ReactElement {
  const {
    platformId,
    apiBaseUrl,
    sessionId,
    hostActions,
    routerPush,
    getRoute,
    locale,
    maxActTurns = 32,
    resumeHandoff = true,
    focusFrame = true,
    defaultOpen = false,
    draggable = true,
    persistPosition = true,
    position: initialPosition,
  } = props;

  const [resolvedSessionId, setResolvedSessionId] = useState(() =>
    resolveSessionId(platformId, sessionId),
  );
  const hostSessionLocked = Boolean(sessionId?.trim());

  useEffect(() => {
    setResolvedSessionId(resolveSessionId(platformId, sessionId));
  }, [platformId, sessionId]);

  const [open, setOpen] = useState(defaultOpen);
  const [pos, setPos] = useState<WidgetPosition | null>(() =>
    resolveInitialPos(platformId, persistPosition, initialPosition),
  );
  /** 非 null 时面板用边距锚定（底贴 FAB、水平跟侧），配合动态 maxHeight 向上长 */
  const [panelEdges, setPanelEdges] = useState<PanelEdges | null>(() => {
    if (!defaultOpen) return null;
    const fab =
      resolveInitialPos(platformId, persistPosition, initialPosition) ??
      defaultFabPos();
    return fabToPanelEdges(fab);
  });
  const [dragging, setDragging] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: newId(),
      role: 'bot',
      text: WELCOME_TEXT,
    },
  ]);
  const [pendingAct, setPendingAct] = useState<{
    act: AgentAct;
    confirmMessage?: string;
    risk: RiskClass;
    goal: string;
    taskId: string;
    args: Record<string, unknown>;
    history: ActHistoryEntry[];
    turn: number;
  } | null>(null);
  /** 未贴底时显示「回到底部」（豆包/DeepSeek 风格） */
  const [showJumpBottom, setShowJumpBottom] = useState(false);
  const confirmAllowRef = useRef(
    new SessionConfirmAllowlist({
      platformId,
      sessionId: resolvedSessionId,
    }),
  );

  useEffect(() => {
    confirmAllowRef.current.rebind(resolvedSessionId);
  }, [resolvedSessionId]);

  const executorRef = useRef<UiExecutor | null>(null);
  const focusFrameRef = useRef<AgentFocusFrame | null>(null);
  const loopAbortRef = useRef(false);
  const streamingBotIdRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
  /** 默认跟随最新消息；用户上滑后关闭，点「回到底部」或发送后重新打开 */
  const stickToBottomRef = useRef(true);
  /** 程序滚动时忽略 scroll 事件，避免误判为用户离开底部 */
  const programmaticScrollRef = useRef(false);
  const chatMessagesRef = useRef<ChatMessage[]>(messages);
  const dragRef = useRef<DragSession | null>(null);
  /** FAB 用 left/top；面板在边距锚定未拖动前用 panelEdges */
  const posRef = useRef<WidgetPosition | null>(pos);
  const panelEdgesRef = useRef<PanelEdges | null>(panelEdges);
  /** 供 pagehide 同步落盘 */
  const handoffRef = useRef<{
    goal: string;
    taskId: string;
    args: Record<string, unknown>;
    loop: AgentLoopState;
    active: boolean;
    /** 上一轮 ask 追问；有追问 ≠ 下一句一定在答 */
    pendingAsk?: string;
  } | null>(null);
  const resumeStartedRef = useRef(false);
  const serverWarnRef = useRef(false);
  /** 本页实例 id：新标签接管后首页据此停环 */
  const instanceIdRef = useRef(createWidgetInstanceId());
  const yieldedRef = useRef(false);

  function readRoute(): string {
    return currentPageRoute(getRoute);
  }

  function setSurfacePos(next: WidgetPosition | null) {
    posRef.current = next;
    setPos(next);
  }

  function setPanelEdgePos(next: PanelEdges | null) {
    panelEdgesRef.current = next;
    setPanelEdges(next);
  }

  function resolveOpenMaxHeight(edges: PanelEdges | null): number {
    if (edges && typeof edges.bottom === 'number') {
      return panelMaxHeightFromBottom(edges.bottom);
    }
    return panelMaxHeightForXy();
  }

  function positionStyle(): CSSProperties {
    const base: CSSProperties = { pointerEvents: 'auto' };
    if (open && panelEdges) {
      return {
        ...base,
        left: panelEdges.left,
        right: panelEdges.right,
        top: panelEdges.top,
        bottom: panelEdges.bottom,
        maxHeight: resolveOpenMaxHeight(panelEdges),
      };
    }
    if (open) {
      const style: CSSProperties = {
        ...base,
        maxHeight: resolveOpenMaxHeight(null),
      };
      if (pos) {
        style.left = pos.left;
        style.top = pos.top;
        style.right = 'auto';
        style.bottom = 'auto';
      }
      return style;
    }
    if (!pos) return base;
    return {
      ...base,
      left: pos.left,
      top: pos.top,
      right: 'auto',
      bottom: 'auto',
    };
  }

  function readFabPos(): WidgetPosition {
    const el = rootRef.current;
    if (!open && el) {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, top: rect.top };
    }
    return posRef.current ?? defaultFabPos();
  }

  function readPanelRectPos(): WidgetPosition {
    const el = rootRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      return { left: rect.left, top: rect.top };
    }
    return posRef.current ?? placeFallbackPanelPos();
  }

  function placeFallbackPanelPos(): WidgetPosition {
    const { width, height } = estimatePanelSize();
    return clampPos(
      {
        left: window.innerWidth - width - VIEW_MARGIN,
        top: window.innerHeight - height - VIEW_MARGIN,
      },
      width,
      height,
    );
  }

  function openPanel() {
    const fab = snapFabToEdge(readFabPos());
    setSurfacePos(fab);
    setPanelEdgePos(fabToPanelEdges(fab));
    setOpen(true);
  }

  function closePanel() {
    const el = rootRef.current;
    const panel = readPanelRectPos();
    const size = el
      ? { width: el.offsetWidth, height: el.offsetHeight }
      : estimatePanelSize();
    const fab = snapFabToEdge(panelToFabPos(panel, size.width, size.height));
    setPanelEdgePos(null);
    setSurfacePos(fab);
    saveFabPos(platformId, persistPosition, fab);
    setOpen(false);
  }

  /** 面板从边距锚定切到 left/top，供拖动使用；高度先按 xy 可用上限钳制 */
  function materializePanelXy(rect: DOMRect) {
    const maxH = panelMaxHeightForXy();
    const height = Math.min(rect.height, maxH);
    const next = clampPos(
      { left: rect.left, top: rect.top },
      rect.width,
      height,
    );
    setPanelEdgePos(null);
    setSurfacePos(next);
    return next;
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, isPanel: boolean) {
    if (!draggable || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('[data-aw-no-drag]')) return;

    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (isPanel && panelEdgesRef.current) {
      materializePanelXy(rect);
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origLeft: rect.left,
      origTop: rect.top,
      width: rect.width,
      height: rect.height,
      moved: false,
      isPanel,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onDragMove(event: ReactPointerEvent<HTMLElement>) {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (!session.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      session.moved = true;
      setDragging(true);
    }

    const dragHeight = session.isPanel
      ? Math.min(session.height, panelMaxHeightForXy())
      : session.height;
    setSurfacePos(
      clampPos(
        {
          left: session.origLeft + dx,
          top: session.origTop + dy,
        },
        session.width,
        dragHeight,
      ),
    );
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    const session = dragRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
    setDragging(false);

    if (session.moved) {
      const raw = posRef.current;
      if (!raw) return;
      if (session.isPanel) {
        const fab = snapFabToEdge(
          panelToFabPos(raw, session.width, session.height),
        );
        saveFabPos(platformId, persistPosition, fab);
      } else {
        const snapped = snapFabToEdge(raw);
        setSurfacePos(snapped);
        saveFabPos(platformId, persistPosition, snapped);
      }
      return;
    }

    if (!session.isPanel) {
      openPanel();
    }
  }

  // left/top 模式：内容变高时用可用 maxHeight 钳制，再校正 left/top，避免顶/底出屏
  // 边距锚定模式靠 bottom + 动态 maxHeight 向上长，此处不改 edges
  useLayoutEffect(() => {
    if (!open || dragging || panelEdges) return;
    const el = rootRef.current;
    const current = posRef.current;
    if (!el || !current) return;
    const maxH = panelMaxHeightForXy();
    const height = Math.min(el.offsetHeight, maxH);
    const next = clampPos(current, el.offsetWidth, height);
    if (next.left !== current.left || next.top !== current.top) {
      setSurfacePos(next);
    }
  }, [open, dragging, panelEdges, messages.length, pendingAct, statusText]);

  function isMessagesNearBottom(el: HTMLElement, thresholdPx = 56): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight <= thresholdPx;
  }

  function scrollMessagesToBottom() {
    const root = messagesRef.current;
    if (!root) return;
    programmaticScrollRef.current = true;
    root.scrollTop = root.scrollHeight;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }

  function resumeStickToBottom() {
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    scrollMessagesToBottom();
  }

  function syncJumpBottomFromScroll() {
    const root = messagesRef.current;
    if (!root) return;
    if (programmaticScrollRef.current) return;
    if (isMessagesNearBottom(root)) {
      stickToBottomRef.current = true;
      setShowJumpBottom(false);
      return;
    }
    stickToBottomRef.current = false;
    setShowJumpBottom(true);
  }

  function onMessagesScroll() {
    syncJumpBottomFromScroll();
  }

  function onMessagesUserScrollIntent() {
    // 滚轮/触摸一开始就打断跟随；最终是否贴底交给 scroll 事件判定
    const root = messagesRef.current;
    if (!root || programmaticScrollRef.current) return;
    if (!isMessagesNearBottom(root)) {
      stickToBottomRef.current = false;
      setShowJumpBottom(true);
    }
  }

  useLayoutEffect(() => {
    if (!open) return;
    const root = messagesRef.current;
    if (!root) return;
    void enhanceMermaidDiagrams(root).then(() => {
      if (stickToBottomRef.current) scrollMessagesToBottom();
    });
    if (stickToBottomRef.current) scrollMessagesToBottom();
  }, [open, messages, statusText, pendingAct]);

  useEffect(() => {
    function onResize() {
      if (open) {
        const fab = posRef.current ?? defaultFabPos();
        // 仍在边距锚定：按 FAB 重算 inset；maxHeight 由 positionStyle 读视口实时算
        if (panelEdgesRef.current) {
          setPanelEdgePos(fabToPanelEdges(fab));
          return;
        }
        const el = rootRef.current;
        const current = posRef.current;
        if (!el || !current) return;
        const maxH = panelMaxHeightForXy();
        const next = clampPos(
          current,
          el.offsetWidth,
          Math.min(el.offsetHeight, maxH),
        );
        setSurfacePos(next);
        return;
      }
      const current = posRef.current;
      if (!current) return;
      const snapped = snapFabToEdge(current);
      setSurfacePos(snapped);
      saveFabPos(platformId, persistPosition, snapped);
    }
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, platformId, persistPosition]);

  // 换页/关页前落盘（只绑 pagehide，避免与 beforeunload 双打）
  // 注意：禁止再 markNavigationHandoff——那会把无路由限制的 pending 打回源页，
  // 导致关目标页后刷新跳转前页面又误续跑。
  useEffect(() => {
    let flushed = false;
    function flush() {
      if (flushed) return;
      const h = handoffRef.current;
      if (!h?.active || yieldedRef.current) return;
      if (
        isForeignLoopOwner(platformId, resolvedSessionId, instanceIdRef.current)
      ) {
        return;
      }
      flushed = true;
      markOwnerUnloadResume(platformId, resolvedSessionId, readRoute());
      const cp = buildCheckpoint('running', h.goal, h.args, h.loop);
      saveLocalCheckpoint(cp);
      void putServerCheckpoint(apiBaseUrl, cp);
    }
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
    };
  }, [apiBaseUrl, platformId, resolvedSessionId]);

  // 组件卸载：中止旧闭环，允许新挂载 resume（避免双环同时点「我的简历」）
  useEffect(() => {
    return () => {
      loopAbortRef.current = true;
      actLoopGeneration += 1;
      releaseLoopOwnership(instanceIdRef.current);
      if (handoffRef.current?.active && !yieldedRef.current) {
        markNeedsResume(resolvedSessionId);
      }
      focusFrameRef.current?.destroy();
      focusFrameRef.current = null;
    };
  }, [resolvedSessionId]);

  /** 整段鼠标操作会话内保持描边，避免每步闪一下；纯问答不打开 */
  function showOperatingFrame() {
    if (!focusFrame || yieldedRef.current) return;
    if (!focusFrameRef.current) {
      focusFrameRef.current = new AgentFocusFrame(document.body);
    }
    focusFrameRef.current.show();
  }

  function hideOperatingFrame() {
    focusFrameRef.current?.hide();
  }

  async function withOperatingFrame<T>(fn: () => Promise<T>): Promise<T> {
    showOperatingFrame();
    return fn();
  }

  // 其它标签抢占闭环 → 本页立即停手（新标签打开后首页不再继续乱点）
  useEffect(() => {
    return subscribeLoopClaims((claim) => {
      if (
        claim.platformId !== platformId ||
        claim.sessionId !== resolvedSessionId ||
        claim.instanceId === instanceIdRef.current
      ) {
        return;
      }
      if (yieldedRef.current) return;
      yieldedRef.current = true;
      loopAbortRef.current = true;
      actLoopGeneration += 1;
      handoffRef.current = null;
      markSourceYielded(platformId, resolvedSessionId, readRoute());
      clearNavigationHandoff(platformId, resolvedSessionId);
      // 停手前先收起本页挂着的顶栏下拉
      try {
        executorRef.current?.dismissPageChrome({ hard: true });
      } catch {
        /* ignore */
      }
      focusFrameRef.current?.hide();
      pushMessage(
        'system',
        '操作已在新页面继续，本页助手已暂停，请到新打开的页面完成确认。',
      );
      setStatusText('');
      setBusy(false);
      executorRef.current?.destroy();
      executorRef.current = null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platformId, resolvedSessionId]);

  function pushMessage(
    role: ChatMessage['role'],
    text: string,
    extra?: { tool?: string; choices?: AskChoice[] },
  ) {
    const id = newId();
    setMessages((prev) => {
      const next = [
        ...prev,
        {
          id,
          role,
          text,
          tool: extra?.tool,
          choices: extra?.choices,
        },
      ];
      chatMessagesRef.current = next;
      return next;
    });
    return id;
  }

  function updateMessage(
    id: string,
    text: string,
    extra?: { choices?: AskChoice[] | null },
  ) {
    setMessages((prev) => {
      const next = prev.map((m) => {
        if (m.id !== id) return m;
        const patched: ChatMessage = { ...m, text };
        if (extra?.choices === null) {
          delete patched.choices;
        } else if (extra?.choices) {
          patched.choices = extra.choices;
        }
        return patched;
      });
      chatMessagesRef.current = next;
      return next;
    });
  }

  function clearMessageChoices(id: string) {
    setMessages((prev) => {
      const next = prev.map((m) => {
        if (m.id !== id || !m.choices) return m;
        return {
          id: m.id,
          role: m.role,
          text: m.text,
          tool: m.tool,
        };
      });
      chatMessagesRef.current = next;
      return next;
    });
  }

  /** 将流式占位气泡改为「使用工具」活动行，避免与对话气泡混在一起 */
  function setMessageActivity(id: string, tool: string, text: string) {
    setMessages((prev) => {
      const next = prev.map((m) =>
        m.id === id ? { ...m, role: 'activity' as const, tool, text } : m,
      );
      chatMessagesRef.current = next;
      return next;
    });
  }

  function buildCheckpoint(
    status: LoopCheckpoint['status'],
    goal: string,
    args: Record<string, unknown>,
    loop: AgentLoopState,
    taskId?: string,
  ): LoopCheckpoint {
    const resolvedTaskId =
      taskId?.trim() || handoffRef.current?.taskId?.trim() || undefined;
    return {
      v: 1,
      platformId,
      sessionId: resolvedSessionId,
      goal,
      ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      messages: chatMessagesRef.current.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        ...(m.tool ? { tool: m.tool } : {}),
      })),
      args,
      loop,
      status,
      expectedRoute:
        typeof location !== 'undefined' || Boolean(getRoute)
          ? readRoute()
          : undefined,
      updatedAt: Date.now(),
    };
  }

  /**
   * 检查点落盘。
   * - local（默认）：只写 localStorage + 更新 handoffRef（同域续跑足够）
   * - server：额外 PUT 服务端（跨页/跨域、暂停等待、结束时才需要）
   */
  async function persistHandoff(
    status: LoopCheckpoint['status'],
    goal: string,
    args: Record<string, unknown>,
    loop: AgentLoopState,
    sync: 'local' | 'server' = 'local',
    options?: { pendingAsk?: string | null; taskId?: string },
  ) {
    if (
      yieldedRef.current ||
      isForeignLoopOwner(platformId, resolvedSessionId, instanceIdRef.current)
    ) {
      return;
    }
    const pendingAsk =
      options?.pendingAsk === null
        ? undefined
        : options?.pendingAsk !== undefined
          ? options.pendingAsk.trim() || undefined
          : handoffRef.current?.pendingAsk;
    const taskId =
      options?.taskId?.trim() ||
      handoffRef.current?.taskId?.trim() ||
      `task-${newId()}`;
    handoffRef.current = {
      goal,
      taskId,
      args,
      loop,
      active: status === 'running',
      ...(pendingAsk ? { pendingAsk } : {}),
    };
    const cp = buildCheckpoint(status, goal, args, loop, taskId);
    saveLocalCheckpoint(cp);
    if (sync !== 'server') return;
    const ok = await putServerCheckpoint(apiBaseUrl, cp);
    if (!ok && !serverWarnRef.current && status === 'running') {
      serverWarnRef.current = true;
      pushMessage(
        'system',
        '跨域衔接存档未写入服务端（同域刷新仍可用）。请确认助手服务可达。',
      );
    }
  }

  function finishHandoffIdle() {
    handoffRef.current = null;
    if (yieldedRef.current) {
      releaseLoopOwnership(instanceIdRef.current);
      return;
    }
    if (
      isForeignLoopOwner(platformId, resolvedSessionId, instanceIdRef.current)
    ) {
      return;
    }
    releaseLoopOwnership(instanceIdRef.current);
    markCheckpointIdle(platformId, resolvedSessionId, apiBaseUrl, {
      messages: chatMessagesRef.current.map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        ...(m.tool ? { tool: m.tool } : {}),
      })),
    });
  }

  /** 终止当前操作闭环（不停面板） */
  function stopConversation() {
    if (!busy && !pendingAct) return;
    loopAbortRef.current = true;
    actLoopGeneration += 1;
    yieldedRef.current = false;
    handoffRef.current = null;
    streamingBotIdRef.current = null;
    setPendingAct(null);
    setStatusText('');
    try {
      executorRef.current?.dismissPageChrome({ hard: true });
    } catch {
      /* ignore */
    }
    hideOperatingFrame();
    try {
      executorRef.current?.destroy();
    } catch {
      /* ignore */
    }
    executorRef.current = null;
    finishHandoffIdle();
    setBusy(false);
    pushMessage('system', '已终止当前对话操作。');
  }

  /** 清空消息并开新会话（宿主固定 sessionId 时只清本地对话） */
  function startNewConversation() {
    loopAbortRef.current = true;
    actLoopGeneration += 1;
    yieldedRef.current = false;
    handoffRef.current = null;
    streamingBotIdRef.current = null;
    setPendingAct(null);
    setStatusText('');
    setInput('');
    setCopiedMsgId(null);
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    confirmAllowRef.current.clear();
    try {
      executorRef.current?.dismissPageChrome({ hard: true });
    } catch {
      /* ignore */
    }
    hideOperatingFrame();
    try {
      executorRef.current?.destroy();
    } catch {
      /* ignore */
    }
    executorRef.current = null;
    clearNavigationHandoff(platformId, resolvedSessionId);
    clearSourceYielded(platformId, resolvedSessionId);
    clearLocalCheckpoint(platformId);
    releaseLoopOwnership(instanceIdRef.current);
    finishHandoffIdle();
    setBusy(false);

    if (!hostSessionLocked) {
      const next = `session-${Math.random().toString(16).slice(2)}`;
      persistSessionId(platformId, next);
      setResolvedSessionId(next);
    }

    const welcome: ChatMessage = {
      id: newId(),
      role: 'bot',
      text: WELCOME_TEXT,
    };
    chatMessagesRef.current = [welcome];
    setMessages([welcome]);
  }

  function copyMessage(msg: ChatMessage) {
    const text = msg.text?.trim();
    if (!text) return;
    void (async () => {
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        setCopiedMsgId(msg.id);
        window.setTimeout(() => {
          setCopiedMsgId((cur) => (cur === msg.id ? null : cur));
        }, 1400);
      } catch {
        /* ignore */
      }
    })();
  }

  function yieldToForeignPage() {
    if (yieldedRef.current) return;
    yieldedRef.current = true;
    loopAbortRef.current = true;
    actLoopGeneration += 1;
    handoffRef.current = null;
    markSourceYielded(platformId, resolvedSessionId, currentPageRoute());
    clearNavigationHandoff(platformId, resolvedSessionId);
    try {
      executorRef.current?.dismissPageChrome({ hard: true });
    } catch {
      /* ignore */
    }
    focusFrameRef.current?.hide();
    pushMessage(
      'system',
      '操作已在新页面继续，本页助手已暂停，请到新打开的页面完成确认。',
    );
    setStatusText('');
    setBusy(false);
  }

  function ensureExecutor() {
    if (!executorRef.current) {
      executorRef.current = new UiExecutor({
        hostActions,
        routerPush,
        getRoute,
      });
    }
    return executorRef.current;
  }

  function resetExecutor() {
    executorRef.current?.destroy();
    executorRef.current = null;
  }

  /**
   * Observe → Act → Observe 闭环。
   * fromTurn / seedHistory 用于确认后继续。
   */
  async function runActLoop(options: {
    goal: string;
    /** 同一任务目标 id；续跑 / 确认 / 跨页应传入 */
    taskId?: string;
    args?: Record<string, unknown>;
    turn?: number;
    history?: ActHistoryEntry[];
    lastAct?: AgentAct;
    lastOk?: boolean;
    lastStatus?: ActResultStatus;
    lastError?: string;
    /** 若已有待确认动作，确认后先执行再继续 */
    pendingFirstAct?: AgentAct;
    enrichCount?: number;
    regions?: PageRegion[];
    enrichFocus?: string[];
    /** 跨页 resume：更积极地等 DOM，空页 ask 可软重试 */
    fromHandoff?: boolean;
  }) {
    const myGen = (actLoopGeneration += 1);
    yieldedRef.current = false;
    setBusy(true);
    // 操作描边/锁页仅在真正 runAct 时打开（withOperatingFrame）；纯问答不锁页
    loopAbortRef.current = false;
    claimLoopOwnership({
      platformId,
      sessionId: resolvedSessionId,
      instanceId: instanceIdRef.current,
      at: Date.now(),
    });
    // 新闭环独占执行器，避免与被中止的旧环争用
    if (executorRef.current) {
      executorRef.current.destroy();
      executorRef.current = null;
    }
    const executor = ensureExecutor();
    executor.beginCursor();

    const taskId =
      options.taskId?.trim() ||
      handoffRef.current?.taskId?.trim() ||
      `task-${newId()}`;
    let args: Record<string, unknown> = { ...(options.args ?? {}) };
    let turn = options.turn ?? 0;
    let history = [...(options.history ?? [])];
    let lastAct = options.lastAct;
    let lastOk = options.lastOk;
    let lastStatus: ActResultStatus | undefined =
      options.lastStatus ?? statusFromEntry(history[history.length - 1]);
    let lastError = options.lastError;
    let enrichCount = options.enrichCount ?? 0;
    let regions: PageRegion[] | undefined = options.regions;
    let enrichFocus: string[] | undefined = options.enrichFocus;
    let pageWaitRetries = 0;
    const maxPageWaitRetries = options.fromHandoff ? 3 : 1;
    /** ask 中途停住时保留当前表单；done/answer/失败等结束时收起编辑态与下拉 */
    let shouldRestoreChrome = true;
    const conversation: ConversationTurn[] = buildConversationPayload(
      chatMessagesRef.current,
      options.goal,
      { welcomeText: WELCOME_TEXT },
    );
    /** 同页 fingerprint 未变时可复用服务端缓存，少传 treeText；mutating 后清空 */
    let lastSnapshotFingerprint: string | undefined;
    /** 服务端 snapshotCacheMiss 后强制下一轮全量重发 */
    let forceFullSnapshot = false;

    function loopAlive() {
      return !loopAbortRef.current && myGen === actLoopGeneration;
    }

    function noteActSideEffect(act: AgentAct) {
      if (actInvalidatesSnapshotReuse(act)) {
        lastSnapshotFingerprint = undefined;
      }
    }

    await persistHandoff(
      'running',
      options.goal,
      args,
      {
        turn,
        lastAct,
        lastOk,
        lastStatus,
        lastError,
        history,
        enrichCount,
      },
      'local',
      { taskId },
    );

    try {
      if (options.pendingFirstAct) {
        // 用户确认后的第一步：与正常 act 相同，click/navigate 必须走跨页衔接
        const act = options.pendingFirstAct;
        const isNavish = act.action === 'click' || act.action === 'navigate';
        setStatusText(statusBusy(act, narrateStep(act)));
        if (isNavish) {
          history.push(historyIssued(act));
          lastAct = act;
          lastOk = true;
          lastStatus = 'issued';
          lastError = undefined;
          turn += 1;
          noteActSideEffect(act);
          markNavigationHandoff(platformId, resolvedSessionId);
          // 可能开新页：必须双写，供新标签/跨域 resume
          await persistHandoff(
            'running',
            options.goal,
            args,
            {
              turn,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            },
            'server',
          );
          try {
            await withOperatingFrame(() => executor.runAct(act, args));
            if (!loopAlive()) return;
            const taken = await waitForForeignClaim({
              platformId,
              sessionId: resolvedSessionId,
              instanceId: instanceIdRef.current,
              timeoutMs: 2500,
            });
            if (!loopAlive()) return;
            if (taken) {
              yieldToForeignPage();
              return;
            }
            history[history.length - 1] = historyObserved(act);
            lastStatus = 'observed';
            // 同页或新标签仍在加载：先清 session 旗标，pending 延迟清以免误伤慢开页
            scheduleClearHandoffIfStillOwner({
              platformId,
              sessionId: resolvedSessionId,
              shouldClear: () => !yieldedRef.current && loopAlive(),
            });
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            });
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            if (!loopAlive()) return;
            clearNavigationHandoff(platformId, resolvedSessionId);
            const msg = err instanceof Error ? err.message : String(err);
            history[history.length - 1] = historyFailed(act);
            lastAct = act;
            lastOk = false;
            lastStatus = 'failed';
            lastError = msg;
            pushMessage('activity', `这一步没做成：${msg}`, {
              tool: 'error',
            });
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            });
            return;
          }
        } else {
          try {
            await withOperatingFrame(() => executor.runAct(act, args));
            if (!loopAlive()) return;
            history.push(historyObserved(act));
            lastAct = act;
            lastOk = true;
            lastStatus = 'observed';
            lastError = undefined;
            turn += 1;
            noteActSideEffect(act);
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            history.push(historyFailed(act));
            lastAct = act;
            lastOk = false;
            lastStatus = 'failed';
            lastError = msg;
            noteActSideEffect(act);
            pushMessage('activity', `这一步没做成：${msg}`, {
              tool: 'error',
            });
            return;
          }
        }
      }

      while (loopAlive() && turn < maxActTurns) {
        setStatusText(
          turn === 0 ? '正在扫描页面并连接助手…' : `正在规划第 ${turn + 1} 步…`,
        );
        let snapshot = scanA11yTree({ getRoute });
        // 空壳页（刚跳转）：先等控件，再请求模型，避免「请稍等」后被标 idle
        if (
          isSnapshotThin(snapshot.tree.length) &&
          pageWaitRetries < maxPageWaitRetries
        ) {
          pageWaitRetries += 1;
          setStatusText('页面仍在加载，等待可操作控件…');
          await waitForPageReady({
            timeoutMs: options.fromHandoff ? 5500 : 2500,
            minControls: 4,
          });
          if (!loopAlive()) return;
          snapshot = scanA11yTree({ getRoute });
        }
        // 已 enrich：持续带上 regions（每轮可重扫以跟上 DOM）
        if (enrichCount > 0) {
          const fresh = scanPageRegions({ focus: enrichFocus });
          regions = fresh.length ? fresh : regions;
          if (regions?.length) {
            snapshot = mergeRegionsIntoSnapshot(snapshot, regions);
          }
        }
        // hover 揭开后先扫进快照，再收起下拉，避免「正在规划」时菜单一直挂着；
        // 下一步 click 会再次 simulateHover / ensureRevealed。
        // dismissPageChrome 内部会在日期面板打开时自动跳过 Escape/点空白
        if (lastAct?.action === 'hover') {
          executor.dismissPageChrome({ hard: true });
        }
        // 规划中只显示底部状态行，不预插空气泡（避免与「正在识别意图」重复）
        let botId: string | null = null;
        streamingBotIdRef.current = null;

        function ensureBotMessage(
          text: string,
          extra?: { choices?: AskChoice[] },
        ): string {
          if (botId) {
            updateMessage(
              botId,
              text,
              extra?.choices ? { choices: extra.choices } : { choices: null },
            );
            return botId;
          }
          botId = pushMessage('bot', text, {
            choices: extra?.choices,
          });
          return botId;
        }

        function ensureActivity(tool: string, text: string): string {
          if (botId) {
            setMessageActivity(botId, tool, text);
            return botId;
          }
          botId = pushMessage('activity', text, { tool });
          return botId;
        }

        const snapshotReuse =
          !forceFullSnapshot &&
          Boolean(
            lastSnapshotFingerprint &&
            snapshot.fingerprint === lastSnapshotFingerprint,
          );
        const wireSnapshot = toWireSnapshot(snapshot, { reuse: snapshotReuse });

        const chatResult = await postChat(
          apiBaseUrl,
          {
            platformId,
            sessionId: resolvedSessionId,
            message: options.goal,
            taskId,
            context: {
              currentRoute: snapshot.route,
              locale,
              snapshot: wireSnapshot,
              snapshotReuse,
              args,
              // 闭环多步以 goal+args+loop 为准，避免重复塞对话
              conversation: turn === 0 ? conversation : undefined,
              loop: {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              },
            },
          },
          {
            onStatus: (status) => {
              if (!loopAlive()) return;
              setStatusText(statusLabelFromPhase(status.phase, status.message));
            },
            onTextDelta: (_delta, full) => {
              if (!loopAlive()) return;
              // 有正文后再出气泡；规划阶段继续用状态行
              const id = ensureBotMessage(full);
              streamingBotIdRef.current = id;
              setStatusText('');
            },
          },
        );
        streamingBotIdRef.current = null;
        if (chatResult.snapshotCacheMiss && snapshotReuse) {
          forceFullSnapshot = true;
          lastSnapshotFingerprint = undefined;
          setStatusText('页面缓存已过期，正在重传完整快照…');
          await wait(80);
          continue;
        }
        forceFullSnapshot = false;
        const { decision, reply } = chatResult;
        // 本轮完整扫描的 fingerprint，供下一步 snapshotReuse（mutating act 后会清空）
        lastSnapshotFingerprint = snapshot.fingerprint;
        // 等待模型期间若已被新页接管，立刻停手
        if (!loopAlive()) return;

        if (decision.type === 'enrich') {
          enrichFocus = decision.focus;
          const scanText =
            reply?.trim() || '页面信息还不完整，正在补充查看结构';
          ensureActivity('scan', scanText);
          setStatusText('正在做：补充查看页面结构');
          const fresh = scanPageRegions({ focus: decision.focus });
          regions = fresh;
          enrichCount += 1;
          setStatusText(
            fresh.length
              ? `正在做：已补充 ${fresh.length} 处结构，继续规划`
              : '正在做：补充查看完成，继续规划',
          );
          await wait(120);
          continue;
        }

        if (decision.type === 'ask' || decision.type === 'answer') {
          const askText =
            reply?.trim() ||
            (decision.type === 'ask' ? decision.question?.trim() : '') ||
            '';
          const navish =
            lastAct?.action === 'click' || lastAct?.action === 'navigate';
          const waitLike =
            isPageWaitReply(askText || reply || '') ||
            isSnapshotThin(snapshot.tree.length);
          // 刚跨页 / 页还没出来：不要标 idle，等加载后再规划
          if (
            waitLike &&
            (options.fromHandoff || navish) &&
            pageWaitRetries < maxPageWaitRetries
          ) {
            pageWaitRetries += 1;
            ensureBotMessage(
              askText
                ? `${askText}\n\n（页面可能未加载完，我稍后再试…）`
                : '页面可能未加载完，我稍后再试…',
            );
            setStatusText('等待页面就绪后继续…');
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            });
            await waitForPageReady({
              timeoutMs: 5000,
              minControls: 4,
            });
            if (!loopAlive()) return;
            await wait(320);
            continue;
          }
          const askChoices =
            decision.type === 'ask' &&
            Array.isArray(decision.choices) &&
            decision.choices.length > 0
              ? decision.choices
                  .map((c) => ({
                    id: String(c.id || '').trim(),
                    label: String(c.label || '').trim(),
                  }))
                  .filter((c) => c.id && c.label)
              : undefined;
          if (askText) {
            ensureBotMessage(
              askText,
              askChoices?.length ? { choices: askChoices } : undefined,
            );
          }
          setStatusText('');
          // ask：保持 running，便于用户回「继续」；answer 结束本轮并收起页面态
          if (decision.type === 'ask') {
            shouldRestoreChrome = false;
            await persistHandoff(
              'running',
              options.goal,
              args,
              {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              },
              'server',
              { pendingAsk: askText || reply?.trim() || '' },
            );
            return;
          }
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'refuse') {
          if (reply?.trim()) ensureBotMessage(reply.trim());
          setStatusText('');
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'done') {
          const doneText =
            decision.completion === 'unknown'
              ? reply?.trim() ||
                decision.summary ||
                '相关操作已发出，但结果尚未确认。'
              : reply?.trim() || decision.summary || '完成';
          ensureBotMessage(doneText);
          setStatusText('');
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'act') {
          if (decision.args) {
            args = { ...args, ...decision.args };
          }

          // 操作步骤用活动行展示（类 tool use），不占对话气泡
          const stepText = reply?.trim() || narrateStep(decision.act);
          ensureActivity(decision.act.action, stepText);

          const risk =
            classifyActRisk(decision.act) ??
            (decision.confirmRequired || decision.act.sensitivity === 'confirm'
              ? ('sensitive' as const)
              : null);
          if (risk && !confirmAllowRef.current.has(risk)) {
            // 等用户确认期间保持 running；不要在 finally 里 hard dismiss 打断待点入口
            shouldRestoreChrome = false;
            await persistHandoff(
              'running',
              options.goal,
              args,
              {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              },
              'server',
            );
            setPendingAct({
              act: decision.act,
              confirmMessage: buildConfirmMessage(
                decision.act,
                risk,
                decision.confirmMessage,
              ),
              risk,
              goal: options.goal,
              taskId,
              args,
              history,
              turn,
            });
            return;
          }

          const act = decision.act;
          const isNavish = act.action === 'click' || act.action === 'navigate';
          setStatusText(statusBusy(act, stepText));

          // click/navigate：先乐观记 issued，避免跳转中途 resume 重复点入口
          if (isNavish) {
            history.push(historyIssued(act));
            lastAct = act;
            lastOk = true;
            lastStatus = 'issued';
            lastError = undefined;
            turn += 1;
            noteActSideEffect(act);
            markNavigationHandoff(platformId, resolvedSessionId, readRoute());
            await persistHandoff(
              'running',
              options.goal,
              args,
              {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              },
              'server',
            );
            try {
              await withOperatingFrame(() => executor.runAct(act, args));
              if (!loopAlive()) return;
              // 新标签若已接力：本页让出，不再继续点入口
              // 等新标签挂载抢占；慢加载时仍靠 BroadcastChannel 后续打断本页
              const taken = await waitForForeignClaim({
                platformId,
                sessionId: resolvedSessionId,
                instanceId: instanceIdRef.current,
                timeoutMs: 2500,
              });
              if (!loopAlive()) return;
              if (taken) {
                yieldToForeignPage();
                return;
              }
              history[history.length - 1] = historyObserved(act);
              lastStatus = 'observed';
              // 同页或新标签仍在加载：先清 session 旗标，pending 延迟清以免误伤慢开页
              scheduleClearHandoffIfStillOwner({
                platformId,
                sessionId: resolvedSessionId,
                shouldClear: () => !yieldedRef.current && loopAlive(),
              });
              await persistHandoff('running', options.goal, args, {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              });
              setStatusText('继续…');
              await wait(280);
            } catch (err) {
              if (!loopAlive()) return;
              clearNavigationHandoff(platformId, resolvedSessionId);
              const msg = err instanceof Error ? err.message : String(err);
              history[history.length - 1] = historyFailed(act);
              lastAct = act;
              lastOk = false;
              lastStatus = 'failed';
              lastError = msg;
              pushMessage('activity', `这一步没做成：${msg}`, {
                tool: 'error',
              });
              await persistHandoff('running', options.goal, args, {
                turn,
                lastAct,
                lastOk,
                lastStatus,
                lastError,
                history,
                enrichCount,
              });
              setStatusText('换个方式继续…');
            }
            continue;
          }

          // 页内 hover/fill 等：不再预先 PUT；执行后再写本地
          try {
            await withOperatingFrame(() => executor.runAct(act, args));
            if (!loopAlive()) return;
            history.push(historyObserved(act));
            lastAct = act;
            lastOk = true;
            lastStatus = 'observed';
            lastError = undefined;
            turn += 1;
            noteActSideEffect(act);
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            });
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            if (!loopAlive()) return;
            const msg = err instanceof Error ? err.message : String(err);
            history.push(historyFailed(act));
            lastAct = act;
            lastOk = false;
            lastStatus = 'failed';
            lastError = msg;
            noteActSideEffect(act);
            pushMessage('activity', `这一步没做成：${msg}`, { tool: 'error' });
            await persistHandoff('running', options.goal, args, {
              turn: turn + 1,
              lastAct,
              lastOk,
              lastStatus,
              lastError,
              history,
              enrichCount,
            });
            setStatusText('换个方式继续…');
            turn += 1;
          }
          continue;
        }

        ensureBotMessage(reply?.trim() || '收到未知决策');
        setStatusText('');
        finishHandoffIdle();
        return;
      }

      if (turn >= maxActTurns) {
        pushMessage('system', '已达最大操作步数，停止本轮');
        finishHandoffIdle();
      }
    } catch (err) {
      if (loopAlive()) {
        setStatusText('');
        streamingBotIdRef.current = null;
        pushMessage(
          'bot',
          `请求失败：${err instanceof Error ? err.message : String(err)}`,
        );
        finishHandoffIdle();
      }
    } finally {
      const stillOwner = myGen === actLoopGeneration;
      try {
        if (stillOwner && shouldRestoreChrome) {
          // 结束本轮：收起编辑抽屉/下拉，避免停留在半开编辑态
          executor.dismissPageChrome({ hard: true });
        }
      } catch {
        /* ignore */
      }
      try {
        await executor.endCursor();
      } catch {
        /* ignore */
      }
      if (executorRef.current === executor) {
        executorRef.current = null;
      }
      if (stillOwner) {
        hideOperatingFrame();
        setStatusText('');
        setBusy(false);
      }
    }
  }

  function parseAssistModeChoice(raw: string): 'plan' | 'operate' | null {
    const t = raw.trim().toLowerCase();
    if (
      t === 'plan' ||
      t === '规划' ||
      t === '规划路径' ||
      t === '只讲步骤' ||
      t === '看操作路径说明'
    ) {
      return 'plan';
    }
    if (
      t === 'operate' ||
      t === '操作' ||
      t === '协助操作' ||
      t === '帮我操作' ||
      t === '代操作'
    ) {
      return 'operate';
    }
    return null;
  }

  async function handleAssistChoice(messageId: string, choice: AskChoice) {
    if (busy) return;
    const prev = handoffRef.current;
    if (!prev?.active || !prev.goal) return;

    const mode =
      parseAssistModeChoice(choice.id) ?? parseAssistModeChoice(choice.label);
    if (!mode) return;

    clearMessageChoices(messageId);
    pushMessage('user', choice.label);
    setPendingAct(null);
    if (handoffRef.current) {
      delete handoffRef.current.pendingAsk;
    }

    const args: Record<string, unknown> = {
      ...(prev.args ?? {}),
      assistMode: mode,
    };
    await runActLoop({
      goal: prev.goal,
      taskId: prev.taskId,
      args,
      turn: prev.loop?.turn ?? 0,
      history: prev.loop?.history,
      lastAct: prev.loop?.lastAct,
      lastOk: prev.loop?.lastOk,
      lastStatus: prev.loop?.lastStatus,
      lastError: prev.loop?.lastError,
      enrichCount: prev.loop?.enrichCount,
    });
  }

  async function handleSend(event?: FormEvent) {
    event?.preventDefault();
    const message = input.trim();
    if (!message || busy) return;

    setInput('');
    // 发送后恢复跟随底部（DeepSeek：提交恢复 tail following）
    stickToBottomRef.current = true;
    setShowJumpBottom(false);
    pushMessage('user', message);
    setPendingAct(null);

    // ask/追问停住后：意图模型判 continue | new_goal（有追问 ≠ 一定在答追问）
    const prev = handoffRef.current;
    if (prev?.active && prev.goal) {
      const assistFromText = parseAssistModeChoice(message);
      if (assistFromText && prev.pendingAsk) {
        if (handoffRef.current) {
          delete handoffRef.current.pendingAsk;
        }
        await runActLoop({
          goal: prev.goal,
          taskId: prev.taskId,
          args: {
            ...(prev.args ?? {}),
            assistMode: assistFromText,
          },
          turn: prev.loop?.turn ?? 0,
          history: prev.loop?.history,
          lastAct: prev.loop?.lastAct,
          lastOk: prev.loop?.lastOk,
          lastStatus: prev.loop?.lastStatus,
          lastError: prev.loop?.lastError,
          enrichCount: prev.loop?.enrichCount,
        });
        return;
      }

      setBusy(true);
      setStatusText('正在理解你的意思…');
      let mode: 'continue' | 'new_goal' = 'new_goal';
      try {
        const classified = await postGoalContinuation(apiBaseUrl, {
          platformId,
          sessionId: resolvedSessionId,
          message,
          previousGoal: prev.goal,
          previousQuestion: prev.pendingAsk,
          conversation: buildConversationPayload(
            chatMessagesRef.current,
            message,
            { welcomeText: WELCOME_TEXT },
          ),
        });
        mode = classified.mode === 'continue' ? 'continue' : 'new_goal';
      } catch {
        mode = 'new_goal';
      } finally {
        setStatusText('');
        setBusy(false);
      }

      if (mode === 'continue') {
        const clarification = message;
        const prior =
          typeof prev.args?.clarification === 'string' &&
          prev.args.clarification.trim()
            ? `${String(prev.args.clarification).trim()}；${clarification}`
            : clarification;
        const args: Record<string, unknown> = {
          ...(prev.args ?? {}),
          clarification: prior,
        };
        const goal = `${prev.goal}\n（用户补充：${prior}）`;
        // 已答复本轮追问，清掉 pendingAsk
        if (handoffRef.current) {
          delete handoffRef.current.pendingAsk;
        }
        await runActLoop({
          goal,
          taskId: prev.taskId,
          args,
          turn: prev.loop?.turn ?? 0,
          history: prev.loop?.history,
          lastAct: prev.loop?.lastAct,
          lastOk: prev.loop?.lastOk,
          lastStatus: prev.loop?.lastStatus,
          lastError: prev.loop?.lastError,
          enrichCount: prev.loop?.enrichCount,
        });
        return;
      }
    }

    // 新任务（含：追问后用户另说一件事）
    finishHandoffIdle();
    await runActLoop({ goal: message });
  }

  // 挂载后：仅在整页跳转 / remount 许可下恢复，避免同页重复开「我的简历」
  useEffect(() => {
    if (!resumeHandoff || resumeStartedRef.current) return;
    resumeStartedRef.current = true;
    let cancelled = false;
    void (async () => {
      if (!consumeResumePermit(platformId, resolvedSessionId, readRoute())) {
        return;
      }
      const cp = await loadResumeCheckpoint({
        apiBaseUrl,
        platformId,
        sessionId: resolvedSessionId,
      });
      // running 正常续跑；刚被空页 ask 标成 idle 的也允许续（有换页许可 + 未完成步数）
      const interruptedIdle =
        cp?.status === 'idle' &&
        !!cp.goal &&
        (cp.loop?.turn ?? 0) > 0 &&
        Date.now() - cp.updatedAt < 90_000;
      if (
        cancelled ||
        !cp ||
        !cp.goal ||
        (cp.status !== 'running' && !interruptedIdle)
      ) {
        return;
      }
      // 同标签刷新：expectedRoute 应对得上；跨页首屏 resume 时 checkpoint
      // 仍可能记着源路由——仅当「明显是已让出源页」时拒绝（consume 已拦一层）。
      // 目标页刷新后 expectedRoute 已是本页，错页续跑会被挡住。
      const route = readRoute();
      const fromUrlHandoff =
        readHandoffSessionFromLocation() === resolvedSessionId;
      if (
        !fromUrlHandoff &&
        cp.expectedRoute &&
        !checkpointRouteAllowsResume(cp, route) &&
        (cp.loop?.turn ?? 0) > 0
      ) {
        // 刚从源页跳来的第一拍：源页 expectedRoute ≠ 本页，仍应续跑。
        // 仅拒绝「checkpoint 已在别的路由跑过、且与本页不一致」的错页刷新。
        // 启发式：lastAct 为 navish 且 history 末步成功 → 视为刚交接，放行。
        const last = cp.loop?.lastAct;
        const justHandedOff =
          (last?.action === 'click' || last?.action === 'navigate') &&
          cp.loop?.lastOk !== false;
        if (!justHandedOff) {
          pushMessage(
            'system',
            '检测到未完成操作存档，但当前页面与存档页面不一致，已跳过自动继续。请到目标页刷新，或重新说明要做的事。',
          );
          return;
        }
      }
      // 抢占闭环，通知开页标签停止
      claimLoopOwnership({
        platformId,
        sessionId: resolvedSessionId,
        instanceId: instanceIdRef.current,
        at: Date.now(),
      });
      // 等新页可交互控件就绪，避免空快照 → ask → idle 打断衔接
      setStatusText('新页面加载中，准备继续…');
      await waitForPageReady({
        timeoutMs: 6000,
        minControls: 4,
        onTick: (n) => {
          if (!cancelled) {
            setStatusText(
              n > 0
                ? `新页面加载中（已发现 ${n} 个控件）…`
                : '新页面加载中，准备继续…',
            );
          }
        },
      });
      if (cancelled) return;
      const restored: ChatMessage[] = cp.messages
        .filter(
          (m) =>
            m &&
            (m.role === 'user' ||
              m.role === 'bot' ||
              m.role === 'system' ||
              m.role === 'activity') &&
            typeof m.text === 'string',
        )
        .map((m) => {
          const tool =
            typeof (m as { tool?: unknown }).tool === 'string'
              ? String((m as { tool?: unknown }).tool)
              : undefined;
          return {
            id: m.id || newId(),
            role: m.role as ChatMessage['role'],
            text: m.text,
            ...(tool ? { tool } : {}),
          };
        });
      if (restored.length) {
        chatMessagesRef.current = restored;
        setMessages(restored);
      }
      pushMessage('activity', '检测到未完成的操作，正在新页面继续…', {
        tool: 'handoff',
      });
      openPanel();
      await runActLoop({
        goal: cp.goal,
        taskId: cp.taskId,
        args: cp.args,
        turn: cp.loop.turn ?? 0,
        history: cp.loop.history,
        lastAct: cp.loop.lastAct,
        lastOk: cp.loop.lastOk,
        lastStatus: cp.loop.lastStatus,
        lastError: cp.loop.lastError,
        enrichCount: cp.loop.enrichCount,
        fromHandoff: true,
      });
    })();
    return () => {
      cancelled = true;
    };
    // 仅挂载时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!open) {
    return createElement(
      'button',
      {
        type: 'button',
        ref: rootRef,
        className: `agent-widget__fab${dragging ? ' agent-widget__fab--dragging' : ''}${
          draggable ? ' agent-widget__fab--draggable' : ''
        }`,
        onPointerDown: draggable
          ? (e: ReactPointerEvent<HTMLElement>) => beginDrag(e, false)
          : undefined,
        onPointerMove: draggable ? onDragMove : undefined,
        onPointerUp: draggable ? endDrag : undefined,
        onPointerCancel: draggable ? endDrag : undefined,
        onClick: draggable ? undefined : openPanel,
        'aria-label': '打开操作助手',
        style: positionStyle(),
      },
      '助',
    );
  }

  return createElement(
    'div',
    {
      className: `agent-widget${dragging ? ' agent-widget--dragging' : ''}`,
      role: 'dialog',
      'aria-label': '操作助手',
      ref: rootRef,
      style: positionStyle(),
    },
    createElement(
      'div',
      {
        className: `agent-widget__header${
          draggable ? ' agent-widget__header--draggable' : ''
        }`,
        onPointerDown: draggable
          ? (e: ReactPointerEvent<HTMLElement>) => beginDrag(e, true)
          : undefined,
        onPointerMove: draggable ? onDragMove : undefined,
        onPointerUp: draggable ? endDrag : undefined,
        onPointerCancel: draggable ? endDrag : undefined,
      },
      createElement('strong', null, '操作助手'),
      createElement(
        'div',
        {
          className: 'agent-widget__header-actions',
          'data-aw-no-drag': 'true',
        },
        createElement(
          'button',
          {
            type: 'button',
            className: 'agent-widget__header-btn',
            'data-aw-no-drag': 'true',
            onClick: startNewConversation,
            title: '新对话',
            'aria-label': '新对话',
          },
          '新对话',
        ),
        createElement(
          'button',
          {
            type: 'button',
            className:
              'agent-widget__header-btn agent-widget__header-btn--icon',
            'data-aw-no-drag': 'true',
            onClick: closePanel,
            'aria-label': '收起',
          },
          '×',
        ),
      ),
    ),
    createElement(
      'div',
      { className: 'agent-widget__messages-wrap' },
      createElement(
        'div',
        {
          className: 'agent-widget__messages',
          ref: messagesRef,
          onScroll: onMessagesScroll,
          onWheel: onMessagesUserScrollIntent,
          onTouchStart: onMessagesUserScrollIntent,
        },
        messages.map((msg) => {
          if (msg.role === 'activity') {
            const toolKey = msg.tool || 'action';
            const toolLabel = activityToolLabel(toolKey);
            return createElement(
              'div',
              {
                key: msg.id,
                className: 'agent-widget__activity',
                'data-tool': toolKey,
                title: msg.text || toolLabel,
              },
              createElement(
                'span',
                {
                  className: 'agent-widget__activity-rail',
                  'aria-hidden': true,
                },
                createElement('span', {
                  className: 'agent-widget__activity-dot',
                }),
              ),
              createElement(
                'div',
                { className: 'agent-widget__activity-body' },
                msg.text
                  ? createElement(
                      'span',
                      { className: 'agent-widget__activity-detail' },
                      msg.text,
                    )
                  : createElement(
                      'span',
                      { className: 'agent-widget__activity-detail' },
                      toolLabel,
                    ),
                msg.text
                  ? createElement(
                      'span',
                      { className: 'agent-widget__activity-tool' },
                      toolLabel,
                    )
                  : null,
              ),
            );
          }

          const isStreamingBot =
            msg.role === 'bot' && streamingBotIdRef.current === msg.id;
          const useMarkdown =
            msg.role === 'bot' && Boolean(msg.text) && !isStreamingBot;
          let body: string | ReactElement = msg.text;
          if (msg.role === 'bot' && !msg.text && isStreamingBot) {
            body = createElement(
              'span',
              { className: 'agent-widget__typing', 'aria-label': '正在输入' },
              createElement('i'),
              createElement('i'),
              createElement('i'),
            );
          } else if (useMarkdown) {
            body = createElement('div', {
              className: 'agent-widget__md',
              dangerouslySetInnerHTML: { __html: renderMarkdown(msg.text) },
            });
          }
          const canCopy =
            (msg.role === 'user' || msg.role === 'bot') &&
            Boolean(msg.text?.trim()) &&
            !isStreamingBot;
          return createElement(
            'div',
            {
              key: msg.id,
              className: [
                'agent-widget__turn',
                `agent-widget__turn--${msg.role}`,
              ].join(' '),
            },
            createElement(
              'div',
              {
                className: [
                  'agent-widget__msg',
                  `agent-widget__msg--${msg.role}`,
                  isStreamingBot && !msg.text
                    ? 'agent-widget__msg--typing'
                    : '',
                  isStreamingBot && msg.text
                    ? 'agent-widget__msg--streaming'
                    : '',
                  useMarkdown ? 'agent-widget__msg--md' : '',
                ]
                  .filter(Boolean)
                  .join(' '),
              },
              body,
            ),
            canCopy
              ? createElement(
                  'button',
                  {
                    type: 'button',
                    className: 'agent-widget__msg-copy',
                    title: copiedMsgId === msg.id ? '已复制' : '复制',
                    'aria-label':
                      copiedMsgId === msg.id ? '已复制' : '复制消息',
                    onClick: (e: { stopPropagation: () => void }) => {
                      e.stopPropagation();
                      copyMessage(msg);
                    },
                  },
                  copiedMsgId === msg.id ? '已复制' : '复制',
                )
              : null,
            msg.role === 'bot' && msg.choices && msg.choices.length > 0 && !busy
              ? createElement(
                  'div',
                  {
                    key: `${msg.id}-choices`,
                    className: 'agent-widget__choices',
                  },
                  ...msg.choices.map((choice, index) =>
                    createElement(
                      'button',
                      {
                        key: `${msg.id}-${choice.id}`,
                        type: 'button',
                        className: [
                          'agent-widget__choice',
                          index === 0
                            ? 'agent-widget__choice--primary'
                            : 'agent-widget__choice--secondary',
                        ].join(' '),
                        disabled: busy,
                        onClick: (e: { stopPropagation: () => void }) => {
                          e.stopPropagation();
                          void handleAssistChoice(msg.id, choice);
                        },
                      },
                      choice.label,
                    ),
                  ),
                )
              : null,
          );
        }),
        statusText
          ? createElement(
              'div',
              {
                key: 'status',
                className: 'agent-widget__status',
                role: 'status',
                'aria-live': 'polite',
              },
              createElement(
                'span',
                {
                  className: 'agent-widget__status-rail',
                  'aria-hidden': true,
                },
                createElement('span', {
                  className: 'agent-widget__status-spin',
                }),
              ),
              createElement(
                'span',
                { className: 'agent-widget__status-text' },
                statusText,
              ),
            )
          : null,
      ),
      showJumpBottom
        ? createElement(
            'button',
            {
              type: 'button',
              className: 'agent-widget__jump-bottom',
              title: '回到底部',
              'aria-label': '回到底部',
              onClick: resumeStickToBottom,
            },
            createElement(
              'svg',
              {
                className: 'agent-widget__jump-bottom-icon',
                viewBox: '0 0 16 16',
                width: 16,
                height: 16,
                'aria-hidden': true,
              },
              createElement('path', {
                d: 'M3.5 6.5L8 11l4.5-4.5',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                strokeLinecap: 'round',
                strokeLinejoin: 'round',
              }),
            ),
          )
        : null,
    ),
    pendingAct
      ? createElement(
          'div',
          { className: 'agent-widget__confirm' },
          createElement(
            'div',
            { className: 'agent-widget__confirm-title' },
            pendingAct.confirmMessage ??
              `即将执行「${pendingAct.act.description ?? pendingAct.act.action}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-hint' },
            `类型：${riskClassLabel(pendingAct.risk)}。「本会话允许」后将放行：${riskGrantLabel(pendingAct.risk)}（跨页仍有效）。`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-actions' },
            createElement(
              'button',
              {
                type: 'button',
                className: 'agent-widget__confirm-primary',
                disabled: busy,
                onClick: () => {
                  const pending = pendingAct;
                  setPendingAct(null);
                  void runActLoop({
                    goal: pending.goal,
                    taskId: pending.taskId,
                    args: pending.args,
                    turn: pending.turn,
                    history: pending.history,
                    pendingFirstAct: pending.act,
                  });
                },
              },
              '允许一次',
            ),
            createElement(
              'button',
              {
                type: 'button',
                className: 'agent-widget__confirm-session',
                disabled: busy,
                onClick: () => {
                  const pending = pendingAct;
                  confirmAllowRef.current.grant(pending.risk);
                  setPendingAct(null);
                  pushMessage(
                    'system',
                    `本会话已允许「${riskGrantLabel(pending.risk)}」，后续将自动执行。`,
                  );
                  void runActLoop({
                    goal: pending.goal,
                    taskId: pending.taskId,
                    args: pending.args,
                    turn: pending.turn,
                    history: pending.history,
                    pendingFirstAct: pending.act,
                  });
                },
              },
              '本会话允许',
            ),
            createElement(
              'button',
              {
                type: 'button',
                className: 'agent-widget__confirm-cancel',
                disabled: busy,
                onClick: () => {
                  setPendingAct(null);
                  finishHandoffIdle();
                  pushMessage('system', '已取消该敏感操作。');
                },
              },
              '取消',
            ),
          ),
        )
      : null,
    createElement(
      'form',
      {
        className: 'agent-widget__form',
        onSubmit: (e: FormEvent) => {
          if (busy || pendingAct) {
            e.preventDefault();
            stopConversation();
            return;
          }
          void handleSend(e);
        },
      },
      createElement('input', {
        value: input,
        disabled: busy || Boolean(pendingAct),
        placeholder: busy ? '处理中，可点右侧终止…' : '描述你想做的操作…',
        onChange: (e: { target: { value: string } }) =>
          setInput(e.target.value),
      }),
      busy || pendingAct
        ? createElement(
            'button',
            {
              type: 'button',
              className: 'agent-widget__form-stop',
              onClick: stopConversation,
              title: '终止当前操作',
              'aria-label': '终止',
            },
            '终止',
          )
        : createElement(
            'button',
            {
              type: 'submit',
              className: 'agent-widget__form-send',
              disabled: !input.trim(),
            },
            '发送',
          ),
    ),
  );
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/** 模型因空页让用户「稍等」时的话术特征 */
function isPageWaitReply(text: string): boolean {
  return /稍等|加载|尚未提供|未返回任何|没有.*控件|无法定位|页面.*空|控件较少/.test(
    text,
  );
}

function actionVerb(action: AgentAct['action']): string {
  const map: Record<AgentAct['action'], string> = {
    hover: '查看',
    click: '点击',
    fill: '填写',
    waitFor: '等待',
    navigate: '导航',
    hostInvoke: '执行',
  };
  return map[action] || action;
}

/** 无模型 reply 时的兜底人话（不带步骤编号） */
function narrateStep(act: AgentAct): string {
  if (act.description?.trim()) return act.description.trim();
  if (act.action === 'fill' && act.text) {
    return `正在把内容改成「${act.text}」。`;
  }
  if (act.action === 'navigate' && act.route) {
    return `正在前往 ${act.route}。`;
  }
  if (act.hostAction) {
    return `正在执行「${act.hostAction}」。`;
  }
  return `正在${actionVerb(act.action)}页面上的相关控件。`;
}

/** 活动行工具名（对标其它 Agent 的 “Used xxx tool”） */
function activityToolLabel(tool: string): string {
  const map: Record<string, string> = {
    click: '点击',
    hover: '悬停揭开',
    fill: '填写',
    waitFor: '等待',
    navigate: '导航',
    hostInvoke: '宿主动作',
    scan: '页面扫描',
    handoff: '跨页衔接',
    error: '步骤失败',
  };
  return map[tool] || tool;
}

/** 执行中脚注文案：优先展示当前步骤意图 */
function statusBusy(act: AgentAct, detail?: string): string {
  const raw = (detail || act.description || '').trim();
  if (raw) {
    const cleaned = raw
      .replace(/^(正在做[：:]|正在)/, '')
      .replace(/[。.…]+$/u, '')
      .trim();
    if (cleaned) return `正在做：${cleaned}`;
  }
  if (act.action === 'fill' && act.text) {
    return `正在做：填写「${act.text}」`;
  }
  if (act.action === 'navigate' && act.route) {
    return `正在做：前往 ${act.route}`;
  }
  if (act.hostAction) {
    return `正在做：${act.hostAction}`;
  }
  if (act.action === 'fill') return '正在做：填写内容';
  if (act.action === 'hover') return '正在做：查看页面';
  if (act.action === 'click') return '正在做：点击控件';
  if (act.action === 'waitFor') return '正在做：等待页面更新';
  if (act.action === 'navigate') return '正在做：页面导航';
  return '正在做：处理中';
}
