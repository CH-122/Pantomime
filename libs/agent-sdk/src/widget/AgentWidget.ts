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
import type {
  AgentAct,
  AgentEmbedOptions,
  AgentLoopState,
  ConversationTurn,
  LoopCheckpoint,
  PageRegion,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import { scanA11yTree } from '../a11y/scanA11yTree';
import {
  mergeRegionsIntoSnapshot,
  scanPageRegions,
} from '../a11y/scanPageRegions';
import { postChat } from '../chat/client';
import { AgentFocusFrame } from '../cursor/AgentFocusFrame';
import { UiExecutor } from '../executor/uiExecutor';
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
  claimLoopOwnership,
  clearLocalCheckpoint,
  clearNavigationHandoff,
  consumeResumePermit,
  createWidgetInstanceId,
  isForeignLoopOwner,
  loadResumeCheckpoint,
  markCheckpointIdle,
  markNavigationHandoff,
  markNeedsResume,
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

/**
 * ask 停住后：短答复 / 选项式补充 → 续跑原 goal；长句且像新任务 → 开新闭环。
 */
function looksLikeAskClarification(message: string, previousGoal: string): boolean {
  const text = message.trim();
  if (!text || !previousGoal.trim()) return false;
  // 明显新开任务的动词且较长时，不续跑
  if (
    text.length >= 24 &&
    /^(帮我|请帮|麻烦|打开|前往|跳转|进入|去一下|另外|换个|重新)/.test(text) &&
    !/补充|替换|生成|方向|继续|就这个|用这个|全部/.test(text)
  ) {
    return false;
  }
  // 短答复、选项、方向补充：默认视为对上一问的回答
  if (text.length <= 48) return true;
  if (/^(替换|新增|修改|删除|继续|取消|确定|好的|可以|全部替换)/.test(text)) {
    return true;
  }
  if (/方向|生成|写成|改成|用|就/.test(text) && text.length <= 80) return true;
  return false;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'bot' | 'system' | 'activity';
  text: string;
  /** activity：工具短名，如 click / scan / hover */
  tool?: string;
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

/** 与 CSS 一致的面板占位尺寸，禁止用 FAB 的 52px 去估算 */
function estimatePanelSize() {
  return {
    width: Math.min(360, Math.max(160, window.innerWidth - VIEW_MARGIN * 2)),
    height: Math.min(520, Math.max(240, window.innerHeight - VIEW_MARGIN * 2)),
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

/** 面板用 bottom/right 贴 FAB 同侧边距展开，高度随内容向上长，不会被错误 top 推到视口顶 */
interface PanelEdges {
  left: number | 'auto';
  right: number | 'auto';
  top: number | 'auto';
  bottom: number | 'auto';
}

function fabToPanelEdges(fab: WidgetPosition): PanelEdges {
  const anchorRight = fab.left + FAB_SIZE / 2 >= window.innerWidth / 2;
  const anchorBottom = fab.top + FAB_SIZE / 2 >= window.innerHeight / 2;
  return {
    left: anchorRight ? 'auto' : Math.max(VIEW_MARGIN, fab.left),
    right: anchorRight
      ? Math.max(VIEW_MARGIN, window.innerWidth - fab.left - FAB_SIZE)
      : 'auto',
    top: anchorBottom ? 'auto' : Math.max(VIEW_MARGIN, fab.top),
    bottom: anchorBottom
      ? Math.max(VIEW_MARGIN, window.innerHeight - fab.top - FAB_SIZE)
      : 'auto',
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
  /** 非 null 时面板用边距锚定（贴底/贴侧），避免用估算 height 算 top 导致跳顶 */
  const [panelEdges, setPanelEdges] = useState<PanelEdges | null>(null);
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
    args: Record<string, unknown>;
    history: Array<{ act: AgentAct; ok: boolean }>;
    turn: number;
  } | null>(null);
  const [pendingExecute, setPendingExecute] = useState<{
    decision: Extract<RuntimeDecision, { type: 'execute' }>;
    risk: RiskClass;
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
  const panelEdgesRef = useRef<PanelEdges | null>(null);
  /** 供 pagehide 同步落盘 */
  const handoffRef = useRef<{
    goal: string;
    args: Record<string, unknown>;
    loop: AgentLoopState;
    active: boolean;
  } | null>(null);
  const resumeStartedRef = useRef(false);
  const serverWarnRef = useRef(false);
  /** 本页实例 id：新标签接管后首页据此停环 */
  const instanceIdRef = useRef(createWidgetInstanceId());
  const yieldedRef = useRef(false);

  function setSurfacePos(next: WidgetPosition | null) {
    posRef.current = next;
    setPos(next);
  }

  function setPanelEdgePos(next: PanelEdges | null) {
    panelEdgesRef.current = next;
    setPanelEdges(next);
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
      };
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

  /** 面板从边距锚定切到 left/top，供拖动使用 */
  function materializePanelXy(rect: DOMRect) {
    const next = clampPos(
      { left: rect.left, top: rect.top },
      rect.width,
      rect.height,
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

    setSurfacePos(
      clampPos(
        {
          left: session.origLeft + dx,
          top: session.origTop + dy,
        },
        session.width,
        session.height,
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

  // 仅 left/top 模式：内容变高时防止底部溢出；边距锚定模式由 bottom 自然向上长
  useLayoutEffect(() => {
    if (!open || dragging || panelEdges) return;
    const el = rootRef.current;
    const current = posRef.current;
    if (!el || !current) return;
    const next = clampPos(current, el.offsetWidth, el.offsetHeight);
    if (next.left !== current.left || next.top !== current.top) {
      setSurfacePos(next);
    }
  }, [
    open,
    dragging,
    panelEdges,
    messages.length,
    pendingAct,
    pendingExecute,
    statusText,
  ]);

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
  }, [open, messages, statusText, pendingAct, pendingExecute]);

  useEffect(() => {
    function onResize() {
      if (open) {
        const el = rootRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        // 边距锚定在 resize 后改为 xy 钳制，避免 inset 与视口错位
        const next = clampPos(
          { left: rect.left, top: rect.top },
          rect.width,
          rect.height,
        );
        setPanelEdgePos(null);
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
      markNavigationHandoff(platformId, resolvedSessionId);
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
    extra?: { tool?: string },
  ) {
    const id = newId();
    setMessages((prev) => {
      const next = [...prev, { id, role, text, tool: extra?.tool }];
      chatMessagesRef.current = next;
      return next;
    });
    return id;
  }

  function updateMessage(id: string, text: string) {
    setMessages((prev) => {
      const next = prev.map((m) => (m.id === id ? { ...m, text } : m));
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
  ): LoopCheckpoint {
    return {
      v: 1,
      platformId,
      sessionId: resolvedSessionId,
      goal,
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
        typeof location !== 'undefined'
          ? location.pathname + location.search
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
  ) {
    if (
      yieldedRef.current ||
      isForeignLoopOwner(platformId, resolvedSessionId, instanceIdRef.current)
    ) {
      return;
    }
    handoffRef.current = {
      goal,
      args,
      loop,
      active: status === 'running',
    };
    const cp = buildCheckpoint(status, goal, args, loop);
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
    if (!busy && !pendingAct && !pendingExecute) return;
    loopAbortRef.current = true;
    actLoopGeneration += 1;
    yieldedRef.current = false;
    handoffRef.current = null;
    streamingBotIdRef.current = null;
    setPendingAct(null);
    setPendingExecute(null);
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
    setPendingExecute(null);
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
      executorRef.current = new UiExecutor({ hostActions, routerPush });
    }
    return executorRef.current;
  }

  function resetExecutor() {
    executorRef.current?.destroy();
    executorRef.current = null;
  }

  async function runExecute(
    decision: Extract<RuntimeDecision, { type: 'execute' }>,
  ) {
    setBusy(true);
    const executor = ensureExecutor();
    try {
      pushMessage('activity', `开始执行剧本：${decision.featureId}`, {
        tool: 'execute',
      });
      await withOperatingFrame(() =>
        executor.runSteps(decision.steps, decision.args),
      );
      pushMessage('activity', '剧本执行完成', { tool: 'execute' });
    } catch (err) {
      pushMessage(
        'system',
        `执行失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      hideOperatingFrame();
      resetExecutor();
      setPendingExecute(null);
      setBusy(false);
    }
  }

  /**
   * Observe → Act → Observe 闭环。
   * fromTurn / seedHistory 用于确认后继续。
   */
  async function runActLoop(options: {
    goal: string;
    args?: Record<string, unknown>;
    turn?: number;
    history?: Array<{ act: AgentAct; ok: boolean }>;
    lastAct?: AgentAct;
    lastOk?: boolean;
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

    let args: Record<string, unknown> = { ...(options.args ?? {}) };
    let turn = options.turn ?? 0;
    let history = [...(options.history ?? [])];
    let lastAct = options.lastAct;
    let lastOk = options.lastOk;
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
    /** 同页 fingerprint 未变时可复用服务端缓存，少传 tree */
    let lastSnapshotFingerprint: string | undefined;

    function loopAlive() {
      return !loopAbortRef.current && myGen === actLoopGeneration;
    }

    await persistHandoff('running', options.goal, args, {
      turn,
      lastAct,
      lastOk,
      lastError,
      history,
      enrichCount,
    });

    try {
      if (options.pendingFirstAct) {
        // 用户确认后的第一步：与正常 act 相同，click/navigate 必须走跨页衔接
        const act = options.pendingFirstAct;
        const isNavish = act.action === 'click' || act.action === 'navigate';
        setStatusText(statusBusy(act));
        if (isNavish) {
          history.push({ act, ok: true });
          lastAct = act;
          lastOk = true;
          lastError = undefined;
          turn += 1;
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
            // 同页点击：仅本地即可
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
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
            history[history.length - 1] = { act, ok: false };
            lastAct = act;
            lastOk = false;
            lastError = msg;
            pushMessage('activity', `这一步没做成：${msg}`, {
              tool: 'error',
            });
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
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
            history.push({ act, ok: true });
            lastAct = act;
            lastOk = true;
            lastError = undefined;
            turn += 1;
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            history.push({ act, ok: false });
            lastAct = act;
            lastOk = false;
            lastError = msg;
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
        let snapshot = scanA11yTree();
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
          snapshot = scanA11yTree();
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

        function ensureBotMessage(text: string): string {
          if (botId) {
            updateMessage(botId, text);
            return botId;
          }
          botId = pushMessage('bot', text);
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

        const snapshotReuse = Boolean(
          lastSnapshotFingerprint &&
            snapshot.fingerprint === lastSnapshotFingerprint,
        );
        const wireSnapshot = snapshotReuse
          ? {
              route: snapshot.route,
              title: snapshot.title,
              fingerprint: snapshot.fingerprint,
              focusUid: snapshot.focusUid,
              truncated: snapshot.truncated,
              tree: [],
            }
          : snapshot;

        const { decision, reply } = await postChat(
          apiBaseUrl,
          {
            platformId,
            sessionId: resolvedSessionId,
            message: options.goal,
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
        // 本轮完整扫描的 fingerprint，供下一步 snapshotReuse
        lastSnapshotFingerprint = snapshot.fingerprint;
        // 等待模型期间若已被新页接管，立刻停手
        if (!loopAlive()) return;

        if (decision.type === 'enrich') {
          enrichFocus = decision.focus;
          ensureActivity('scan', reply?.trim() || '页面信息不全，补充扫描结构');
          setStatusText('正在补充扫描页面结构…');
          const fresh = scanPageRegions({ focus: decision.focus });
          regions = fresh;
          enrichCount += 1;
          setStatusText(
            fresh.length
              ? `已补充 ${fresh.length} 个区域，重新规划…`
              : '补充扫描完成，继续规划…',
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
          if (askText) ensureBotMessage(askText);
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
                lastError,
                history,
                enrichCount,
              },
              'server',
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
          ensureBotMessage(reply?.trim() || decision.summary || '完成');
          setStatusText('');
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'execute') {
          if (reply?.trim()) ensureBotMessage(reply.trim());
          setStatusText('');
          await executor.endCursor();
          const execRisk: RiskClass = 'execute';
          if (!confirmAllowRef.current.has(execRisk)) {
            await persistHandoff(
              'running',
              options.goal,
              args,
              {
                turn,
                lastAct,
                lastOk,
                lastError,
                history,
                enrichCount,
              },
              'server',
            );
            setPendingExecute({ decision, risk: execRisk });
            return;
          }
          await withOperatingFrame(() =>
            executor.runSteps(decision.steps, decision.args),
          );
          pushMessage('activity', '剧本执行完成', { tool: 'execute' });
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'act') {
          if (decision.args) {
            args = { ...args, ...decision.args };
          }

          // 操作步骤用活动行展示（类 tool use），不占对话气泡
          ensureActivity(
            decision.act.action,
            reply?.trim() || narrateStep(decision.act),
          );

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
              args,
              history,
              turn,
            });
            return;
          }

          const act = decision.act;
          const isNavish = act.action === 'click' || act.action === 'navigate';
          setStatusText(statusBusy(act));

          // click/navigate：先乐观记入 history 再执行，避免跳转中途 resume 重复点「我的简历」
          if (isNavish) {
            history.push({ act, ok: true });
            lastAct = act;
            lastOk = true;
            lastError = undefined;
            turn += 1;
            markNavigationHandoff(platformId, resolvedSessionId);
            await persistHandoff(
              'running',
              options.goal,
              args,
              {
                turn,
                lastAct,
                lastOk,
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
              // 同页：仅本地（pre-click 已 server 过）
              await persistHandoff('running', options.goal, args, {
                turn,
                lastAct,
                lastOk,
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
              history[history.length - 1] = { act, ok: false };
              lastAct = act;
              lastOk = false;
              lastError = msg;
              pushMessage('activity', `这一步没做成：${msg}`, {
                tool: 'error',
              });
              await persistHandoff('running', options.goal, args, {
                turn,
                lastAct,
                lastOk,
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
            history.push({ act, ok: true });
            lastAct = act;
            lastOk = true;
            lastError = undefined;
            turn += 1;
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastError,
              history,
              enrichCount,
            });
            setStatusText('继续…');
            await wait(280);
          } catch (err) {
            if (!loopAlive()) return;
            const msg = err instanceof Error ? err.message : String(err);
            history.push({ act, ok: false });
            lastAct = act;
            lastOk = false;
            lastError = msg;
            pushMessage('activity', `这一步没做成：${msg}`, { tool: 'error' });
            await persistHandoff('running', options.goal, args, {
              turn: turn + 1,
              lastAct,
              lastOk,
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
    setPendingExecute(null);

    // ask 停住后用户短答复：续跑原目标，勿把「替换」单独当成新 goal
    const prev = handoffRef.current;
    if (prev?.active && prev.goal && looksLikeAskClarification(message, prev.goal)) {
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
      await runActLoop({
        goal,
        args,
        turn: prev.loop?.turn ?? 0,
        history: prev.loop?.history,
        lastAct: prev.loop?.lastAct,
        lastOk: prev.loop?.lastOk,
        lastError: prev.loop?.lastError,
        enrichCount: prev.loop?.enrichCount,
      });
      return;
    }

    // 用户新开任务：清掉旧 running
    finishHandoffIdle();
    await runActLoop({ goal: message });
  }

  // 挂载后：仅在整页跳转 / remount 许可下恢复，避免同页重复开「我的简历」
  useEffect(() => {
    if (!resumeHandoff || resumeStartedRef.current) return;
    resumeStartedRef.current = true;
    let cancelled = false;
    void (async () => {
      if (!consumeResumePermit(platformId, resolvedSessionId)) return;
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
        args: cp.args,
        turn: cp.loop.turn ?? 0,
        history: cp.loop.history,
        lastAct: cp.loop.lastAct,
        lastOk: cp.loop.lastOk,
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
          return createElement(
            'div',
            {
              key: msg.id,
              className: 'agent-widget__activity',
              'data-tool': toolKey,
              title: msg.text || undefined,
            },
            createElement('span', {
              className: 'agent-widget__activity-dot',
              'aria-hidden': true,
            }),
            createElement(
              'span',
              { className: 'agent-widget__activity-tool' },
              activityToolLabel(toolKey),
            ),
            msg.text
              ? createElement(
                  'span',
                  { className: 'agent-widget__activity-detail' },
                  msg.text,
                )
              : null,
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
                isStreamingBot && !msg.text ? 'agent-widget__msg--typing' : '',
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
                  'aria-label': copiedMsgId === msg.id ? '已复制' : '复制消息',
                  onClick: (e: { stopPropagation: () => void }) => {
                    e.stopPropagation();
                    copyMessage(msg);
                  },
                },
                copiedMsgId === msg.id ? '已复制' : '复制',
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
            createElement('span', {
              className: 'agent-widget__status-spin',
              'aria-hidden': true,
            }),
            statusText,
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
    pendingExecute
      ? createElement(
          'div',
          { className: 'agent-widget__confirm' },
          createElement(
            'div',
            { className: 'agent-widget__confirm-title' },
            pendingExecute.decision.confirmMessage ??
              `即将执行剧本「${pendingExecute.decision.featureId}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-hint' },
            `类型：${riskClassLabel(pendingExecute.risk)}。「本会话允许」后剧本执行不再询问（跨页仍有效）。`,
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
                  const pending = pendingExecute;
                  setPendingExecute(null);
                  void runExecute(pending.decision);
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
                  const pending = pendingExecute;
                  confirmAllowRef.current.grant(pending.risk);
                  setPendingExecute(null);
                  pushMessage(
                    'system',
                    `本会话已允许「${riskGrantLabel(pending.risk)}」。`,
                  );
                  void runExecute(pending.decision);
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
                  setPendingExecute(null);
                  finishHandoffIdle();
                  pushMessage('system', '已取消执行');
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
          if (busy || pendingAct || pendingExecute) {
            e.preventDefault();
            stopConversation();
            return;
          }
          void handleSend(e);
        },
      },
      createElement('input', {
        value: input,
        disabled: busy || Boolean(pendingAct) || Boolean(pendingExecute),
        placeholder: busy ? '正在执行，可点右侧终止…' : '描述你想做的操作…',
        onChange: (e: { target: { value: string } }) =>
          setInput(e.target.value),
      }),
      busy || pendingAct || pendingExecute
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
    navigate: '跳转',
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
    navigate: '跳转',
    hostInvoke: '宿主动作',
    scan: '页面扫描',
    handoff: '跨页衔接',
    execute: '执行剧本',
    error: '步骤失败',
  };
  return map[tool] || tool;
}

function statusBusy(act: AgentAct): string {
  if (act.action === 'fill') return '正在填写…';
  if (act.action === 'hover') return '正在查看页面…';
  if (act.action === 'click') return '正在点击…';
  if (act.action === 'waitFor') return '等待页面更新…';
  if (act.action === 'navigate') return '正在跳转…';
  return '处理中…';
}
