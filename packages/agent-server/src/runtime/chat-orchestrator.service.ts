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
import {
  applyMutationModeGuard,
  inferMutationMode,
} from '../llm/mutation-mode';
import {
  projectSnapshotCached,
  resolveRequestSnapshot,
} from '../llm/snapshot-cache';
import { KV_STORE, type KvStore } from '../kv/kv.types';
import { routeIntentByRules, type RouteResult } from './intent-router';
import { orchestrate as orchestrateRules } from './orchestrate';
import { intentLabel, resolveChatIntent } from './resolve-intent';
import { RuntimeTraceService } from './runtime-trace.service';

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
    private readonly traces: RuntimeTraceService,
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
    await this.traces.recordSnapshotFromRequest(body);
    const tracedHooks = this.wrapHooks(hooks);

    tracedHooks.onPhase?.('manifest', '正在加载能力配置…');
    const manifest =
      published !== undefined
        ? published
        : await this.manifests.getPublished(body.platformId);

    await this.traces.recordBasis('请求与能力配置', {
      platformId: body.platformId,
      sessionId: body.sessionId,
      message: body.message,
      mutationMode: inferMutationMode(body.message || ''),
      currentRoute:
        body.context?.currentRoute ?? body.context?.snapshot?.route ?? null,
      loop: body.context?.loop ?? null,
      args: body.context?.args ?? null,
      hasSnapshot: Boolean(body.context?.snapshot?.tree?.length),
      manifest: manifest
        ? {
            version: manifest.version,
            featureCount: manifest.features?.length ?? 0,
            enabledFeatures: (manifest.features ?? [])
              .filter((f) => f.enabled)
              .map((f) => ({
                featureId: f.featureId,
                title: f.title,
                description: f.description,
              })),
          }
        : null,
    });

    const hasSnapshot = Boolean(body.context?.snapshot?.tree?.length);
    const canLlm =
      hasSnapshot && this.llm.isEnabled() && this.aiSdk.isConfigured();

    let result: ChatOrchestrateResult;
    if (canLlm) {
      try {
        result = await this.runLlmPath(body, manifest, tracedHooks);
      } catch (err) {
        this.logger.warn(
          `LLM 决策失败，回退规则引擎：${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        await this.traces.recordEvent('error', 'LLM 失败回退规则', {
          message: err instanceof Error ? err.message : String(err),
        });
        tracedHooks.onPhase?.('rules', '模型暂不可用，改用本地规则…');
        result = this.runRulesPath(
          body,
          manifest,
          tracedHooks,
          'rules-fallback',
        );
      }
    } else {
      tracedHooks.onPhase?.('rules', '正在用本地规则处理…');
      result = this.runRulesPath(body, manifest, tracedHooks, 'rules');
    }

    await this.traces.recordDecision(result.response, result.engine);
    await this.traces.finishTurn({
      engine: result.engine,
      intent: result.routed.intent,
      response: result.response,
    });
    return result;
  }

  private wrapHooks(hooks: ChatOrchestrateHooks): ChatOrchestrateHooks {
    return {
      ...hooks,
      onPhase: (phase, message) => {
        void this.traces.recordPhase(phase, message);
        hooks.onPhase?.(phase, message);
      },
      onIntent: (routed) => {
        void this.traces.recordIntent(routed);
        hooks.onIntent?.(routed);
      },
    };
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
      await this.recordIaBasis(iaNavPrior, 'answer');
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
    await this.recordIaBasis(iaNavPrior, 'operate');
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

  private async recordIaBasis(
    iaNavPrior: KnowledgeAgentProjection | null,
    path: 'answer' | 'operate',
  ): Promise<void> {
    await this.traces.recordBasis(
      iaNavPrior
        ? `IA 先验：${iaNavPrior.matchedTitle ?? iaNavPrior.matchedFeatureId}`
        : '无 IA 先验（未发布或未匹配）',
      {
        path,
        iaNavPrior,
        dualChannel:
          'iaNavPrior=粗导航与依据；snapshot=执行真相；冲突以 DOM 为准',
      },
    );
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
    const started = Date.now();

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
    if (!streamAnswer) {
      await this.traces.recordLlmCall({
        purpose: `answer/${intent}`,
        model: this.aiSdk.getModelId(),
        system,
        prompt,
        response: text,
        temperature,
        durationMs: Date.now() - started,
      });
    }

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
    void this.traces.recordBasis('规则引擎决策依据', {
      engine,
      intent: rulesRoute,
      mutationMode: inferMutationMode(body.message || ''),
      hasManifest: Boolean(published),
      enabledFeatureIds:
        published?.features.filter((f) => f.enabled).map((f) => f.featureId) ??
        [],
    });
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
      if (!plan.matched) {
        await this.traces.recordBasis('IA 规划未匹配', {
          warnings: plan.warnings,
          planIntent: plan.intent,
          knowledgeVersion: pkg.version,
        });
        return null;
      }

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
