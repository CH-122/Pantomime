import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  AgentAct,
  ChatRequest,
  ChatResponse,
  GoalContinuationRequest,
  GoalContinuationResponse,
  KnowledgeAgentProjection,
  RuntimeDecision,
  Sensitivity,
} from '@pantomime/agent-protocol';
import {
  CONV_SUMMARY_TTL_SECONDS,
  convSummaryKey,
  KV_STORE,
  type KvStore,
} from '../kv/kv.types';
import {
  budgetExceededResponse,
  exploreStreakExceededResponse,
} from '../runtime/act-budget';
import { guardPrematureDone } from '../runtime/act-outcome';
import {
  parseRouteIntent,
  type RouteIntent,
  type RouteResult,
} from '../runtime/intent-router';
import { buildActSystemPrompt, buildActUserPayload } from './act-prompt';
import { sanitizeArgs } from './args-sanitize';
import {
  compactConversation,
  conversationOlderFingerprint,
  isActLoopRequest,
  parseCachedConversationSummary,
  serializeCachedConversationSummary,
  type CompactConversation,
} from './conversation-memory';
import {
  projectSnapshotCached,
  resolveRequestSnapshot,
} from './snapshot-cache';
import {
  buildEnrichResponse,
  evaluateEnrichNeed,
  maybeUpgradeGiveUpToEnrich,
} from './enrich-needed';
import { applyExploreFallback } from './explore-fallback';
import {
  applyMutationModeGuard,
  inferMutationMode,
} from './mutation-mode';
import { promoteEntryClickToNavigate } from './nav-step';
import {
  applyRepeatActGuard,
  goalLooksAlreadySatisfied,
} from './repeat-act-guard';
import {
  applyContinuationConfidenceGuard,
  buildGoalContinuationSystemPrompt,
  buildGoalContinuationUserPayload,
  classifyGoalContinuationByRules,
  parseGoalContinuationMode,
} from './goal-continuation';
import {
  buildIntentSystemPrompt,
  buildIntentUserPayload,
} from './intent-prompt';
import { OpenAiClient } from './openai.client';

interface LlmDecisionJson {
  intent?: string;
  type?: string;
  reply?: string;
  act?: Partial<AgentAct> & { action?: string };
  args?: Record<string, unknown>;
  question?: string;
  missingParams?: string[];
  choices?: Array<{ id?: string; label?: string }>;
  summary?: string;
  reason?: string;
  markdown?: string;
}

export interface LlmDecideResult {
  response: ChatResponse;
  intent: RouteIntent;
}

/** LLM 决策服务：意图分类 + 问答/单步操作 */
@Injectable()
export class LlmService {
  private readonly logger = new Logger(LlmService.name);

  constructor(
    private readonly openai: OpenAiClient,
    @Inject(KV_STORE) private readonly kv: KvStore,
  ) {}

  isEnabled(): boolean {
    return this.openai.isConfigured();
  }

  /** 压缩请求里的对话短记忆（近轮原文 + 更早摘要；摘要按 older 指纹失效） */
  async prepareConversation(
    request: ChatRequest,
  ): Promise<CompactConversation> {
    const summaryKey = convSummaryKey(request.platformId, request.sessionId);
    const expectedFp = conversationOlderFingerprint(
      request.context?.conversation,
    );

    let cachedSummary: string | null = null;
    if (expectedFp) {
      try {
        const raw = await this.kv.get(summaryKey);
        const parsed = parseCachedConversationSummary(raw);
        if (parsed && parsed.fingerprint === expectedFp) {
          cachedSummary = parsed.summary;
        }
      } catch (err) {
        this.logger.warn(
          `读取对话摘要缓存失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return compactConversation(request.context?.conversation, {
      cachedSummary,
      summarize: this.openai.isConfigured()
        ? (olderText) => this.summarizeOlderTurns(olderText)
        : undefined,
      onSummary: async (summary, fingerprint) => {
        try {
          await this.kv.set(
            summaryKey,
            serializeCachedConversationSummary(fingerprint, summary),
            CONV_SUMMARY_TTL_SECONDS,
          );
        } catch (err) {
          this.logger.warn(
            `写入对话摘要缓存失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
  }

  /**
   * ask/追问停住后：判 continue | new_goal。
   * 有追问 ≠ 下一句在答追问；模型不可用时走形态规则（偏 new_goal）。
   */
  async classifyGoalContinuation(
    request: GoalContinuationRequest,
  ): Promise<GoalContinuationResponse> {
    const rules = classifyGoalContinuationByRules(request);
    if (!this.isEnabled()) {
      return applyContinuationConfidenceGuard(rules);
    }

    try {
      const result = await this.openai.chat(
        [
          { role: 'system', content: buildGoalContinuationSystemPrompt() },
          {
            role: 'user',
            content: buildGoalContinuationUserPayload(request),
          },
        ],
        { temperature: 0, json: true, purpose: 'classify_goal_continuation' },
      );
      const parsed = parseJsonObject(result.content) as {
        mode?: string;
        confidence?: number;
        reason?: string;
      };
      const mode = parseGoalContinuationMode(parsed.mode) ?? rules.mode;
      const confidence = clamp01(Number(parsed.confidence ?? 0.7));
      const reason = String(parsed.reason || '模型语义分类').trim();
      this.logger.log(
        `任务承接 mode=${mode} confidence=${confidence} model=${result.model}`,
      );
      return applyContinuationConfidenceGuard({
        mode,
        confidence,
        reason,
        source: 'llm',
      });
    } catch (err) {
      this.logger.warn(
        `任务承接分类失败，用规则：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return applyContinuationConfidenceGuard(rules);
    }
  }

  /**
   * 语义意图分类（不依赖正则）。
   * 操作闭环中（turn>0）直接视为 operate，避免重复分类。
   */
  async classifyIntent(request: ChatRequest): Promise<RouteResult> {
    const turn = request.context?.loop?.turn ?? 0;
    const historyLen = request.context?.loop?.history?.length ?? 0;
    if (turn > 0 || historyLen > 0) {
      return {
        intent: 'operate',
        confidence: 1,
        reason: '操作闭环进行中',
        source: 'llm',
      };
    }

    const conversation = await this.prepareConversation(request);
    const result = await this.openai.chat(
      [
        { role: 'system', content: buildIntentSystemPrompt() },
        {
          role: 'user',
          content: buildIntentUserPayload(request, conversation),
        },
      ],
      { temperature: 0, json: true, purpose: 'classify_intent' },
    );

    const parsed = parseJsonObject(result.content) as {
      intent?: string;
      confidence?: number;
      reason?: string;
    };
    const intent = parseRouteIntent(parsed.intent) ?? 'unknown';
    const confidence = clamp01(Number(parsed.confidence ?? 0.7));
    const reason = String(parsed.reason || '模型语义分类').trim();

    this.logger.log(
      `意图分类 intent=${intent} confidence=${confidence} model=${result.model}`,
    );

    return {
      intent,
      confidence,
      reason,
      source: 'llm',
    };
  }

  /**
   * 在给定意图下，基于 snapshot 产出 RuntimeDecision。
   */
  async decideAct(
    request: ChatRequest,
    intent: RouteIntent,
    iaNavPrior?: KnowledgeAgentProjection | null,
  ): Promise<LlmDecideResult> {
    const resolved = await resolveRequestSnapshot(this.kv, request);
    if (resolved.snapshotCacheMiss) {
      return {
        intent,
        response: {
          decision: { type: 'answer', markdown: '' },
          reply: '',
          snapshotCacheMiss: true,
        },
      };
    }
    if (resolved.snapshot) {
      request.context = {
        ...(request.context ?? {}),
        snapshot: resolved.snapshot,
      };
    }

    const turn = request.context?.loop?.turn ?? 0;
    const overBudget = budgetExceededResponse(turn);
    if (overBudget) {
      return { intent, response: overBudget };
    }
    const alreadyDoneReply = goalLooksAlreadySatisfied(
      request.message,
      request.context?.snapshot,
    );
    if (alreadyDoneReply) {
      return {
        intent,
        response: {
          decision: {
            type: 'done',
            summary: '目标内容已在页面上生效',
            completion: 'verified',
          },
          reply: alreadyDoneReply,
        },
      };
    }

    const overExplore = exploreStreakExceededResponse(request.context?.loop);
    if (overExplore) {
      return { intent, response: overExplore };
    }

    if (!request.context?.snapshot?.tree?.length) {
      throw new Error('LLM 决策需要 snapshot');
    }

    // 扁平快照不够 → 先 enrich，再打模型
    const enrichNeed = evaluateEnrichNeed(request, intent);
    if (enrichNeed.needed) {
      this.logger.log(`快照升级：${enrichNeed.reason}`);
      return {
        intent,
        response: buildEnrichResponse(enrichNeed),
      };
    }

    // 闭环内以 goal+args+loop 为准，不重复塞对话
    const conversation = isActLoopRequest(request)
      ? { recent: [] }
      : await this.prepareConversation(request);
    const snapshotProj = await projectSnapshotCached(
      this.kv,
      request.context.snapshot,
      intent,
      { platformId: request.platformId, sessionId: request.sessionId },
    );
    const result = await this.openai.chat(
      [
        { role: 'system', content: buildActSystemPrompt(intent) },
        {
          role: 'user',
          content: buildActUserPayload(
            request,
            intent,
            conversation,
            snapshotProj,
            iaNavPrior ?? null,
          ),
        },
      ],
      { temperature: 0.2, json: true, purpose: `decide_act/${intent}` },
    );

    this.logger.log(
      `LLM 决策完成 model=${result.model} tokens=${result.usage?.total_tokens ?? '?'} intent=${intent}`,
    );

    const parsed = parseJsonObject(result.content);
    const finalIntent = parseRouteIntent(parsed.intent) ?? intent;
    let normalized: ChatResponse;
    try {
      normalized = normalizeDecision(parsed, request);
    } catch (err) {
      if (
        err instanceof InvalidActUidError ||
        err instanceof RecoverableActError
      ) {
        this.logger.warn(
          `决策不可执行（${err instanceof Error ? err.message : String(err)}），改为探索`,
        );
        normalized = {
          decision: {
            type: 'answer',
            markdown: '本步动作无效，继续探索',
          },
          reply: '这一步没法直接执行，我换个方式继续。',
        };
      } else {
        throw err;
      }
    }
    // 过早放弃且还可 enrich → 升级深扫；否则 hover/click 探索
    const enriched = maybeUpgradeGiveUpToEnrich(
      request,
      finalIntent,
      normalized,
    );
    if (enriched !== normalized) {
      this.logger.log('放弃改升级：改为 enrich 深扫');
      return { intent: finalIntent, response: enriched };
    }
    const guarded = applyMutationModeGuard(
      request,
      finalIntent,
      normalized,
    );
    if (guarded !== normalized) {
      this.logger.log(
        `变更形态守卫：mutationMode=${inferMutationMode(request.message)} 纠正冲突入口`,
      );
    }
    const repeatGuarded = applyRepeatActGuard(request, finalIntent, guarded);
    if (repeatGuarded !== guarded) {
      this.logger.log('连点守卫：同一 uid 已试过，改为换控件或追问');
    }
    const explored = applyExploreFallback(
      request,
      finalIntent,
      repeatGuarded,
      {
        arrived:
          iaNavPrior?.onTargetRoute === true ||
          iaNavPrior?.onTargetForm === true,
      },
    );
    if (explored !== repeatGuarded) {
      this.logger.log('探索兜底：将过早结论改为主动 hover/click 尝试');
    }
    const outcomeGuarded = guardPrematureDone(request, explored);
    if (outcomeGuarded !== explored) {
      this.logger.log('结果核验：无证据或偏航的 done 已降为 ask');
    }
    const navPromoted = promoteEntryClickToNavigate(
      outcomeGuarded,
      iaNavPrior ?? null,
    );
    if (navPromoted !== outcomeGuarded) {
      this.logger.log('步骤导航：未到目标页的入口 click 已提升为 navigate');
    }
    const response = scrubLeakyOperateReply(finalIntent, navPromoted);
    return {
      intent: finalIntent,
      response: ensureActConfirmFlags(response, request),
    };
  }

  private async summarizeOlderTurns(olderText: string): Promise<string> {
    const result = await this.openai.chat(
      [
        {
          role: 'system',
          content:
            '把更早的网页助手对话压成不超过 8 行的中文摘要，保留目标、关键参数、未决问题与结论。不要 JSON，不要客套。',
        },
        { role: 'user', content: olderText },
      ],
      { temperature: 0, json: false, purpose: 'summarize_conversation' },
    );
    return result.content.trim();
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
}

/** 操作意图下若 reply 泄漏内部协议字段，换成短人话 */
function scrubLeakyOperateReply(
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  if (intent !== 'operate' && intent !== 'navigate') return response;
  const reply = response.reply || '';
  const leaksInternals =
    /snapshot\.tree|"uid"\s*:/i.test(reply) ||
    /图谱|先验|知识库|iaNavPrior|pageNav|扁平|快照|深扫|a11y|enrich|regions|治理台|嵌入端|规则引擎|模型配置|模型服务/i.test(
      reply,
    );
  if (!leaksInternals) {
    return response;
  }

  let fallback = '继续处理你的目标。';
  if (response.decision.type === 'act') {
    fallback =
      response.decision.act.description?.trim() ||
      `正在执行：${response.decision.act.action}`;
  } else if (response.decision.type === 'done') {
    fallback = response.decision.summary?.trim() || '相关步骤已完成。';
  } else if (response.decision.type === 'enrich') {
    fallback =
      response.decision.reason?.trim() ||
      '当前页面信息还不完整，我先补充查看页面结构，再继续。';
  }
  return { ...response, reply: fallback };
}

function parseJsonObject(content: string): LlmDecisionJson {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed) as LlmDecisionJson;
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('模型未返回 JSON 对象');
    return JSON.parse(match[0]) as LlmDecisionJson;
  }
}

function normalizeDecision(
  raw: LlmDecisionJson,
  request: ChatRequest,
): ChatResponse {
  const type = String(raw.type || '').toLowerCase();
  const reply = String(raw.reply || '').trim();
  const mergedArgs = sanitizeArgs({
    ...(request.context?.args ?? {}),
    ...(raw.args && typeof raw.args === 'object' ? raw.args : {}),
  });

  if (type === 'ask') {
    const choices = Array.isArray(raw.choices)
      ? raw.choices
          .map((c) => ({
            id: String(c?.id || '').trim(),
            label: String(c?.label || '').trim(),
          }))
          .filter((c) => c.id && c.label)
      : undefined;
    const decision: RuntimeDecision = {
      type: 'ask',
      question: String(raw.question || reply || '请补充必要信息'),
      missingParams: Array.isArray(raw.missingParams)
        ? raw.missingParams.map(String)
        : undefined,
      ...(choices && choices.length > 0 ? { choices } : {}),
    };
    return {
      decision,
      reply: reply || decision.question,
    };
  }

  if (type === 'answer') {
    return {
      decision: {
        type: 'answer',
        markdown: String(raw.markdown || reply || '好的'),
      },
      reply: reply || String(raw.markdown || '好的'),
    };
  }

  if (type === 'refuse') {
    return {
      decision: {
        type: 'refuse',
        reason: String(raw.reason || reply || '无法执行'),
      },
      reply: reply || String(raw.reason || '我无法执行该操作'),
    };
  }

  if (type === 'done') {
    const completionRaw = String(
      (raw as { completion?: unknown }).completion || '',
    ).toLowerCase();
    const completion =
      completionRaw === 'verified' ||
      completionRaw === 'assumed' ||
      completionRaw === 'unknown'
        ? completionRaw
        : undefined;
    return {
      decision: {
        type: 'done',
        summary: String(raw.summary || reply || '已完成'),
        args: mergedArgs,
        completion,
      },
      reply: reply || String(raw.summary || '已完成'),
    };
  }

  if (type === 'act') {
    const act = normalizeAct(raw.act, request);
    act.sensitivity = elevateActSensitivity(act, request);
    const confirmRequired = act.sensitivity === 'confirm';
    if (act.sensitivity === 'forbid') {
      return {
        decision: { type: 'refuse', reason: '该步骤禁止自动执行' },
        reply: reply || '这一步不允许自动执行。',
      };
    }
    return {
      decision: {
        type: 'act',
        act,
        args: mergedArgs,
        confirmRequired,
        confirmMessage: confirmRequired
          ? buildConfirmMessage(act, request)
          : undefined,
      },
      reply: reply || act.description || `下一步：${act.action}`,
    };
  }

  throw new RecoverableActError(`无法识别的决策类型：${raw.type || '(空)'}`);
}

function normalizeAct(
  raw: LlmDecisionJson['act'],
  request: ChatRequest,
): AgentAct {
  if (!raw || typeof raw !== 'object') {
    throw new RecoverableActError('act 决策缺少 act 字段');
  }

  const action = String(raw.action || '') as AgentAct['action'];
  const allowed = new Set([
    'click',
    'fill',
    'navigate',
    'hostInvoke',
    'waitFor',
    'hover',
  ]);
  if (!allowed.has(action)) {
    throw new RecoverableActError(`非法 action：${raw.action}`);
  }

  const sensitivity = normalizeSensitivity(raw.sensitivity);
  const act: AgentAct = {
    action,
    description: raw.description ? String(raw.description) : undefined,
    sensitivity,
  };

  if (raw.uid) act.uid = normalizeUid(raw.uid);
  if (raw.text !== undefined) act.text = String(raw.text);
  if (raw.route) act.route = String(raw.route);
  if (raw.hostAction) act.hostAction = String(raw.hostAction);
  if (raw.args && typeof raw.args === 'object') {
    act.args = sanitizeArgs(raw.args);
    if (typeof act.args.parentUid === 'string') {
      act.args.parentUid = normalizeUid(act.args.parentUid);
    }
  }

  // waitFor：uid 可选；无 uid 表示短暂等待页面稳定（勿因此整单失败）
  if (
    (action === 'click' || action === 'fill' || action === 'hover') &&
    !act.uid
  ) {
    throw new RecoverableActError(`${action} 缺少 uid`);
  }
  if (action === 'fill' && (act.text === undefined || act.text === '')) {
    throw new RecoverableActError('fill 缺少 text');
  }
  // navigate：SPA 入口可只带 uid；纯路由跳转需 route
  if (action === 'navigate' && !act.route && !act.uid) {
    throw new RecoverableActError('navigate 需要 uid 或 route');
  }
  if (action === 'hostInvoke' && !act.hostAction) {
    throw new RecoverableActError('hostInvoke 缺少 hostAction');
  }

  if (act.uid) {
    const snap = request.context?.snapshot;
    const tree = snap?.tree ?? [];
    const regionUids = (snap?.regions ?? []).flatMap((r) => [
      r.uid,
      ...r.actions.map((a) => a.uid),
    ]);
    const resolved = resolveUidInSnapshot(act.uid, tree, regionUids);
    if (!resolved) {
      throw new InvalidActUidError(act.uid);
    }
    act.uid = resolved;
    const node = tree.find((n) => n.uid === act.uid);
    if (node?.states?.includes('disabled')) {
      throw new InvalidActUidError(act.uid, 'disabled');
    }
    // 深扫动作：自动带上 parentUid，便于客户端先揭开父卡片
    const parentFromTree = node?.parentUid;
    const parentFromRegion = (snap?.regions ?? [])
      .flatMap((r) => r.actions)
      .find((a) => a.uid === act.uid)?.parentUid;
    const parentUid = parentFromTree || parentFromRegion;
    if (parentUid && (action === 'click' || action === 'hover' || action === 'navigate')) {
      act.args = { ...(act.args ?? {}), parentUid };
    }
  }

  return act;
}

function normalizeSensitivity(value: unknown): Sensitivity {
  if (value === 'confirm' || value === 'forbid' || value === 'none') return value;
  return 'none';
}

/** 树文本用 #uid 标注；模型常把 # 一并填进 JSON，校验前剥掉 */
function normalizeUid(value: unknown): string {
  return String(value ?? '')
    .trim()
    .replace(/^#+/, '');
}

/** 模型输出的单步不可直接执行，应探索续跑 */
class RecoverableActError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoverableActError';
  }
}

class InvalidActUidError extends Error {
  readonly uid: string;

  constructor(uid: string, reason: 'missing' | 'disabled' = 'missing') {
    super(
      reason === 'disabled'
        ? `目标节点 disabled：${uid}`
        : `uid 不在当前 snapshot：${uid}`,
    );
    this.name = 'InvalidActUidError';
    this.uid = uid;
  }
}

function resolveUidInSnapshot(
  uid: string,
  tree: { uid: string }[],
  regionUids: string[],
): string | null {
  if (tree.some((n) => n.uid === uid) || regionUids.includes(uid)) {
    return uid;
  }
  const lower = uid.toLowerCase();
  const hit = tree.find((n) => n.uid.toLowerCase() === lower);
  if (hit) return hit.uid;
  const regionHit = regionUids.find((u) => u.toLowerCase() === lower);
  return regionHit ?? null;
}

/**
 * 敏感度权威判定（可抬升也可压回）：
 * - navigate / hostInvoke、删除/支付/发送提交、真外链换页 → confirm
 * - 页内探索（进菜单、开编辑、点 Tab、「打开/进入」卡片）→ none，避免步步弹窗
 * - 模型误标的 exploration confirm 会被压回 none
 */
function elevateActSensitivity(
  act: AgentAct,
  request: ChatRequest,
): Sensitivity {
  if (act.sensitivity === 'forbid') return 'forbid';
  if (act.action === 'navigate' || act.action === 'hostInvoke') {
    return 'confirm';
  }

  // 填写 / 悬停 / 等待：不弹确认
  if (
    act.action === 'fill' ||
    act.action === 'hover' ||
    act.action === 'waitFor'
  ) {
    return 'none';
  }

  const name = resolveControlName(request, act.uid);
  const blob = [
    act.description || '',
    name,
    act.hostAction || '',
    act.route || '',
  ].join(' ');

  if (
    /发送|提交|删除|移除|支付|付款|退款|充值|下单|开通|同意|签约|授权|确认下单|确认提交|确认发送|submit|send|delete|remove|pay|purchase|checkout/i.test(
      blob,
    )
  ) {
    return 'confirm';
  }

  // 仅真换页/外链；不含页内打开编辑区、进模块等探索点击
  if (
    act.action === 'click' &&
    /跳转到|打开页面|打开链接|新(窗口|标签|页面)|外链|navigate|open\s+url/i.test(
      blob,
    )
  ) {
    return 'confirm';
  }

  return 'none';
}

function resolveControlName(
  request: ChatRequest,
  uid?: string,
): string {
  if (!uid) return '';
  const tree = request.context?.snapshot?.tree ?? [];
  const node = tree.find((n) => n.uid === uid);
  if (node?.name) return node.name;
  for (const region of request.context?.snapshot?.regions ?? []) {
    for (const a of region.actions ?? []) {
      if (a.uid === uid) return a.name;
    }
  }
  return '';
}

function buildConfirmMessage(act: AgentAct, request: ChatRequest): string {
  const name = resolveControlName(request, act.uid);
  const detail =
    act.description?.trim() ||
    name ||
    act.route ||
    act.hostAction ||
    act.action;
  return `即将执行敏感操作：${detail}。请确认是否继续。`;
}

/** 探索兜底等路径也可能产出 act：统一补 confirm 标记 */
function ensureActConfirmFlags(
  response: ChatResponse,
  request: ChatRequest,
): ChatResponse {
  if (response.decision.type !== 'act') return response;
  const act = response.decision.act;
  const sensitivity = elevateActSensitivity(act, request);
  if (sensitivity === 'forbid') {
    return {
      decision: { type: 'refuse', reason: '该步骤禁止自动执行' },
      reply: response.reply || '这一步不允许自动执行。',
    };
  }
  if (sensitivity !== 'confirm') return response;
  act.sensitivity = 'confirm';
  return {
    ...response,
    decision: {
      ...response.decision,
      act,
      confirmRequired: true,
      confirmMessage:
        response.decision.confirmMessage ||
        buildConfirmMessage(act, request),
    },
  };
}
