import type { ChatRequest, PageSnapshot } from '@pantomime/agent-protocol';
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

/**
 * 解析请求快照：完整 tree 则写入缓存；reuse / 空 tree 则按 fingerprint 读缓存。
 */
export async function resolveRequestSnapshot(
  kv: KvStore,
  request: ChatRequest,
): Promise<PageSnapshot | undefined> {
  const snap = request.context?.snapshot;
  const key = snapRawKey(request.platformId, request.sessionId);

  if (snap && Array.isArray(snap.tree) && snap.tree.length > 0) {
    const payload: CachedRaw = {
      fingerprint: snap.fingerprint,
      snapshot: snap,
    };
    try {
      await kv.set(key, JSON.stringify(payload), SNAPSHOT_CACHE_TTL_SECONDS);
    } catch {
      /* ignore cache write */
    }
    return snap;
  }

  const wantFp = snap?.fingerprint;
  const reuse = Boolean(request.context?.snapshotReuse) || Boolean(wantFp);
  if (!reuse) return snap;

  try {
    const raw = await kv.get(key);
    if (!raw) return snap;
    const cached = JSON.parse(raw) as CachedRaw;
    if (!cached?.snapshot?.tree?.length) return snap;
    if (wantFp && cached.fingerprint !== wantFp) return snap;
    return {
      ...cached.snapshot,
      route: snap?.route || cached.snapshot.route,
      title: snap?.title ?? cached.snapshot.title,
      focusUid: snap?.focusUid ?? cached.snapshot.focusUid,
    };
  } catch {
    return snap;
  }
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
