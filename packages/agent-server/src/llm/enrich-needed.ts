import type {
  ChatRequest,
  ChatResponse,
  PageSnapshot,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

const MAX_ENRICH = 2;

/**
 * 扁平快照是否不够用 → 需要 SDK 深扫 regions。
 * 判定保持通用：截断 / 探索无进展 / 存在悬停线索但操作仍推进不了。
 * 不用业务同义词表。
 */
export function evaluateEnrichNeed(
  request: ChatRequest,
  intent: RouteIntent,
): EnrichNeed {
  const empty: EnrichNeed = { needed: false, reason: '', focus: [] };
  if (intent !== 'operate' && intent !== 'navigate') return empty;

  const snap = request.context?.snapshot;
  if (!snap) return empty;

  const enrichCount = request.context?.loop?.enrichCount ?? 0;
  if (enrichCount >= MAX_ENRICH) return empty;
  if (enrichCount >= 1) return empty;
  if (snap.regions && snap.regions.length > 0) return empty;

  const focus = extractFocus(request.message);
  const tree = snap.tree ?? [];
  const visibleActions = tree.filter(
    (n) =>
      (n.clickable || n.category === 'action') &&
      !n.hiddenUntilHover &&
      !n.states?.includes('disabled'),
  );
  const hasHoverHidden = tree.some((n) => n.hiddenUntilHover);
  const history = request.context?.loop?.history ?? [];
  const exploreCount = history.filter((h) =>
    ['hover', 'click', 'waitFor'].includes(h.act.action),
  ).length;

  // 已有足够可见操作入口时，交给 LLM / 通用探索，不必深扫
  if (visibleActions.length >= 3 && !snap.truncated) {
    return empty;
  }

  // 快照几乎没有可点短操作，且疑似有悬停层 → 升级
  if (visibleActions.length === 0 && hasHoverHidden) {
    return {
      needed: true,
      reason: '扁平快照可见操作很少，但存在悬停条件动作，升级区域结构',
      focus,
    };
  }

  if (exploreCount >= 2 && visibleActions.length <= 1) {
    return {
      needed: true,
      reason: '探索后可点入口仍不足，升级区域结构',
      focus,
    };
  }

  if (snap.truncated && visibleActions.length <= 2) {
    return {
      needed: true,
      reason: '快照已截断且可见操作偏少，升级深扫',
      focus,
    };
  }

  return empty;
}

export interface EnrichNeed {
  needed: boolean;
  reason: string;
  focus: string[];
}

export function buildEnrichResponse(need: EnrichNeed): ChatResponse {
  const decision: RuntimeDecision = {
    type: 'enrich',
    reason: need.reason,
    focus: need.focus.length ? need.focus : undefined,
  };
  return {
    decision,
    reply: `当前扁平页面快照不够用（${need.reason}）。我先深扫卡片和悬停操作区，再继续规划。`,
  };
}

export function maybeUpgradeGiveUpToEnrich(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  const type = response.decision.type;
  if (
    type === 'act' ||
    type === 'ask' ||
    type === 'execute' ||
    type === 'enrich'
  ) {
    return response;
  }
  if (type === 'done' && !looksLikeGiveUp(response.reply)) return response;

  const need = evaluateEnrichNeed(request, intent);
  if (!need.needed) return response;
  return buildEnrichResponse(need);
}

export function extractFocus(goal: string): string[] {
  return goal
    .toLowerCase()
    .split(/[\s,，。、:：/\\|()（）【】\[\]{}"'“”]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .filter(
      (t) =>
        ![
          '帮我',
          '打开',
          '进入',
          '点击',
          '一下',
          '进行',
          '操作',
          '页面',
        ].includes(t),
    )
    .slice(0, 8);
}

function looksLikeGiveUp(reply: string): boolean {
  return /无法|没有|不能|找不到|做不到|无法继续|无法执行|未见|不存在/.test(
    reply || '',
  );
}

export function snapshotHasActionHint(
  snap: PageSnapshot | undefined,
): boolean {
  if (!snap) return false;
  return (snap.tree ?? []).some(
    (n) => n.clickable || n.category === 'action' || n.hiddenUntilHover,
  );
}
