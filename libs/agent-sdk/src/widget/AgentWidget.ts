import {
  createElement,
  useEffect,
  useLayoutEffect,
  useMemo,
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
  LoopCheckpoint,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import { scanA11yTree } from '../a11y/scanA11yTree';
import {
  mergeRegionsIntoSnapshot,
  scanPageRegions,
} from '../a11y/scanPageRegions';
import { postChat } from '../chat/client';
import { UiExecutor } from '../executor/uiExecutor';
import type { PageRegion } from '@pantomime/agent-protocol';
import {
  enhanceMermaidDiagrams,
  renderMarkdown,
  statusLabelFromPhase,
} from './renderMarkdown';
import {
  claimLoopOwnership,
  clearNavigationHandoff,
  consumeResumePermit,
  createWidgetInstanceId,
  isForeignLoopOwner,
  loadResumeCheckpoint,
  markCheckpointIdle,
  markNavigationHandoff,
  markNeedsResume,
  releaseLoopOwnership,
  resolveSessionId,
  saveCheckpointDual,
  subscribeLoopClaims,
  waitForForeignClaim,
} from './sessionCheckpoint';
import './styles.css';

/** 卸载 / 新开闭环时递增，作废仍在跑的旧 runActLoop */
let actLoopGeneration = 0;

interface ChatMessage {
  id: string;
  role: 'user' | 'bot' | 'system';
  text: string;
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

function loadPos(
  platformId: string,
  persist: boolean,
): WidgetPosition | null {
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

function saveFabPos(
  platformId: string,
  persist: boolean,
  pos: WidgetPosition,
) {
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
    maxActTurns = 8,
    resumeHandoff = true,
    defaultOpen = false,
    draggable = true,
    persistPosition = true,
    position: initialPosition,
  } = props;

  const resolvedSessionId = useMemo(
    () => resolveSessionId(platformId, sessionId),
    [platformId, sessionId],
  );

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
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: newId(),
      role: 'bot',
      text: '你好。我会读取当前页控件（a11y），逐步帮你操作。试试：「帮我加入课程，班级码 123456」',
    },
  ]);
  const [pendingAct, setPendingAct] = useState<{
    act: AgentAct;
    confirmMessage?: string;
    goal: string;
    args: Record<string, unknown>;
    history: Array<{ act: AgentAct; ok: boolean }>;
    turn: number;
  } | null>(null);
  const [pendingExecute, setPendingExecute] = useState<
    Extract<RuntimeDecision, { type: 'execute' }> | null
  >(null);

  const executorRef = useRef<UiExecutor | null>(null);
  const loopAbortRef = useRef(false);
  const streamingBotIdRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const messagesRef = useRef<HTMLDivElement | null>(null);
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

  function beginDrag(
    event: ReactPointerEvent<HTMLElement>,
    isPanel: boolean,
  ) {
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
  }, [open, dragging, panelEdges, messages.length, pendingAct, pendingExecute, statusText]);

  useLayoutEffect(() => {
    if (!open) return;
    const root = messagesRef.current;
    if (!root) return;
    void enhanceMermaidDiagrams(root);
  }, [open, messages]);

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

  // 换页/关页前同步落盘（localStorage 同步；server 尽力）
  useEffect(() => {
    function flush() {
      const h = handoffRef.current;
      if (!h?.active || yieldedRef.current) return;
      if (
        isForeignLoopOwner(
          platformId,
          resolvedSessionId,
          instanceIdRef.current,
        )
      ) {
        return;
      }
      markNavigationHandoff(platformId, resolvedSessionId);
      void saveCheckpointDual(
        apiBaseUrl,
        buildCheckpoint('running', h.goal, h.args, h.loop),
      );
    }
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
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
    };
  }, [resolvedSessionId]);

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

  function pushMessage(role: ChatMessage['role'], text: string) {
    const id = newId();
    setMessages((prev) => {
      const next = [...prev, { id, role, text }];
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

  async function persistHandoff(
    status: LoopCheckpoint['status'],
    goal: string,
    args: Record<string, unknown>,
    loop: AgentLoopState,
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
    const result = await saveCheckpointDual(
      apiBaseUrl,
      buildCheckpoint(status, goal, args, loop),
    );
    if (!result.server && !serverWarnRef.current && status === 'running') {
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
      })),
    });
  }

  function yieldToForeignPage() {
    if (yieldedRef.current) return;
    yieldedRef.current = true;
    loopAbortRef.current = true;
    actLoopGeneration += 1;
    handoffRef.current = null;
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
      pushMessage('system', `开始执行剧本：${decision.featureId}`);
      await executor.runSteps(decision.steps, decision.args);
      pushMessage('system', '执行完成');
    } catch (err) {
      pushMessage(
        'system',
        `执行失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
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
        const act = options.pendingFirstAct;
        setStatusText(statusBusy(act));
        try {
          await executor.runAct(act, args);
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
          pushMessage('system', `这一步没做成：${msg}`);
          return;
        }
      }

      while (loopAlive() && turn < maxActTurns) {
        setStatusText(
          turn === 0 ? '正在扫描页面并连接助手…' : `正在规划第 ${turn + 1} 步…`,
        );
        let snapshot = scanA11yTree();
        // 已 enrich：持续带上 regions（每轮可重扫以跟上 DOM）
        if (enrichCount > 0) {
          const fresh = scanPageRegions({ focus: enrichFocus });
          regions = fresh.length ? fresh : regions;
          if (regions?.length) {
            snapshot = mergeRegionsIntoSnapshot(snapshot, regions);
          }
        }
        const botId = pushMessage('bot', '');
        streamingBotIdRef.current = botId;
        let gotText = false;
        const { decision, reply } = await postChat(
          apiBaseUrl,
          {
            platformId,
            sessionId: resolvedSessionId,
            message: options.goal,
            context: {
              currentRoute: snapshot.route,
              locale,
              snapshot,
              args,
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
              setStatusText(
                statusLabelFromPhase(status.phase, status.message),
              );
            },
            onTextDelta: (_delta, full) => {
              if (!loopAlive()) return;
              gotText = true;
              setStatusText('');
              updateMessage(botId, full);
            },
          },
        );
        streamingBotIdRef.current = null;
        // 等待模型期间若已被新页接管，立刻停手
        if (!loopAlive()) return;
        setStatusText('');
        if (reply) updateMessage(botId, reply);
        else if (!gotText) updateMessage(botId, '…');

        if (decision.type === 'enrich') {
          enrichFocus = decision.focus;
          // 深扫是内部步骤：进度放状态栏，不刷系统消息
          if (reply?.trim()) {
            /* bot 话术已说明原因 */
          } else {
            updateMessage(botId, '页面信息有点不全，我先补充扫描再继续。');
          }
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
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'refuse') {
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'done') {
          if (!reply) updateMessage(botId, decision.summary || '完成');
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'execute') {
          await executor.endCursor();
          if (decision.confirmRequired) {
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastError,
              history,
              enrichCount,
            });
            setPendingExecute(decision);
            return;
          }
          await executor.runSteps(decision.steps, decision.args);
          pushMessage('system', '剧本执行完成');
          finishHandoffIdle();
          return;
        }
        if (decision.type === 'act') {
          if (decision.args) {
            args = { ...args, ...decision.args };
          }

          // 对话区只保留助手说明；无 reply 时补一句人话，不写「尝试 N/M」
          if (!reply?.trim()) {
            updateMessage(botId, narrateStep(decision.act));
          }

          if (decision.confirmRequired) {
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastError,
              history,
              enrichCount,
            });
            setPendingAct({
              act: decision.act,
              confirmMessage: decision.confirmMessage,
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
            await persistHandoff('running', options.goal, args, {
              turn,
              lastAct,
              lastOk,
              lastError,
              history,
              enrichCount,
            });
            try {
              await executor.runAct(act, args);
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
              // 未检测到新页接管：多半是同页点击；不在此处清 pending，
              // 以免慢开的新标签丢失 resume 许可（pending 有 TTL）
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
              pushMessage('system', `这一步没做成：${msg}`);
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

          await persistHandoff('running', options.goal, args, {
            turn,
            lastAct,
            lastOk,
            lastError,
            history,
            enrichCount,
          });

          try {
            await executor.runAct(act, args);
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
            pushMessage('system', `这一步没做成：${msg}`);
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

        if (!reply) updateMessage(botId, '收到未知决策');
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
        await executor.endCursor();
      } catch {
        /* ignore */
      }
      if (executorRef.current === executor) {
        executorRef.current = null;
      }
      if (stillOwner) {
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
    pushMessage('user', message);
    setPendingAct(null);
    setPendingExecute(null);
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
      if (cancelled || !cp || cp.status !== 'running' || !cp.goal) return;
      // 抢占闭环，通知开页标签停止
      claimLoopOwnership({
        platformId,
        sessionId: resolvedSessionId,
        instanceId: instanceIdRef.current,
        at: Date.now(),
      });
      // 等新页主内容就绪，避免空快照又去点一次入口
      setStatusText('新页面加载中，准备继续…');
      await wait(800);
      if (cancelled) return;
      const restored: ChatMessage[] = cp.messages
        .filter(
          (m) =>
            m &&
            (m.role === 'user' || m.role === 'bot' || m.role === 'system') &&
            typeof m.text === 'string',
        )
        .map((m) => ({
          id: m.id || newId(),
          role: m.role as ChatMessage['role'],
          text: m.text,
        }));
      if (restored.length) {
        chatMessagesRef.current = restored;
        setMessages(restored);
      }
      pushMessage('system', '检测到未完成的操作，正在新页面继续…');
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
        'button',
        {
          type: 'button',
          'data-aw-no-drag': 'true',
          onClick: closePanel,
          'aria-label': '收起',
        },
        '×',
      ),
    ),
    createElement(
      'div',
      { className: 'agent-widget__messages', ref: messagesRef },
      messages.map((msg) => {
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
        return createElement(
          'div',
          {
            key: msg.id,
            className: [
              'agent-widget__msg',
              `agent-widget__msg--${msg.role}`,
              isStreamingBot && !msg.text ? 'agent-widget__msg--typing' : '',
              isStreamingBot && msg.text ? 'agent-widget__msg--streaming' : '',
              useMarkdown ? 'agent-widget__msg--md' : '',
            ]
              .filter(Boolean)
              .join(' '),
          },
          body,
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
    pendingAct
      ? createElement(
          'div',
          { className: 'agent-widget__confirm' },
          createElement(
            'div',
            null,
            pendingAct.confirmMessage ??
              `即将执行「${pendingAct.act.description ?? pendingAct.act.action}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-actions' },
            createElement(
              'button',
              {
                type: 'button',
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
              '确认执行',
            ),
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  setPendingAct(null);
                  pushMessage('system', '已取消执行');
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
            null,
            pendingExecute.confirmMessage ??
              `即将执行「${pendingExecute.featureId}」，是否继续？`,
          ),
          createElement(
            'div',
            { className: 'agent-widget__confirm-actions' },
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => void runExecute(pendingExecute),
              },
              '确认执行',
            ),
            createElement(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => {
                  setPendingExecute(null);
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
        onSubmit: (e: FormEvent) => void handleSend(e),
      },
      createElement('input', {
        value: input,
        disabled: busy,
        placeholder: '描述你想做的操作…',
        onChange: (e: { target: { value: string } }) =>
          setInput(e.target.value),
      }),
      createElement(
        'button',
        {
          type: 'submit',
          disabled: busy || !input.trim(),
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

function statusBusy(act: AgentAct): string {
  if (act.action === 'fill') return '正在填写…';
  if (act.action === 'hover') return '正在查看页面…';
  if (act.action === 'click') return '正在点击…';
  if (act.action === 'waitFor') return '等待页面更新…';
  if (act.action === 'navigate') return '正在跳转…';
  return '处理中…';
}
