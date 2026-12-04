import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ChatRequest,
  ChatResponse,
  KnowledgeAgentProjection,
} from '@pantomime/agent-protocol';
import { generateText } from 'ai';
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
import { inferMutationMode } from '../llm/mutation-mode';
import {
  projectSnapshotCached,
  resolveRequestSnapshot,
} from '../llm/snapshot-cache';
import { KV_STORE, type KvStore } from '../kv/kv.types';
import type { RouteResult } from './intent-router';
import {
  clearFrozenIaNavPrior,
  readFrozenIaNavPrior,
  sameFrozenGoal,
  writeFrozenIaNavPrior,
} from './ia-nav-prior-cache';
import {
  applyArrivalOverride,
  guardPostArrivalNavigation,
  syntheticArrivalPrior,
} from './arrival-state';
import {
  buildAssistModeAskResponse,
  resolveAssistMode,
  shouldAskAssistMode,
} from './assist-mode-gate';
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
 * 决策依赖 LLM；无能力剧本 / 规则回退。
 */
@Injectable()
export class ChatOrchestrator {
  private readonly logger = new Logger(ChatOrchestrator.name);

  constructor(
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
  ): Promise<ChatOrchestrateResult> {
    const hydrated = await this.hydrateSnapshot(request);
    if (hydrated.snapshotCacheMiss) {
      return {
        response: {
          decision: { type: 'answer', markdown: '' },
          reply: '',
          snapshotCacheMiss: true,
        },
        routed: {
          intent: 'unknown',
          confidence: 1,
          reason: 'snapshot cache miss',
          source: 'rules',
        },
        engine: 'snapshot-cache-miss',
      };
    }
    const body = hydrated.request;
    await this.traces.recordSnapshotFromRequest(body);
    const tracedHooks = this.wrapHooks(hooks);

    await this.traces.recordBasis('请求上下文', {
      platformId: body.platformId,
      sessionId: body.sessionId,
      message: body.message,
      mutationMode: inferMutationMode(body.message || ''),
      currentRoute:
        body.context?.currentRoute ?? body.context?.snapshot?.route ?? null,
      loop: body.context?.loop ?? null,
      args: body.context?.args ?? null,
      hasSnapshot: Boolean(body.context?.snapshot?.tree?.length),
    });

    if (!this.llm.isEnabled() || !this.aiSdk.isConfigured()) {
      const response: ChatResponse = {
        decision: {
          type: 'refuse',
          reason: '未配置可用的模型服务',
        },
        reply: '暂时无法处理，模型服务未就绪。',
      };
      await this.traces.recordDecision(response, 'llm-required');
      await this.traces.finishTurn({
        engine: 'llm-required',
        intent: 'unknown',
        response,
      });
      return {
        response,
        routed: {
          intent: 'unknown',
          confidence: 1,
          reason: 'llm required',
          source: 'rules',
        },
        engine: 'llm-required',
      };
    }

    let result: ChatOrchestrateResult;
    try {
      result = await this.runLlmPath(body, tracedHooks);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`LLM 决策失败：${message}`);
      await this.traces.recordEvent('error', 'LLM 失败', { message });
      const response: ChatResponse = {
        decision: {
          type: 'refuse',
          reason: '模型决策失败',
        },
        reply: '刚才没能完成决策，请稍后再试或换个说法。',
      };
      result = {
        response,
        routed: {
          intent: 'unknown',
          confidence: 0,
          reason: message,
          source: 'llm',
        },
        engine: 'llm-error',
      };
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

  private async hydrateSnapshot(
    request: ChatRequest,
  ): Promise<{ request: ChatRequest; snapshotCacheMiss?: boolean }> {
    const resolved = await resolveRequestSnapshot(this.kv, request);
    if (resolved.snapshotCacheMiss) {
      return { request, snapshotCacheMiss: true };
    }
    if (!resolved.snapshot) return { request };
    request.context = {
      ...(request.context ?? {}),
      snapshot: resolved.snapshot,
    };
    return { request };
  }

  private async runLlmPath(
    body: ChatRequest,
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

    // 用户已选「规划路径」：只讲解，不进操作链
    const assistMode = resolveAssistMode(body);
    if (assistMode === 'plan') {
      hooks.onPhase?.('generate', '正在整理操作路径…');
      const iaNavPrior = await this.loadIaNavPrior(body, {
        allowLlmMatch: true,
      });
      await this.recordIaBasis(iaNavPrior, 'answer');
      const response = await this.answerQuestion(
        body,
        'chat',
        hooks.streamAnswer,
        iaNavPrior,
      );
      hooks.onPhase?.('done', '完成');
      return {
        response,
        routed: {
          ...routed,
          intent: 'chat',
          reason: '用户选择规划路径',
        },
        engine: 'llm/answer/assist_plan',
      };
    }

    // 模糊 how-to：先问规划 vs 协助，避免直接开导航
    if (shouldAskAssistMode(body)) {
      hooks.onPhase?.('ask', '请选择协助方式…');
      hooks.onPhase?.('done', '完成');
      return {
        response: buildAssistModeAskResponse(),
        routed: {
          ...routed,
          reason: '模糊 how-to，等待选择规划或协助',
        },
        engine: 'rules/assist_mode_gate',
      };
    }

    const turn = body.context?.loop?.turn ?? 0;
    hooks.onPhase?.(
      'decide',
      turn === 0 ? '正在规划下一步…' : `正在规划第 ${turn + 1} 步…`,
    );
    // 首轮匹配并冻结；后续只复用 + 按路由刷新，禁止中途再 pickFeature
    let iaNavPrior = await this.loadIaNavPrior(body, {
      allowLlmMatch: turn === 0,
      freezeForOperateLoop: true,
      loopTurn: turn,
    });
    iaNavPrior = applyArrivalOverride(
      iaNavPrior,
      body.context?.snapshot,
      body.message || '',
    );
    if (!iaNavPrior) {
      iaNavPrior = syntheticArrivalPrior(
        body.platformId,
        body.context?.snapshot,
        body.message || '',
      );
    }
    // 仅首轮提示能力定位；后续勿重复同一 matchedTitle（易误以为卡在定位）
    if (turn === 0 && iaNavPrior && iaNavPrior.matchedTitle) {
      hooks.onPhase?.(
        'knowledge',
        `正在定位「${iaNavPrior.matchedTitle}」…`,
      );
    } else if (turn === 0 && iaNavPrior?.onTargetForm) {
      hooks.onPhase?.('knowledge', '已检测到创建表单，准备填写…');
    } else if (turn === 0 && iaNavPrior) {
      hooks.onPhase?.('knowledge', '正在对照页面结构…');
    }
    await this.recordIaBasis(iaNavPrior, 'operate');
    const { response: rawResponse, intent } = await this.llm.decideAct(
      body,
      routed.intent,
      iaNavPrior,
    );
    const response = guardPostArrivalNavigation(
      iaNavPrior,
      rawResponse,
      body.message || '',
      body.context?.snapshot,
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
        ? `页面导航：${iaNavPrior.matchedTitle ?? iaNavPrior.matchedFeatureId}`
        : '无页面导航匹配',
      {
        path,
        iaNavPrior,
        dualChannel:
          'iaNavPrior=路径导航+页内功能清单；snapshot=执行真相；冲突以 DOM 为准',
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

  /**
   * 加载已发布 IA → 试规划同款匹配 → Runtime 投影。
   * 操作闭环：首轮匹配后冻结；后续步复用同一 plan，仅按当前路由刷新
   * onTargetRoute / entryHints 等，禁止中途重新 pickFeature。
   * 无发布包 / 匹配失败时返回 null，不阻断决策。
   */
  private async loadIaNavPrior(
    body: ChatRequest,
    options: {
      allowLlmMatch: boolean;
      freezeForOperateLoop?: boolean;
      loopTurn?: number;
    },
  ): Promise<KnowledgeAgentProjection | null> {
    try {
      const pkg = await this.knowledge.getPublished(body.platformId);
      if (!pkg?.graph?.nodes?.length) return null;

      const currentRoute =
        body.context?.currentRoute ?? body.context?.snapshot?.route ?? null;
      const goal = body.message || '';
      const cacheParams = {
        platformId: body.platformId,
        sessionId: body.sessionId,
        taskId: body.taskId,
      };
      const turn = options.loopTurn ?? 0;
      const freeze = options.freezeForOperateLoop === true;

      // 闭环中途：只复用冻结规划，按路由重建投影；禁止再 pickFeature
      if (freeze && turn > 0) {
        const frozen = await readFrozenIaNavPrior(this.kv, cacheParams);
        if (
          frozen &&
          sameFrozenGoal(frozen.goal, goal) &&
          frozen.knowledgeVersion === pkg.version
        ) {
          await this.traces.recordBasis('页面导航：复用首轮规划', {
            frozen: true,
            matchedFeatureId: frozen.plan.matched?.featureId,
            matchedTitle: frozen.plan.matched?.title,
            knowledgeVersion: frozen.knowledgeVersion,
            currentRoute,
          });
          return buildKnowledgeAgentProjection(
            pkg,
            frozen.plan,
            currentRoute,
          );
        }
        // 缓存缺失 / goal·版本变化：中途不再查图谱，交给 snapshot
        this.logger.warn(
          '操作闭环中途无可用冻结规划，跳过图谱重匹配，仅用页面快照',
        );
        await this.traces.recordBasis('页面导航：中途无冻结规划，跳过重匹配', {
          frozen: false,
          currentRoute,
          knowledgeVersion: pkg.version,
        });
        return null;
      }

      const plan = await this.knowledgePlan.planPublished(pkg, goal, {
        allowLlmMatch: options.allowLlmMatch,
      });
      if (!plan.matched) {
        if (freeze && turn === 0) {
          await clearFrozenIaNavPrior(this.kv, cacheParams);
        }
        await this.traces.recordBasis('页面导航未匹配', {
          warnings: plan.warnings,
          planIntent: plan.intent,
          knowledgeVersion: pkg.version,
        });
        return null;
      }

      if (freeze) {
        await writeFrozenIaNavPrior(this.kv, {
          ...cacheParams,
          goal,
          knowledgeVersion: pkg.version,
          plan,
        });
      }

      return buildKnowledgeAgentProjection(pkg, plan, currentRoute);
    } catch (err) {
      this.logger.warn(
        `加载页面导航信息失败：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    }
  }
}
