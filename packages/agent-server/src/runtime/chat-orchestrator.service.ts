import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ChatRequest,
  ChatResponse,
  KnowledgeAgentProjection,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import { generateText } from 'ai';
import { ManifestService } from '../governance/manifest.service';
import { buildKnowledgeAgentProjection } from '../knowledge/build-agent-projection';
import { KnowledgePlanService } from '../knowledge/knowledge-plan.service';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { AiSdkProvider } from '../llm/ai-sdk.provider';
import {
  buildAnswerSystemPrompt,
  buildAnswerUserPrompt,
} from '../llm/answer-prompt';
import { isActLoopRequest } from '../llm/conversation-memory';
import { LlmService } from '../llm/llm.service';
import { applyMutationModeGuard } from '../llm/mutation-mode';
import {
  projectSnapshotCached,
  resolveRequestSnapshot,
} from '../llm/snapshot-cache';
import { KV_STORE, type KvStore } from '../kv/kv.types';
import { routeIntentByRules, type RouteResult } from './intent-router';
import { orchestrate as orchestrateRules } from './orchestrate';
import { intentLabel, resolveChatIntent } from './resolve-intent';

export interface AnswerStreamParams {
  system: string;
  prompt: string;
  temperature: number;
}

export interface ChatOrchestrateHooks {
  onPhase?: (phase: string, message: string) => void;
  onIntent?: (routed: RouteResult) => void;
  /**
   * 提供则问答走调用方流式实现（须返回全文）；
   * 不提供则 orchestrator 内 generateText（/sync）。
   */
  streamAnswer?: (params: AnswerStreamParams) => Promise<string>;
}

export interface ChatOrchestrateResult {
  response: ChatResponse;
  routed: RouteResult;
  /** 供非 production reply 标注 */
  engine: string;
}

/**
 * sync / stream 共享编排：同一输入 → 同一语义 ChatResponse。
 * 传输层（SSE / JSON）由调用方处理。
 */
@Injectable()
export class ChatOrchestrator {
  private readonly logger = new Logger(ChatOrchestrator.name);

  constructor(
    private readonly manifests: ManifestService,
    private readonly knowledge: KnowledgeService,
    private readonly knowledgePlan: KnowledgePlanService,
    private readonly llm: LlmService,
    private readonly aiSdk: AiSdkProvider,
    @Inject(KV_STORE) private readonly kv: KvStore,
  ) {}

  llmEnabled(): boolean {
    return this.llm.isEnabled();
  }

  async run(
    request: ChatRequest,
    hooks: ChatOrchestrateHooks = {},
    published?: PublishedManifest | null,
  ): Promise<ChatOrchestrateResult> {
    const body = await this.hydrateSnapshot(request);
    hooks.onPhase?.('manifest', '正在加载能力配置…');
    const manifest =
      published !== undefined
        ? published
        : await this.manifests.getPublished(body.platformId);

    const hasSnapshot = Boolean(body.context?.snapshot?.tree?.length);
    const canLlm = hasSnapshot && this.llm.isEnabled() && this.aiSdk.isConfigured();

    if (canLlm) {
      try {
        return await this.runLlmPath(body, manifest, hooks);
      } catch (err) {
        this.logger.warn(
          `LLM 决策失败，回退规则引擎：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        hooks.onPhase?.('rules', '模型暂不可用，改用本地规则…');
        return this.runRulesPath(body, manifest, hooks, 'rules-fallback');
      }
    }

    hooks.onPhase?.('rules', '正在用本地规则处理…');
    return this.runRulesPath(body, manifest, hooks, 'rules');
  }

  private async hydrateSnapshot(request: ChatRequest): Promise<ChatRequest> {
    const resolvedSnap = await resolveRequestSnapshot(this.kv, request);
    if (!resolvedSnap) return request;
    request.context = {
      ...(request.context ?? {}),
      snapshot: resolvedSnap,
    };
    return request;
  }

  private async runLlmPath(
    body: ChatRequest,
    published: PublishedManifest | null,
    hooks: ChatOrchestrateHooks,
  ): Promise<ChatOrchestrateResult> {
    hooks.onPhase?.('intent', '正在识别意图…');
    const routed = await resolveChatIntent(body, this.llm, (msg) =>
      this.logger.warn(msg),
    );
    hooks.onIntent?.(routed);
    hooks.onPhase?.(
      'intent_done',
      `意图：${intentLabel(routed.intent)}，继续处理…`,
    );

    if (routed.intent === 'describe_page' || routed.intent === 'chat') {
      hooks.onPhase?.('generate', '正在生成回答…');
      const iaNavPrior = await this.loadIaNavPrior(body, {
        allowLlmMatch: routed.intent === 'chat',
      });
      const response = await this.answerQuestion(
        body,
        routed.intent,
        hooks.streamAnswer,
        iaNavPrior,
      );
      hooks.onPhase?.('done', '完成');
      return {
        response,
        routed,
        engine: `llm/answer/${routed.intent}`,
      };
    }

    hooks.onPhase?.('decide', '正在规划下一步操作…');
    const turn = body.context?.loop?.turn ?? 0;
    const iaNavPrior = await this.loadIaNavPrior(body, {
      allowLlmMatch: turn === 0,
    });
    if (iaNavPrior) {
      hooks.onPhase?.(
        'knowledge',
        iaNavPrior.matchedTitle
          ? `已加载平台知识先验：${iaNavPrior.matchedTitle}`
          : '已加载平台知识先验',
      );
    }
    const { response, intent } = await this.llm.decideAct(
      body,
      published,
      routed.intent,
      iaNavPrior,
    );
    const finalRouted: RouteResult = { ...routed, intent };
    hooks.onIntent?.(finalRouted);
    hooks.onPhase?.('reply', '正在输出结果…');
    hooks.onPhase?.('done', '完成');
    return {
      response,
      routed: finalRouted,
      engine: `llm/${intent}`,
    };
  }

  private async answerQuestion(
    body: ChatRequest,
    intent: 'describe_page' | 'chat',
    streamAnswer?: ChatOrchestrateHooks['streamAnswer'],
    iaNavPrior?: KnowledgeAgentProjection | null,
  ): Promise<ChatResponse> {
    const inLoop = isActLoopRequest(body);
    const conversation = inLoop
      ? { recent: [] }
      : await this.llm.prepareConversation(body);
    const snapshot = await projectSnapshotCached(
      this.kv,
      body.context?.snapshot,
      intent,
      { platformId: body.platformId, sessionId: body.sessionId },
    );
    const system = buildAnswerSystemPrompt(intent);
    const prompt = buildAnswerUserPrompt(
      body,
      conversation,
      snapshot,
      iaNavPrior,
    );
    const temperature = 0.3;

    const fullText = streamAnswer
      ? await streamAnswer({ system, prompt, temperature })
      : (
          await generateText({
            model: this.aiSdk.languageModel(),
            system,
            prompt,
            temperature,
          })
        ).text;

    const text = fullText || '';
    return {
      decision: { type: 'answer', markdown: text },
      reply: text,
    };
  }

  private runRulesPath(
    body: ChatRequest,
    published: PublishedManifest | null,
    hooks: ChatOrchestrateHooks,
    engine: string,
  ): ChatOrchestrateResult {
    const rulesRoute = routeIntentByRules(body.message);
    hooks.onIntent?.(rulesRoute);
    const response = applyMutationModeGuard(
      body,
      rulesRoute.intent,
      orchestrateRules(body, published),
    );
    const tag =
      engine === 'rules-fallback'
        ? 'rules-fallback'
        : body.context?.snapshot?.tree?.length
          ? `rules/${rulesRoute.intent}`
          : 'rules';
    hooks.onPhase?.('reply', '正在输出结果…');
    hooks.onPhase?.('done', '完成');
    return { response, routed: rulesRoute, engine: tag };
  }

  /**
   * 加载已发布 IA → 试规划同款匹配 → Runtime 投影。
   * 无发布包 / 匹配失败时返回 null，不阻断决策。
   */
  private async loadIaNavPrior(
    body: ChatRequest,
    options: { allowLlmMatch: boolean },
  ): Promise<KnowledgeAgentProjection | null> {
    try {
      const pkg = await this.knowledge.getPublished(body.platformId);
      if (!pkg?.graph?.nodes?.length) return null;

      const plan = await this.knowledgePlan.planPublished(
        pkg,
        body.message || '',
        { allowLlmMatch: options.allowLlmMatch },
      );
      if (!plan.matched) return null;

      const currentRoute =
        body.context?.currentRoute ?? body.context?.snapshot?.route ?? null;
      return buildKnowledgeAgentProjection(pkg, plan, currentRoute);
    } catch (err) {
      this.logger.warn(
        `加载平台知识先验失败：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }
}
