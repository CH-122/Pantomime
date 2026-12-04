import type {
  AgentAct,
  ChatResponse,
  KnowledgeAgentProjection,
} from '@pantomime/agent-protocol';

/**
 * 未到目标页时：把「进入模块/页面」的 click 提升为 navigate（步骤级导航）。
 * 仍保留 uid，供 SDK 点 SPA 入口；route 能补则补。
 */
export function promoteEntryClickToNavigate(
  response: ChatResponse,
  iaNavPrior?: KnowledgeAgentProjection | null,
): ChatResponse {
  if (response.decision.type !== 'act') return response;
  const act = response.decision.act;
  if (act.action === 'navigate') {
    return maybeAttachEntryRoute(response, act, iaNavPrior);
  }
  if (act.action !== 'click' || !act.uid) return response;

  // 已在目标页 / 表单已开：页内 click 保持 click
  if (
    iaNavPrior?.onTargetRoute === true ||
    iaNavPrior?.onTargetForm === true
  ) {
    return response;
  }

  if (!looksLikeEntryNavigation(act, iaNavPrior)) return response;

  const route =
    act.route ||
    matchEntryRoute(act, iaNavPrior) ||
    undefined;

  if (response.decision.type !== 'act') return response;
  return {
    ...response,
    decision: {
      type: 'act',
      act: {
        ...act,
        action: 'navigate',
        ...(route ? { route } : {}),
      },
      args: response.decision.args,
      confirmRequired: response.decision.confirmRequired,
      confirmMessage: response.decision.confirmMessage,
    },
  };
}

function maybeAttachEntryRoute(
  response: ChatResponse,
  act: AgentAct,
  iaNavPrior?: KnowledgeAgentProjection | null,
): ChatResponse {
  if (act.route || !iaNavPrior) return response;
  if (response.decision.type !== 'act') return response;
  const route = matchEntryRoute(act, iaNavPrior);
  if (!route) return response;
  return {
    ...response,
    decision: {
      type: 'act',
      act: { ...act, route },
      args: response.decision.args,
      confirmRequired: response.decision.confirmRequired,
      confirmMessage: response.decision.confirmMessage,
    },
  };
}

function looksLikeEntryNavigation(
  act: AgentAct,
  iaNavPrior?: KnowledgeAgentProjection | null,
): boolean {
  const desc = (act.description || '').trim();
  if (/进入|前往|打开|跳转|导航/.test(desc)) return true;
  if (!iaNavPrior?.entryHints?.length) {
    // 无先验时：未在目标页的「短入口」描述也视为导航（避免误伤页内筛选）
    return false;
  }
  const labelHit = iaNavPrior.entryHints.some((h) => {
    const label = (h.label || '').trim();
    return label.length >= 2 && desc.includes(label);
  });
  return labelHit;
}

function matchEntryRoute(
  act: AgentAct,
  iaNavPrior?: KnowledgeAgentProjection | null,
): string | undefined {
  if (!iaNavPrior?.entryHints?.length) return undefined;
  const desc = (act.description || '').trim();
  for (const h of iaNavPrior.entryHints) {
    const label = (h.label || '').trim();
    if (label.length >= 2 && desc.includes(label) && h.routePath) {
      return h.routePath;
    }
  }
  // 仅一个带 path 的入口时，作为弱回退
  const withPath = iaNavPrior.entryHints.filter((h) => h.routePath);
  if (withPath.length === 1) return withPath[0]?.routePath;
  return undefined;
}
