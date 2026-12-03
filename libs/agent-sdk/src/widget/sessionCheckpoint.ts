import {
  HANDOFF_SESSION_QUERY,
  type LoopCheckpoint,
} from '@pantomime/agent-protocol';

export const CHECKPOINT_TTL_MS = 30 * 60 * 1000;
const PENDING_TTL_MS = 2 * 60 * 1000;
const YIELD_LOCK_TTL_MS = 30 * 60 * 1000;

const HANDOFF_FLAG = 'pantomime:handoff';
const NEEDS_RESUME_FLAG = 'pantomime:needs-resume';
/** 跨标签共享：新标签可读到换页许可 */
const PENDING_KEY = 'pantomime:handoff-pending';
/** 源页已让出闭环：禁止在 sourceRoute 上自动 resume */
const YIELD_LOCK_KEY = 'pantomime:handoff-yielded';
const OWNER_KEY = 'pantomime:loop-owner';
const HANDOFF_CHANNEL = 'pantomime-handoff';

export interface LoopOwnerClaim {
  platformId: string;
  sessionId: string;
  instanceId: string;
  at: number;
}

interface HandoffPending {
  platformId: string;
  sessionId: string;
  at: number;
  /** 发起跳转时的路由；源页 yield 后不得再靠 pending 续跑 */
  sourceRoute?: string;
  /** 若设置，仅该路由（规范化后）可消费 pending——用于目标页刷新/重开 */
  allowRoute?: string;
}

interface SourceYieldLock {
  platformId: string;
  sessionId: string;
  sourceRoute: string;
  at: number;
}

function cpKey(platformId: string) {
  return `pantomime:cp:${platformId}`;
}

function sidKey(platformId: string) {
  return `pantomime:sid:${platformId}`;
}

export function createWidgetInstanceId(): string {
  return `inst-${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 8)}`;
}

/** pathname + search，去掉末尾 /（根路径除外） */
export function normalizeRoute(route: string): string {
  try {
    const u = new URL(route, 'http://local.invalid');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${path}${u.search}`;
  } catch {
    const bare = route.split('#')[0] || '';
    const q = bare.indexOf('?');
    const pathPart = (q >= 0 ? bare.slice(0, q) : bare).replace(/\/+$/, '') || '/';
    const search = q >= 0 ? bare.slice(q) : '';
    return `${pathPart}${search}`;
  }
}

export function currentPageRoute(): string {
  try {
    return normalizeRoute(location.pathname + location.search);
  } catch {
    return '/';
  }
}

export function routesMatch(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  return normalizeRoute(a) === normalizeRoute(b);
}

function readPending(): HandoffPending | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as HandoffPending;
    if (!parsed?.sessionId || !parsed?.platformId || !parsed?.at) return null;
    if (Date.now() - parsed.at > PENDING_TTL_MS) {
      localStorage.removeItem(PENDING_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function readYieldLock(): SourceYieldLock | null {
  try {
    const raw = localStorage.getItem(YIELD_LOCK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SourceYieldLock;
    if (
      !parsed?.sessionId ||
      !parsed?.platformId ||
      !parsed?.sourceRoute ||
      !parsed?.at
    ) {
      return null;
    }
    if (Date.now() - parsed.at > YIELD_LOCK_TTL_MS) {
      localStorage.removeItem(YIELD_LOCK_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 源页已被新标签接管：在 sourceRoute 上禁止 auto-resume，
 * 直到任务 idle / 用户开新会话。
 */
export function markSourceYielded(
  platformId: string,
  sessionId: string,
  sourceRoute?: string,
) {
  const lock: SourceYieldLock = {
    platformId,
    sessionId,
    sourceRoute: normalizeRoute(sourceRoute || currentPageRoute()),
    at: Date.now(),
  };
  try {
    localStorage.setItem(YIELD_LOCK_KEY, JSON.stringify(lock));
  } catch {
    /* ignore */
  }
}

export function clearSourceYielded(platformId: string, sessionId: string) {
  try {
    const lock = readYieldLock();
    if (
      lock &&
      lock.platformId === platformId &&
      lock.sessionId === sessionId
    ) {
      localStorage.removeItem(YIELD_LOCK_KEY);
    }
  } catch {
    /* ignore */
  }
}

/** 当前是否处于「已让出的源页」——不应再自动续跑 */
export function isYieldedSourceTab(
  platformId: string,
  sessionId: string,
  route = currentPageRoute(),
): boolean {
  const lock = readYieldLock();
  if (!lock) return false;
  if (lock.platformId !== platformId || lock.sessionId !== sessionId) {
    return false;
  }
  return routesMatch(lock.sourceRoute, route);
}

/**
 * 整页跳转 / 新标签打开前打标。
 * - sessionStorage：同标签导航后新文档可读
 * - localStorage pending：跨标签；带 sourceRoute，yield 后源页不可再消费
 */
export function markNavigationHandoff(platformId: string, sessionId: string) {
  const sourceRoute = currentPageRoute();
  const pending: HandoffPending = {
    platformId,
    sessionId,
    at: Date.now(),
    sourceRoute,
  };
  try {
    sessionStorage.setItem(HANDOFF_FLAG, sessionId);
  } catch {
    /* ignore */
  }
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    /* ignore */
  }
}

/**
 * 目标页卸载（刷新 / 关页）时：只发「同标签或同路由」续跑许可。
 * 禁止再调用 markNavigationHandoff（会无限制把 pending 打回源页）。
 */
export function markOwnerUnloadResume(
  platformId: string,
  sessionId: string,
  route = currentPageRoute(),
) {
  const normalized = normalizeRoute(route);
  try {
    sessionStorage.setItem(NEEDS_RESUME_FLAG, sessionId);
  } catch {
    /* ignore */
  }
  const prior = readYieldLock();
  const pending: HandoffPending = {
    platformId,
    sessionId,
    at: Date.now(),
    sourceRoute: prior?.sourceRoute,
    allowRoute: normalized,
  };
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    /* ignore */
  }
}

/** SPA remount（宿主卸挂 SDK）时打标 */
export function markNeedsResume(sessionId: string) {
  try {
    sessionStorage.setItem(NEEDS_RESUME_FLAG, sessionId);
  } catch {
    /* ignore */
  }
}

/** 仅清同标签 session 旗标（保留跨标签 pending，给慢加载新页消费） */
export function clearSessionHandoffFlags(sessionId: string) {
  try {
    if (sessionStorage.getItem(HANDOFF_FLAG) === sessionId) {
      sessionStorage.removeItem(HANDOFF_FLAG);
    }
  } catch {
    /* ignore */
  }
  try {
    if (sessionStorage.getItem(NEEDS_RESUME_FLAG) === sessionId) {
      sessionStorage.removeItem(NEEDS_RESUME_FLAG);
    }
  } catch {
    /* ignore */
  }
}

/** 同页 click 未开新标签 / 源页已让出时清掉换页许可 */
export function clearNavigationHandoff(platformId: string, sessionId: string) {
  try {
    const pending = readPending();
    if (
      pending &&
      pending.platformId === platformId &&
      pending.sessionId === sessionId
    ) {
      localStorage.removeItem(PENDING_KEY);
    }
  } catch {
    /* ignore */
  }
  clearSessionHandoffFlags(sessionId);
}

/**
 * 同页 click（未检测到外国 claim）后：立刻清 session 旗标，
 * 并延迟清 pending——给慢加载新标签留窗口；若中途已 yield 则跳过。
 */
export function scheduleClearHandoffIfStillOwner(options: {
  platformId: string;
  sessionId: string;
  shouldClear: () => boolean;
  delayMs?: number;
}) {
  clearSessionHandoffFlags(options.sessionId);
  const delayMs = options.delayMs ?? 3200;
  window.setTimeout(() => {
    if (!options.shouldClear()) return;
    clearNavigationHandoff(options.platformId, options.sessionId);
  }, delayMs);
}

/**
 * 消费一次 auto-resume 许可。
 * 已让出的源页：即使仍有旧 session 旗标 / 全局 pending，也一律拒绝。
 */
export function consumeResumePermit(
  platformId: string,
  sessionId: string,
): boolean {
  const route = currentPageRoute();

  if (isYieldedSourceTab(platformId, sessionId, route)) {
    try {
      if (sessionStorage.getItem(HANDOFF_FLAG) === sessionId) {
        sessionStorage.removeItem(HANDOFF_FLAG);
      }
      if (sessionStorage.getItem(NEEDS_RESUME_FLAG) === sessionId) {
        sessionStorage.removeItem(NEEDS_RESUME_FLAG);
      }
    } catch {
      /* ignore */
    }
    try {
      const pending = readPending();
      if (
        pending &&
        pending.platformId === platformId &&
        pending.sessionId === sessionId &&
        (!pending.allowRoute || routesMatch(pending.allowRoute, route))
      ) {
        // 源页不得消费；若 pending 仅限本路由则顺带清掉脏数据
        if (
          routesMatch(pending.sourceRoute, route) ||
          !pending.allowRoute
        ) {
          localStorage.removeItem(PENDING_KEY);
        }
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  let ok = false;
  try {
    const handoff = sessionStorage.getItem(HANDOFF_FLAG);
    const needs = sessionStorage.getItem(NEEDS_RESUME_FLAG);
    if (handoff === sessionId || needs === sessionId) {
      ok = true;
      if (handoff === sessionId) sessionStorage.removeItem(HANDOFF_FLAG);
      if (needs === sessionId) sessionStorage.removeItem(NEEDS_RESUME_FLAG);
    }
  } catch {
    /* ignore */
  }
  try {
    const pending = readPending();
    if (
      pending &&
      pending.platformId === platformId &&
      pending.sessionId === sessionId
    ) {
      const blockedAsSource =
        !!pending.sourceRoute && routesMatch(pending.sourceRoute, route);
      const allowOk =
        !pending.allowRoute || routesMatch(pending.allowRoute, route);
      if (!blockedAsSource && allowOk) {
        ok = true;
        localStorage.removeItem(PENDING_KEY);
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (
      new URL(location.href).searchParams.get(HANDOFF_SESSION_QUERY) ===
      sessionId
    ) {
      ok = true;
    }
  } catch {
    /* ignore */
  }
  return ok;
}

/**
 * 防御：checkpoint 记了 expectedRoute 时，与当前路由差太远则不应盲续。
 * 有明确换页许可（pending/URL）时由调用方跳过此检查。
 */
export function checkpointRouteAllowsResume(
  cp: LoopCheckpoint | null | undefined,
  route = currentPageRoute(),
): boolean {
  if (!cp?.expectedRoute) return true;
  return routesMatch(cp.expectedRoute, route);
}

export function readLoopOwner(): LoopOwnerClaim | null {
  try {
    const raw = localStorage.getItem(OWNER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LoopOwnerClaim;
    if (!parsed?.instanceId || !parsed?.sessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function isForeignLoopOwner(
  platformId: string,
  sessionId: string,
  instanceId: string,
): boolean {
  const owner = readLoopOwner();
  if (!owner) return false;
  if (owner.platformId !== platformId || owner.sessionId !== sessionId) {
    return false;
  }
  return owner.instanceId !== instanceId;
}

/** 新页 / 续跑环声明所有权，通知其它标签停止 */
export function claimLoopOwnership(claim: LoopOwnerClaim) {
  try {
    localStorage.setItem(OWNER_KEY, JSON.stringify(claim));
  } catch {
    /* ignore */
  }
  try {
    const bc = new BroadcastChannel(HANDOFF_CHANNEL);
    bc.postMessage({ type: 'claim', ...claim });
    bc.close();
  } catch {
    /* BroadcastChannel 不可用时靠 storage 事件 */
  }
}

export function releaseLoopOwnership(instanceId: string) {
  try {
    const owner = readLoopOwner();
    if (owner?.instanceId === instanceId) {
      localStorage.removeItem(OWNER_KEY);
    }
  } catch {
    /* ignore */
  }
}

/** 监听其它标签抢占闭环 */
export function subscribeLoopClaims(
  onClaim: (claim: LoopOwnerClaim) => void,
): () => void {
  let bc: BroadcastChannel | null = null;
  function handleClaim(data: unknown) {
    if (!data || typeof data !== 'object') return;
    const msg = data as Record<string, unknown>;
    if (msg.type !== 'claim') return;
    if (
      typeof msg.platformId !== 'string' ||
      typeof msg.sessionId !== 'string' ||
      typeof msg.instanceId !== 'string'
    ) {
      return;
    }
    onClaim({
      platformId: msg.platformId,
      sessionId: msg.sessionId,
      instanceId: msg.instanceId,
      at: typeof msg.at === 'number' ? msg.at : Date.now(),
    });
  }
  try {
    bc = new BroadcastChannel(HANDOFF_CHANNEL);
    bc.onmessage = (ev) => handleClaim(ev.data);
  } catch {
    bc = null;
  }
  function onStorage(ev: StorageEvent) {
    if (ev.key !== OWNER_KEY || !ev.newValue) return;
    try {
      handleClaim({ type: 'claim', ...JSON.parse(ev.newValue) });
    } catch {
      /* ignore */
    }
  }
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('storage', onStorage);
    try {
      bc?.close();
    } catch {
      /* ignore */
    }
  };
}

/** click 后短等：若其它标签已接管则返回 true */
export function waitForForeignClaim(options: {
  platformId: string;
  sessionId: string;
  instanceId: string;
  timeoutMs?: number;
}): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 1600;
  if (
    isForeignLoopOwner(
      options.platformId,
      options.sessionId,
      options.instanceId,
    )
  ) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      unsub();
      resolve(
        isForeignLoopOwner(
          options.platformId,
          options.sessionId,
          options.instanceId,
        ),
      );
    }, timeoutMs);
    const unsub = subscribeLoopClaims((claim) => {
      if (
        claim.platformId === options.platformId &&
        claim.sessionId === options.sessionId &&
        claim.instanceId !== options.instanceId
      ) {
        window.clearTimeout(timer);
        unsub();
        resolve(true);
      }
    });
  });
}

function isFresh(cp: LoopCheckpoint, now = Date.now()): boolean {
  return (
    cp.v === 1 &&
    typeof cp.updatedAt === 'number' &&
    now - cp.updatedAt <= CHECKPOINT_TTL_MS
  );
}

function isValidCheckpoint(raw: unknown): raw is LoopCheckpoint {
  if (!raw || typeof raw !== 'object') return false;
  const o = raw as Record<string, unknown>;
  return (
    o.v === 1 &&
    typeof o.platformId === 'string' &&
    typeof o.sessionId === 'string' &&
    typeof o.goal === 'string' &&
    typeof o.status === 'string' &&
    typeof o.updatedAt === 'number' &&
    Array.isArray(o.messages) &&
    o.loop !== null &&
    typeof o.loop === 'object'
  );
}

/** props → URL → localStorage → 新建；并把稳定 id 写入 localStorage */
export function resolveSessionId(
  platformId: string,
  propsSessionId?: string,
): string {
  if (propsSessionId?.trim()) {
    persistSessionId(platformId, propsSessionId.trim());
    return propsSessionId.trim();
  }
  try {
    const fromUrl = new URL(location.href).searchParams.get(
      HANDOFF_SESSION_QUERY,
    );
    if (fromUrl?.trim()) {
      persistSessionId(platformId, fromUrl.trim());
      return fromUrl.trim();
    }
  } catch {
    /* ignore */
  }
  try {
    const stored = localStorage.getItem(sidKey(platformId));
    if (stored?.trim()) return stored.trim();
  } catch {
    /* ignore */
  }
  const created = `session-${Math.random().toString(16).slice(2)}`;
  persistSessionId(platformId, created);
  return created;
}

export function persistSessionId(platformId: string, sessionId: string) {
  try {
    localStorage.setItem(sidKey(platformId), sessionId);
  } catch {
    /* private mode / quota */
  }
}

export function loadLocalCheckpoint(
  platformId: string,
): LoopCheckpoint | null {
  try {
    const raw = localStorage.getItem(cpKey(platformId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidCheckpoint(parsed)) return null;
    if (parsed.platformId !== platformId) return null;
    if (!isFresh(parsed)) {
      clearLocalCheckpoint(platformId);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function saveLocalCheckpoint(cp: LoopCheckpoint) {
  try {
    localStorage.setItem(cpKey(cp.platformId), JSON.stringify(cp));
    persistSessionId(cp.platformId, cp.sessionId);
  } catch {
    /* private mode / quota */
  }
}

export function clearLocalCheckpoint(platformId: string) {
  try {
    localStorage.removeItem(cpKey(platformId));
  } catch {
    /* ignore */
  }
}

export function appendHandoffParam(url: string, sessionId: string): string {
  try {
    const u = new URL(url, location.origin);
    u.searchParams.set(HANDOFF_SESSION_QUERY, sessionId);
    return u.toString();
  } catch {
    const join = url.includes('?') ? '&' : '?';
    return `${url}${join}${HANDOFF_SESSION_QUERY}=${encodeURIComponent(sessionId)}`;
  }
}

export async function putServerCheckpoint(
  apiBaseUrl: string,
  cp: LoopCheckpoint,
): Promise<boolean> {
  try {
    const res = await fetch(
      `${apiBaseUrl.replace(/\/$/, '')}/v1/sessions/${encodeURIComponent(cp.sessionId)}/checkpoint`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cp),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function getServerCheckpoint(
  apiBaseUrl: string,
  platformId: string,
  sessionId: string,
): Promise<LoopCheckpoint | null> {
  try {
    const q = new URLSearchParams({ platformId });
    const res = await fetch(
      `${apiBaseUrl.replace(/\/$/, '')}/v1/sessions/${encodeURIComponent(sessionId)}/checkpoint?${q}`,
    );
    if (res.status === 404) return null;
    if (!res.ok) return null;
    const parsed: unknown = await res.json();
    if (!isValidCheckpoint(parsed)) return null;
    if (parsed.platformId !== platformId) return null;
    if (!isFresh(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 双写：local 必须；server 失败返回 false（同域不阻断） */
export async function saveCheckpointDual(
  apiBaseUrl: string,
  cp: LoopCheckpoint,
): Promise<{ local: true; server: boolean }> {
  saveLocalCheckpoint(cp);
  const server = await putServerCheckpoint(apiBaseUrl, cp);
  return { local: true, server };
}

/**
 * 解析可 resume 的 running checkpoint：
 * local 优先；若 URL 带 session 或 local 无 running，再试 server。
 */
export async function loadResumeCheckpoint(options: {
  apiBaseUrl: string;
  platformId: string;
  sessionId: string;
}): Promise<LoopCheckpoint | null> {
  const local = loadLocalCheckpoint(options.platformId);
  if (
    local &&
    local.status === 'running' &&
    local.sessionId === options.sessionId
  ) {
    return local;
  }

  const fromUrl = (() => {
    try {
      return new URL(location.href).searchParams.has(HANDOFF_SESSION_QUERY);
    } catch {
      return false;
    }
  })();

  if (fromUrl || !local || local.status !== 'running') {
    const remote = await getServerCheckpoint(
      options.apiBaseUrl,
      options.platformId,
      options.sessionId,
    );
    if (remote?.status === 'running') {
      saveLocalCheckpoint(remote);
      return remote;
    }
  }

  if (local?.status === 'running') return local;
  return null;
}

export function markCheckpointIdle(
  platformId: string,
  sessionId: string,
  apiBaseUrl: string,
  partial?: Partial<
    Omit<LoopCheckpoint, 'status' | 'v' | 'platformId' | 'sessionId'>
  >,
) {
  const prev = loadLocalCheckpoint(platformId);
  const cp: LoopCheckpoint = {
    v: 1,
    platformId,
    sessionId,
    goal: partial?.goal ?? prev?.goal ?? '',
    messages: partial?.messages ?? prev?.messages ?? [],
    args: partial?.args ?? prev?.args ?? {},
    loop: partial?.loop ?? prev?.loop ?? { turn: 0 },
    status: 'idle',
    expectedRoute: partial?.expectedRoute ?? prev?.expectedRoute,
    updatedAt: Date.now(),
  };
  void saveCheckpointDual(apiBaseUrl, cp);
  clearSourceYielded(platformId, sessionId);
  clearNavigationHandoff(platformId, sessionId);
}
