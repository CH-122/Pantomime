import type {
  KnowledgePlanResult,
} from '@pantomime/agent-protocol';
import {
  IA_NAV_PRIOR_TTL_SECONDS,
  iaNavPriorKey,
  type KvStore,
} from '../kv/kv.types';

/** 首轮图谱规划冻结件：闭环内禁止重匹配，只按路由刷新投影 */
export interface FrozenIaNavPrior {
  goal: string;
  knowledgeVersion: string;
  plan: KnowledgePlanResult;
  frozenAt: number;
}

export async function readFrozenIaNavPrior(
  kv: KvStore,
  params: {
    platformId: string;
    sessionId: string;
    taskId?: string | null;
  },
): Promise<FrozenIaNavPrior | null> {
  const raw = await kv.get(
    iaNavPriorKey(params.platformId, params.sessionId, params.taskId),
  );
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as FrozenIaNavPrior;
    if (
      !parsed ||
      typeof parsed.goal !== 'string' ||
      typeof parsed.knowledgeVersion !== 'string' ||
      !parsed.plan ||
      !parsed.plan.matched
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function writeFrozenIaNavPrior(
  kv: KvStore,
  params: {
    platformId: string;
    sessionId: string;
    taskId?: string | null;
    goal: string;
    knowledgeVersion: string;
    plan: KnowledgePlanResult;
  },
): Promise<void> {
  const payload: FrozenIaNavPrior = {
    goal: params.goal,
    knowledgeVersion: params.knowledgeVersion,
    plan: params.plan,
    frozenAt: Date.now(),
  };
  await kv.set(
    iaNavPriorKey(params.platformId, params.sessionId, params.taskId),
    JSON.stringify(payload),
    IA_NAV_PRIOR_TTL_SECONDS,
  );
}

export async function clearFrozenIaNavPrior(
  kv: KvStore,
  params: {
    platformId: string;
    sessionId: string;
    taskId?: string | null;
  },
): Promise<void> {
  await kv.del(
    iaNavPriorKey(params.platformId, params.sessionId, params.taskId),
  );
}

export function sameFrozenGoal(cachedGoal: string, message: string): boolean {
  return cachedGoal.trim() === (message || '').trim();
}
