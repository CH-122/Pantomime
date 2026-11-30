import { Injectable } from '@nestjs/common';
import type { LoopCheckpoint } from '@pantomime/agent-protocol';

const TTL_MS = 30 * 60 * 1000;

interface Stored {
  cp: LoopCheckpoint;
  expiresAt: number;
}

/** 首版内存存档；多副本部署需后续换 Redis/DB */
@Injectable()
export class SessionCheckpointService {
  private readonly store = new Map<string, Stored>();

  put(sessionId: string, cp: LoopCheckpoint): LoopCheckpoint {
    this.gc();
    const normalized: LoopCheckpoint = {
      ...cp,
      v: 1,
      sessionId,
      updatedAt: Date.now(),
    };
    this.store.set(sessionId, {
      cp: normalized,
      expiresAt: Date.now() + TTL_MS,
    });
    return normalized;
  }

  get(sessionId: string, platformId: string): LoopCheckpoint | null {
    this.gc();
    const row = this.store.get(sessionId);
    if (!row) return null;
    if (row.expiresAt < Date.now()) {
      this.store.delete(sessionId);
      return null;
    }
    if (row.cp.platformId !== platformId) return null;
    if (Date.now() - row.cp.updatedAt > TTL_MS) {
      this.store.delete(sessionId);
      return null;
    }
    return row.cp;
  }

  private gc() {
    const now = Date.now();
    for (const [key, row] of this.store) {
      if (row.expiresAt < now) this.store.delete(key);
    }
  }
}
