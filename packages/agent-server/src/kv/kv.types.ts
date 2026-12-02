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

export function checkpointKey(sessionId: string): string {
  return `pantomime:checkpoint:${sessionId}`;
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
