import { Inject, Injectable } from '@nestjs/common';
import type { LoopCheckpoint } from '@pantomime/agent-protocol';
import {
  CHECKPOINT_TTL_SECONDS,
  checkpointKey,
  KV_STORE,
  type KvStore,
} from '../kv/kv.types';

/** 跨页闭环存档（Redis；依赖 REDIS_URL） */
@Injectable()
export class SessionCheckpointService {
  constructor(@Inject(KV_STORE) private readonly kv: KvStore) {}

  async put(sessionId: string, cp: LoopCheckpoint): Promise<LoopCheckpoint> {
    const normalized: LoopCheckpoint = {
      ...cp,
      v: 1,
      sessionId,
      updatedAt: Date.now(),
    };
    await this.kv.set(
      checkpointKey(sessionId),
      JSON.stringify(normalized),
      CHECKPOINT_TTL_SECONDS,
    );
    return normalized;
  }

  async get(
    sessionId: string,
    platformId: string,
  ): Promise<LoopCheckpoint | null> {
    const raw = await this.kv.get(checkpointKey(sessionId));
    if (!raw) return null;

    let cp: LoopCheckpoint;
    try {
      cp = JSON.parse(raw) as LoopCheckpoint;
    } catch {
      await this.kv.del(checkpointKey(sessionId));
      return null;
    }

    if (cp.platformId !== platformId) return null;
    if (Date.now() - (cp.updatedAt || 0) > CHECKPOINT_TTL_SECONDS * 1000) {
      await this.kv.del(checkpointKey(sessionId));
      return null;
    }
    return cp;
  }
}
