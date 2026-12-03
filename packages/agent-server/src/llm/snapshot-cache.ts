import {
  normalizeWireSnapshot,
  type ChatRequest,
  type PageSnapshot,
} from '@pantomime/agent-protocol';
import {
  SNAPSHOT_CACHE_TTL_SECONDS,
  snapProjKey,
  snapRawKey,
  type KvStore,
} from '../kv/kv.types';
import {
  projectSnapshotForPrompt,
  type SnapshotPromptIntent,
} from './snapshot-for-prompt';

interface CachedRaw {
  fingerprint: string;
  snapshot: PageSnapshot;
}

export interface ResolveSnapshotResult {
  snapshot?: PageSnapshot;
  /** reuse 请求但缓存未命中或 fingerprint 不一致 */
  snapshotCacheMiss?: boolean;
}

/**
 * 解析请求快照：
 * - 有 treeText / 非空 tree → normalize 后写入缓存
 * - reuse / 空载荷 → 按 fingerprint 读缓存；miss 不返回脏树
 */
export async function resolveRequestSnapshot(
  kv: KvStore,
  request: ChatRequest,
): Promise<ResolveSnapshotResult> {
  const snap = request.context?.snapshot;
  const key = snapRawKey(request.platformId, request.sessionId);
  const wantReuse = Boolean(request.context?.snapshotReuse);
  const wantFp = snap?.fingerprint;
  const hasWireBody = hasFullWireSnapshot(snap);

  if (hasWireBody && snap) {
    const normalized = normalizeWireSnapshot(snap);
    if (normalized && normalized.tree.length > 0) {
      const payload: CachedRaw = {
        fingerprint: normalized.fingerprint,
        snapshot: normalized,
      };
      try {
        await kv.set(key, JSON.stringify(payload), SNAPSHOT_CACHE_TTL_SECONDS);
      } catch {
        /* ignore cache write */
      }
      return { snapshot: normalized };
    }
  }

  if (!wantReuse && !wantFp) {
    return { snapshot: snap ? normalizeWireSnapshot(snap) : undefined };
  }

  try {
    const raw = await kv.get(key);
    if (!raw) {
      return {
        snapshot: undefined,
        snapshotCacheMiss: wantReuse || Boolean(wantFp && !hasWireBody),
      };
    }
    const cached = JSON.parse(raw) as CachedRaw;
    if (!cached?.snapshot?.tree?.length) {
      return {
        snapshot: undefined,
        snapshotCacheMiss: wantReuse || Boolean(wantFp && !hasWireBody),
      };
    }
    if (wantFp && cached.fingerprint !== wantFp) {
      return {
        snapshot: undefined,
        snapshotCacheMiss: true,
      };
    }
    const merged: PageSnapshot = {
      ...cached.snapshot,
      route: snap?.route || cached.snapshot.route,
      title: snap?.title ?? cached.snapshot.title,
      focusUid: snap?.focusUid ?? cached.snapshot.focusUid,
    };
    return { snapshot: normalizeWireSnapshot(merged) ?? merged };
  } catch {
    return {
      snapshot: undefined,
      snapshotCacheMiss: wantReuse,
    };
  }
}

function hasFullWireSnapshot(snap: PageSnapshot | undefined): boolean {
  if (!snap) return false;
  if (typeof snap.treeText === 'string' && snap.treeText.trim()) return true;
  if (Array.isArray(snap.tree) && snap.tree.length > 0 && snap.tree[0]?.uid) {
    return true;
  }
  return false;
}

/** 投影快照；按会话内 fingerprint+intent 缓存，页未变时跳过重算 */
export async function projectSnapshotCached(
  kv: KvStore,
  snapshot: PageSnapshot | undefined,
  intent: SnapshotPromptIntent,
  scope?: { platformId: string; sessionId: string },
): Promise<Record<string, unknown> | null> {
  if (!snapshot) return null;
  const key = snapProjKey(
    scope?.platformId || '_',
    scope?.sessionId || '_',
    snapshot.fingerprint || 'none',
    intent,
  );

  try {
    const hit = await kv.get(key);
    if (hit) {
      const parsed = JSON.parse(hit) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {
    /* miss */
  }

  const projected = projectSnapshotForPrompt(snapshot, intent);
  if (projected) {
    try {
      await kv.set(
        key,
        JSON.stringify(projected),
        SNAPSHOT_CACHE_TTL_SECONDS,
      );
    } catch {
      /* ignore */
    }
  }
  return projected;
}
