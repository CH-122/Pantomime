/** Redis 键值存储（checkpoint / 对话摘要等短时态）；必须配置 REDIS_URL */
export interface KvStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  ping(): Promise<boolean>;
}

export const KV_STORE = Symbol('KV_STORE');

export const CHECKPOINT_TTL_SECONDS = 30 * 60;
export const CONV_SUMMARY_TTL_SECONDS = 30 * 60;
export const SNAPSHOT_CACHE_TTL_SECONDS = 30 * 60;
/** 操作闭环内冻结的 IA 路径规划（与 checkpoint 同级寿命） */
export const IA_NAV_PRIOR_TTL_SECONDS = 30 * 60;

export function checkpointKey(sessionId: string): string {
  return `pantomime:checkpoint:${sessionId}`;
}

/**
 * 同一 session + task 内复用首轮图谱匹配；无 taskId 时退化为 session 级。
 * 禁止跨 task 串路径。
 */
export function iaNavPriorKey(
  platformId: string,
  sessionId: string,
  taskId?: string | null,
): string {
  const task = (taskId || '').trim() || '_';
  return `pantomime:ia-nav:${platformId}:${sessionId}:${task}`;
}

export function convSummaryKey(
  platformId: string,
  sessionId: string,
): string {
  return `pantomime:conv-summary:${platformId}:${sessionId}`;
}

/** 会话最近一次完整 PageSnapshot（供 snapshotReuse） */
export function snapRawKey(platformId: string, sessionId: string): string {
  return `pantomime:snap-raw:${platformId}:${sessionId}`;
}

/** 会话内 fingerprint + 意图 → 投影结果缓存（勿跨 session，避免串 uid） */
export function snapProjKey(
  platformId: string,
  sessionId: string,
  fingerprint: string,
  intent: string,
): string {
  return `pantomime:snap-proj:${platformId}:${sessionId}:${fingerprint}:${intent}`;
}
