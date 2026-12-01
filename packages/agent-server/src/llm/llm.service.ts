import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  AgentAct,
  ChatRequest,
  ChatResponse,
  PublishedManifest,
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
import {
  parseRouteIntent,
  type RouteIntent,
  type RouteResult,
} from '../runtime/intent-router';
import { buildActSystemPrompt, buildActUserPayload } from './act-prompt';
import {
  compactConversation,
  type CompactConversation,
} from './conversation-memory';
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

  /** 压缩请求里的对话短记忆（近轮原文 + 更早摘要；摘要可走 KV 缓存） */
  async prepareConversation(
    request: ChatRequest,
  ): Promise<CompactConversation> {
    const summaryKey = convSummaryKey(request.platformId, request.sessionId);
    let cachedSummary: string | null = null;
    try {
      cachedSummary = await this.kv.get(summaryKey);
    } catch (err) {
      this.logger.warn(
        `读取对话摘要缓存失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return compactConversation(request.context?.conversation, {
      cachedSummary,
      summarize: this.openai.isConfigured()
        ? (olderText) => this.summarizeOlderTurns(olderText)
        : undefined,
      onSummary: async (summary) => {
        try {
          await this.kv.set(summaryKey, summary, CONV_SUMMARY_TTL_SECONDS);
        } catch (err) {
          this.logger.warn(
            `写入对话摘要缓存失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    });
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
      { temperature: 0, json: true },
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
    published: PublishedManifest | null,
    intent: RouteIntent,
  ): Promise<LlmDecideResult> {
    const turn = request.context?.loop?.turn ?? 0;
    const overBudget = budgetExceededResponse(turn);
    if (overBudget) {
      return { intent, response: overBudget };
    }
    const overExplore = exploreStreakExceededResponse(request.context?.loop);
    if (overExplore) {
      return { intent, response: overExplore };
    }

    if (!request.context?.snapshot) {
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

    const conversation = await this.prepareConversation(request);
    const result = await this.openai.chat(
      [
        { role: 'system', content: buildActSystemPrompt(intent) },
        {
          role: 'user',
          content: buildActUserPayload(
            request,
            published,
            intent,
            conversation,
          ),
        },
      ],
      { temperature: 0.2, json: true },
    );

    this.logger.log(
      `LLM 决策完成 model=${result.model} tokens=${result.usage?.total_tokens ?? '?'} intent=${intent}`,
    );

    const parsed = parseJsonObject(result.content);
    const finalIntent = parseRouteIntent(parsed.intent) ?? intent;
    const normalized = normalizeDecision(parsed, request);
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
    const response = applyExploreFallback(request, finalIntent, guarded);
    if (response !== guarded) {
      this.logger.log('探索兜底：将过早结论改为主动 hover/click 尝试');
    }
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
      { temperature: 0, json: false },
    );
    return result.content.trim();
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1, Math.max(0, n));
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
  const mergedArgs: Record<string, unknown> = {
    ...(request.context?.args ?? {}),
    ...(raw.args && typeof raw.args === 'object' ? raw.args : {}),
  };

  if (type === 'ask') {
    const decision: RuntimeDecision = {
      type: 'ask',
      question: String(raw.question || reply || '请补充必要信息'),
      missingParams: Array.isArray(raw.missingParams)
        ? raw.missingParams.map(String)
        : undefined,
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
    return {
      decision: {
        type: 'done',
        summary: String(raw.summary || reply || '已完成'),
        args: mergedArgs,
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

  throw new Error(`无法识别的决策类型：${raw.type}`);
}

function normalizeAct(
  raw: LlmDecisionJson['act'],
  request: ChatRequest,
): AgentAct {
  if (!raw || typeof raw !== 'object') {
    throw new Error('act 决策缺少 act 字段');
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
    throw new Error(`非法 action：${raw.action}`);
  }

  const sensitivity = normalizeSensitivity(raw.sensitivity);
  const act: AgentAct = {
    action,
    description: raw.description ? String(raw.description) : undefined,
    sensitivity,
  };

  if (raw.uid) act.uid = String(raw.uid);
  if (raw.text !== undefined) act.text = String(raw.text);
  if (raw.route) act.route = String(raw.route);
  if (raw.hostAction) act.hostAction = String(raw.hostAction);
  if (raw.args && typeof raw.args === 'object') {
    act.args = raw.args as Record<string, unknown>;
  }

  if (
    (action === 'click' ||
      action === 'fill' ||
      action === 'waitFor' ||
      action === 'hover') &&
    !act.uid
  ) {
    throw new Error(`${action} 缺少 uid`);
  }
  if (action === 'fill' && (act.text === undefined || act.text === '')) {
    throw new Error('fill 缺少 text');
  }
  if (action === 'navigate' && !act.route) {
    throw new Error('navigate 缺少 route');
  }
  if (action === 'hostInvoke' && !act.hostAction) {
    throw new Error('hostInvoke 缺少 hostAction');
  }

  if (act.uid) {
    const snap = request.context?.snapshot;
    const tree = snap?.tree ?? [];
    const regionUids = (snap?.regions ?? []).flatMap((r) => [
      r.uid,
      ...r.actions.map((a) => a.uid),
    ]);
    const inTree = tree.some((n) => n.uid === act.uid);
    const inRegions = regionUids.includes(act.uid);
    if (!inTree && !inRegions) {
      throw new Error(`uid 不在当前 snapshot：${act.uid}`);
    }
    const node = tree.find((n) => n.uid === act.uid);
    if (node?.states?.includes('disabled')) {
      throw new Error(`目标节点 disabled：${act.uid}`);
    }
    // 深扫动作：自动带上 parentUid，便于客户端先揭开父卡片
    const parentFromTree = node?.parentUid;
    const parentFromRegion = (snap?.regions ?? [])
      .flatMap((r) => r.actions)
      .find((a) => a.uid === act.uid)?.parentUid;
    const parentUid = parentFromTree || parentFromRegion;
    if (parentUid && (action === 'click' || action === 'hover')) {
      act.args = { ...(act.args ?? {}), parentUid };
    }
  }

  return act;
}

function normalizeSensitivity(value: unknown): Sensitivity {
  if (value === 'confirm' || value === 'forbid' || value === 'none') return value;
  return 'none';
}

/** 服务端兜底抬升：跳转/发送/删除/支付等，不依赖模型自觉标 confirm */
function elevateActSensitivity(
  act: AgentAct,
  request: ChatRequest,
): Sensitivity {
  if (act.sensitivity === 'forbid') return 'forbid';
  if (act.action === 'navigate' || act.action === 'hostInvoke') {
    return 'confirm';
  }

  const name = resolveControlName(request, act.uid);
  const blob = [
    act.description || '',
    name,
    act.hostAction || '',
    act.route || '',
  ].join(' ');

  if (
    /发送|提交|删除|移除|支付|付款|退款|充值|下单|开通|同意|确认下单|submit|send|delete|remove|pay|purchase|checkout/i.test(
      blob,
    )
  ) {
    return 'confirm';
  }
  if (
    act.action === 'click' &&
    /跳转|打开|进入|前往|新(窗口|标签|页面)/i.test(blob)
  ) {
    return 'confirm';
  }
  return act.sensitivity ?? 'none';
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
