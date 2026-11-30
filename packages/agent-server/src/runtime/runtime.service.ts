import { Injectable, Logger } from '@nestjs/common';
import type {
  ChatRequest,
  ChatResponse,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import { LlmService } from '../llm/llm.service';
import { applyMutationModeGuard } from '../llm/mutation-mode';
import { routeIntentByRules, type RouteResult } from './intent-router';
import { orchestrate as orchestrateRules } from './orchestrate';

/**
 * 运行时编排：
 * - 已配置 OpenAI → LLM 意图分类 + LLM 决策
 * - 未配置 / 失败 → 规则意图 + 规则决策
 */
@Injectable()
export class RuntimeService {
  private readonly logger = new Logger(RuntimeService.name);

  constructor(private readonly llm: LlmService) {}

  async chat(
    request: ChatRequest,
    published: PublishedManifest | null,
  ): Promise<ChatResponse> {
    const hasSnapshot = Boolean(request.context?.snapshot);

    if (hasSnapshot && this.llm.isEnabled()) {
      try {
        const routed = await this.llm.classifyIntent(request);
        this.logger.log(
          `意图(${routed.source})=${routed.intent} conf=${routed.confidence} ${routed.reason}`,
        );

        const { response, intent } = await this.llm.decideAct(
          request,
          published,
          routed.intent,
        );
        return {
          ...response,
          reply: withEngineTag(
            response.reply,
            `llm/${intent}`,
            routed,
          ),
        };
      } catch (err) {
        this.logger.warn(
          `LLM 决策失败，回退规则引擎：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        const rulesRoute = routeIntentByRules(request.message);
        const fallback = applyMutationModeGuard(
          request,
          rulesRoute.intent,
          orchestrateRules(request, published),
        );
        return {
          ...fallback,
          reply: withEngineTag(fallback.reply, 'rules-fallback', rulesRoute),
        };
      }
    }

    const rulesRoute = routeIntentByRules(request.message);
    const rules = applyMutationModeGuard(
      request,
      rulesRoute.intent,
      orchestrateRules(request, published),
    );
    if (hasSnapshot) {
      return {
        ...rules,
        reply: withEngineTag(rules.reply, `rules/${rulesRoute.intent}`, rulesRoute),
      };
    }
    return rules;
  }

  llmEnabled(): boolean {
    return this.llm.isEnabled();
  }
}

function withEngineTag(
  reply: string,
  engine: string,
  routed?: RouteResult,
): string {
  if (process.env.NODE_ENV === 'production') return reply;
  if (!reply) return reply;
  const intentPart = routed
    ? ` intent=${routed.intent}@${routed.source}`
    : '';
  return `${reply}\n\n〔引擎: ${engine}${intentPart}〕`;
}
