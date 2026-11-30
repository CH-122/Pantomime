import {
  HANDOFF_SESSION_QUERY,
  type LoopCheckpoint,
} from '@pantomime/agent-protocol';

export const CHECKPOINT_TTL_MS = 30 * 60 * 1000;
const PENDING_TTL_MS = 2 * 60 * 1000;

const HANDOFF_FLAG = 'pantomime:handoff';
const NEEDS_RESUME_FLAG = 'pantomime:needs-resume';
/** 跨标签共享：新标签可读到换页许可 */
const PENDING_KEY = 'pantomime:handoff-pending';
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

/** 整页跳转 / 新标签打开前打标（localStorage 跨标签 + sessionStorage 同标签） */
export function markNavigationHandoff(platformId: string, sessionId: string) {
  const pending: HandoffPending = { platformId, sessionId, at: Date.now() };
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

/** SPA remount（宿主卸挂 SDK）时打标 */
export function markNeedsResume(sessionId: string) {
  try {
    sessionStorage.setItem(NEEDS_RESUME_FLAG, sessionId);
  } catch {
    /* ignore */
  }
}

/** 同页 click 未开新标签时清掉 pending，避免误 resume */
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
  try {
    if (sessionStorage.getItem(HANDOFF_FLAG) === sessionId) {
      sessionStorage.removeItem(HANDOFF_FLAG);
    }
  } catch {
    /* ignore */
  }
}

export function consumeResumePermit(
  platformId: string,
  sessionId: string,
): boolean {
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
      ok = true;
      localStorage.removeItem(PENDING_KEY);
    }
  } catch {
    /* ignore */
  }
  try {
    if (new URL(location.href).searchParams.get(HANDOFF_SESSION_QUERY) === sessionId) {
      ok = true;
    }
  } catch {
    /* ignore */
  }
  return ok;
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
  partial?: Partial<Omit<LoopCheckpoint, 'status' | 'v' | 'platformId' | 'sessionId'>>,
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
}
