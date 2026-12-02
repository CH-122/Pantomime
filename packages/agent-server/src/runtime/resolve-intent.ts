import type { ChatRequest } from '@pantomime/agent-protocol';
import type { LlmService } from '../llm/llm.service';
import { isActLoopRequest } from '../llm/conversation-memory';
import { routeIntentByRules, type RouteResult } from './intent-router';

/**
 * 统一意图：闭环跳过；规则高置信直接用；否则 LLM；失败回规则。
 * sync / stream 共用，避免两边漂移。
 */
export async function resolveChatIntent(
  body: ChatRequest,
  llm: LlmService,
  warn?: (message: string) => void,
): Promise<RouteResult> {
  if (isActLoopRequest(body)) {
    return {
      intent: 'operate',
      confidence: 1,
      reason: '操作闭环进行中',
      source: 'llm',
    };
  }

  const rules = routeIntentByRules(body.message);
  if (
    rules.confidence >= 0.7 &&
    (rules.intent === 'describe_page' ||
      rules.intent === 'operate' ||
      rules.intent === 'chat' ||
      rules.intent === 'navigate')
  ) {
    return rules;
  }

  if (!llm.isEnabled()) {
    return rules;
  }

  try {
    return await llm.classifyIntent(body);
  } catch (err) {
    warn?.(
      `意图 LLM 失败，用规则：${err instanceof Error ? err.message : String(err)}`,
    );
    return rules;
  }
}

export function intentLabel(intent: string): string {
  const map: Record<string, string> = {
    describe_page: '查看页面',
    operate: '页面操作',
    navigate: '页面跳转',
    chat: '闲聊',
    unknown: '待确认',
  };
  return map[intent] || intent;
}
