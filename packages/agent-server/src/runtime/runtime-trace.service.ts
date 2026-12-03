import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { ChatRequest, ChatResponse } from '@pantomime/agent-protocol';
import { Repository } from 'typeorm';
import { RuntimeChatEventEntity } from './entities/runtime-chat-event.entity';
import { RuntimeChatTurnEntity } from './entities/runtime-chat-turn.entity';
import {
  getRuntimeTraceStore,
  runtimeTraceAls,
  type RuntimeTraceStore,
} from './runtime-trace.context';

/** 单字段约 200KB；超出截断并打 truncated */
export const TRACE_PAYLOAD_MAX_CHARS = 200_000;

export type RuntimeTraceChannel = 'sync' | 'stream';

export type RuntimeTraceEventKind =
  | 'phase'
  | 'intent'
  | 'basis'
  | 'snapshot'
  | 'llm_call'
  | 'decision'
  | 'error'
  | 'status';

export interface RuntimeTraceTurnListItem {
  id: string;
  platformId: string;
  sessionId: string;
  taskId: string | null;
  channel: string;
  message: string;
  engine: string | null;
  intent: string | null;
  decisionType: string | null;
  replyPreview: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** 任务聚合后的步数（单 turn 为 1） */
  stepCount?: number;
  eventCount?: number;
}

export interface RuntimeTraceEventItem {
  id: string;
  seq: number;
  kind: string;
  summary: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface RuntimeTraceTurnDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  events: RuntimeTraceEventItem[];
}

/** 任务详情：摘要 + 逐步 Chat */
export interface RuntimeTraceTaskDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  steps: RuntimeTraceTurnDetail[];
}

@Injectable()
export class RuntimeTraceService {
  private readonly logger = new Logger(RuntimeTraceService.name);

  constructor(
    private readonly config: ConfigService,
    @InjectRepository(RuntimeChatTurnEntity)
    private readonly turns: Repository<RuntimeChatTurnEntity>,
    @InjectRepository(RuntimeChatEventEntity)
    private readonly events: Repository<RuntimeChatEventEntity>,
  ) {}

  isEnabled(): boolean {
    const raw = this.config.get<string>('RUNTIME_TRACE_ENABLED');
    if (raw === undefined || raw === '') return true;
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
  }

  /** 详细载荷（tree / 模型原文等）；默认 false，仅记摘要 */
  isVerbose(): boolean {
    const raw = this.config.get<string>('RUNTIME_TRACE_VERBOSE');
    if (raw === undefined || raw === '') return false;
    return ['1', 'true', 'on', 'yes'].includes(raw.trim().toLowerCase());
  }

  /**
   * 开启一轮轨迹：ALS 绑定 turnId，供 OpenAiClient / Orchestrator 写入事件。
   */
  async runWithTurn<T>(
    params: {
      request: ChatRequest;
      channel: RuntimeTraceChannel;
    },
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!this.isEnabled()) {
      return fn();
    }

    const startedAt = new Date();
    let turn: RuntimeChatTurnEntity | null = null;
    try {
      const taskIdRaw = params.request.taskId?.trim();
      turn = await this.turns.save(
        this.turns.create({
          platformId: params.request.platformId,
          sessionId: params.request.sessionId || 'unknown',
          taskId: taskIdRaw ? taskIdRaw.slice(0, 128) : null,
          channel: params.channel,
          message: String(params.request.message || ''),
          startedAt,
        }),
      );
    } catch (err) {
      this.logger.warn(
        `创建 turn 失败，跳过本轮轨迹：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return fn();
    }

    const store: RuntimeTraceStore = {
      turnId: turn.id,
      platformId: turn.platformId,
      seq: 0,
    };

    return runtimeTraceAls.run(store, async () => {
      try {
        await this.recordEvent('status', 'turn_started', {
          channel: params.channel,
          sessionId: params.request.sessionId,
          message: params.request.message,
        });

        const result = await fn();
        return result;
      } catch (err) {
        await this.recordEvent(
          'error',
          err instanceof Error ? err.message : String(err),
          {
            stack: err instanceof Error ? err.stack : undefined,
          },
        );
        await this.finishTurn({
          error: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    });
  }

  async recordPhase(phase: string, message: string): Promise<void> {
    await this.recordEvent('phase', `${phase}: ${message}`, {
      phase,
      message,
      at: Date.now(),
    });
  }

  async recordIntent(routed: unknown): Promise<void> {
    const intent =
      typeof routed === 'object' &&
      routed &&
      'intent' in routed &&
      typeof (routed as { intent: unknown }).intent === 'string'
        ? (routed as { intent: string }).intent
        : undefined;
    await this.recordEvent(
      'intent',
      intent ? `意图 ${intent}` : '意图',
      { routed },
    );
  }

  async recordBasis(
    summary: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.recordEvent('basis', summary, payload);
  }

  async recordSnapshotFromRequest(request: ChatRequest): Promise<void> {
    const snap = request.context?.snapshot;
    if (!snap) {
      await this.recordEvent('snapshot', '无快照', { present: false });
      return;
    }
    const loop = request.context?.loop;
    const leanLoop = loop
      ? {
          turn: loop.turn,
          lastOk: loop.lastOk,
          lastStatus: loop.lastStatus,
          lastError: loop.lastError,
          historyLen: loop.history?.length ?? 0,
          enrichCount: loop.enrichCount,
          lastAct: loop.lastAct
            ? {
                action: loop.lastAct.action,
                uid: loop.lastAct.uid,
                description: loop.lastAct.description,
              }
            : null,
        }
      : null;
    const base: Record<string, unknown> = {
      present: true,
      route: snap.route,
      title: snap.title,
      fingerprint: snap.fingerprint,
      truncated: snap.truncated ?? false,
      focusUid: snap.focusUid,
      treeNodeCount: snap.tree?.length ?? 0,
      treeTextChars: snap.treeText?.length ?? 0,
      regionCount: snap.regions?.length ?? 0,
      regionsTextChars: snap.regionsText?.length ?? 0,
      currentRoute: request.context?.currentRoute,
      loop: leanLoop,
      argsKeys: request.context?.args
        ? Object.keys(request.context.args)
        : [],
    };
    if (this.isVerbose()) {
      base.textOutline = snap.textOutline;
      base.tree = snap.tree;
      base.regions = snap.regions;
      base.args = request.context?.args ?? null;
      base.loop = loop ?? null;
    }
    await this.recordEvent(
      'snapshot',
      `route=${snap.route || '?'} nodes=${snap.tree?.length ?? 0}`,
      base,
    );
  }

  async recordLlmCall(params: {
    purpose: string;
    model: string;
    messages?: Array<{ role: string; content: string }>;
    system?: string;
    prompt?: string;
    response?: string;
    temperature?: number;
    json?: boolean;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    };
    durationMs?: number;
    error?: string;
  }): Promise<void> {
    const tokenHint = params.usage?.total_tokens
      ? ` tokens=${params.usage.total_tokens}`
      : '';
    const verbose = this.isVerbose();
    await this.recordEvent(
      'llm_call',
      `${params.purpose} · ${params.model}${tokenHint}`,
      {
        purpose: params.purpose,
        model: params.model,
        temperature: params.temperature,
        json: params.json,
        usage: params.usage,
        durationMs: params.durationMs,
        error: params.error,
        ...(verbose
          ? {
              messages: params.messages,
              system: params.system,
              prompt: params.prompt,
              response: params.response,
            }
          : {
              hasSystem: Boolean(params.system),
              promptChars: params.prompt?.length ?? 0,
              responseChars: params.response?.length ?? 0,
              messageCount: params.messages?.length ?? 0,
            }),
      },
    );
  }

  async recordDecision(response: ChatResponse, engine?: string): Promise<void> {
    await this.recordEvent(
      'decision',
      `decision=${response.decision.type}`,
      {
        engine,
        decision: response.decision,
        reply: response.reply,
      },
    );
  }

  async finishTurn(params: {
    engine?: string;
    intent?: string;
    response?: ChatResponse;
    error?: string;
  }): Promise<void> {
    const store = getRuntimeTraceStore();
    if (!store || !this.isEnabled()) return;

    const finishedAt = new Date();
    try {
      const turn = await this.turns.findOne({ where: { id: store.turnId } });
      if (!turn) return;
      turn.finishedAt = finishedAt;
      turn.durationMs = Math.max(
        0,
        finishedAt.getTime() - new Date(turn.startedAt).getTime(),
      );
      if (params.engine !== undefined) turn.engine = params.engine;
      if (params.intent !== undefined) turn.intent = params.intent;
      if (params.response) {
        turn.decisionType = params.response.decision.type;
        turn.reply = truncateText(params.response.reply, TRACE_PAYLOAD_MAX_CHARS);
      }
      if (params.error) turn.error = params.error;
      await this.turns.save(turn);
    } catch (err) {
      this.logger.warn(
        `结束 turn 失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async recordEvent(
    kind: RuntimeTraceEventKind,
    summary: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const store = getRuntimeTraceStore();
    if (!store || !this.isEnabled()) return;

    store.seq += 1;
    const seq = store.seq;
    try {
      await this.events.save(
        this.events.create({
          turnId: store.turnId,
          platformId: store.platformId,
          seq,
          kind,
          summary: summary.slice(0, 512),
          payload: capPayload(payload),
        }),
      );
    } catch (err) {
      this.logger.warn(
        `写入 trace event 失败 kind=${kind}：${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 列表按任务聚合：COALESCE(taskId, turn.id) 为任务键，
   * 按任务最近 startedAt 倒序。
   */
  async listTurns(params: {
    platformId: string;
    sessionId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: RuntimeTraceTurnListItem[]; total: number }> {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);
    const sessionId = params.sessionId?.trim();

    const baseQb = () => {
      const qb = this.turns
        .createQueryBuilder('t')
        .where('t."platformId" = :platformId', {
          platformId: params.platformId,
        });
      if (sessionId) {
        qb.andWhere('t."sessionId" = :sessionId', { sessionId });
      }
      return qb;
    };

    const countRow = await baseQb()
      .select(
        'COUNT(DISTINCT COALESCE(t."taskId", t.id::text))',
        'cnt',
      )
      .getRawOne<{ cnt: string }>();
    const total = Number(countRow?.cnt ?? 0);
    if (!Number.isFinite(total) || total <= 0) {
      return { items: [], total: 0 };
    }

    const keyRows = await baseQb()
      .select('COALESCE(t."taskId", t.id::text)', 'taskKey')
      .addSelect('MAX(t."startedAt")', 'lastAt')
      .groupBy('COALESCE(t."taskId", t.id::text)')
      .orderBy('"lastAt"', 'DESC')
      .offset(offset)
      .limit(limit)
      .getRawMany<{ taskKey: string; lastAt: Date | string }>();

    if (keyRows.length === 0) {
      return { items: [], total };
    }

    const taskKeys = keyRows.map((r) => r.taskKey);
    const uuidKeys = taskKeys.filter((k) => UUID_RE.test(k));
    const namedKeys = taskKeys.filter((k) => !UUID_RE.test(k));

    const turnQb = this.turns
      .createQueryBuilder('t')
      .where('t."platformId" = :platformId', {
        platformId: params.platformId,
      });
    if (sessionId) {
      turnQb.andWhere('t."sessionId" = :sessionId', { sessionId });
    }
    const orParts: string[] = [];
    const orParams: Record<string, unknown> = {};
    if (namedKeys.length > 0) {
      orParts.push('t."taskId" IN (:...namedKeys)');
      orParams.namedKeys = namedKeys;
    }
    if (uuidKeys.length > 0) {
      orParts.push(
        '(t."taskId" IN (:...uuidKeys) OR t.id IN (:...uuidKeys))',
      );
      orParams.uuidKeys = uuidKeys;
    }
    turnQb.andWhere(`(${orParts.join(' OR ')})`, orParams);
    turnQb.orderBy('t."startedAt"', 'ASC');
    const turns = await turnQb.getMany();

    const byKey = new Map<string, RuntimeChatTurnEntity[]>();
    for (const row of turns) {
      const key = row.taskId?.trim() || row.id;
      const list = byKey.get(key);
      if (list) list.push(row);
      else byKey.set(key, [row]);
    }

    const items: RuntimeTraceTurnListItem[] = [];
    for (const key of taskKeys) {
      const group = byKey.get(key);
      if (!group || group.length === 0) continue;
      items.push(toTaskListItem(key, group));
    }
    return { items, total };
  }

  /**
   * 详情：id 可为 taskId，或无 taskId 时的 turn.id。
   */
  async getTurn(
    platformId: string,
    id: string,
  ): Promise<RuntimeTraceTaskDetail> {
    const key = id.trim();
    if (!key) {
      throw new NotFoundException('未找到该运行日志');
    }

    let turns = await this.turns.find({
      where: { platformId, taskId: key },
      order: { startedAt: 'ASC' },
    });
    if (turns.length === 0 && UUID_RE.test(key)) {
      const one = await this.turns.findOne({
        where: { id: key, platformId },
      });
      if (one) {
        turns = [one];
      }
    }
    if (turns.length === 0) {
      throw new NotFoundException('未找到该运行日志');
    }

    const taskKey = turns[0].taskId?.trim() || turns[0].id;
    const turnIds = turns.map((t) => t.id);
    const events = await this.events
      .createQueryBuilder('e')
      .where('e."turnId" IN (:...turnIds)', { turnIds })
      .orderBy('e."createdAt"', 'ASC')
      .addOrderBy('e.seq', 'ASC')
      .getMany();

    const eventsByTurn = new Map<string, RuntimeTraceEventItem[]>();
    for (const e of events) {
      const item: RuntimeTraceEventItem = {
        id: e.id,
        seq: e.seq,
        kind: e.kind,
        summary: e.summary,
        payload: e.payload,
        createdAt: e.createdAt.toISOString(),
      };
      const list = eventsByTurn.get(e.turnId);
      if (list) list.push(item);
      else eventsByTurn.set(e.turnId, [item]);
    }

    const steps: RuntimeTraceTurnDetail[] = turns.map((t) => ({
      ...toListItem(t),
      reply: t.reply,
      events: eventsByTurn.get(t.id) ?? [],
    }));

    const summary = toTaskListItem(taskKey, turns);
    const last = turns[turns.length - 1];
    return {
      ...summary,
      reply: last.reply,
      steps,
    };
  }

  /**
   * 清空运行日志（无外键，先 event 后 turn）。
   * 带 sessionId：只清该会话；否则清本平台全部。
   */
  async clearTurns(params: {
    platformId: string;
    sessionId?: string;
  }): Promise<{ deletedTurns: number; deletedEvents: number; scope: string }> {
    const sessionId = params.sessionId?.trim();

    if (sessionId) {
      const turnRows = await this.turns.find({
        where: { platformId: params.platformId, sessionId },
        select: ['id'],
      });
      const turnIds = turnRows.map((r) => r.id);
      if (turnIds.length === 0) {
        return {
          deletedTurns: 0,
          deletedEvents: 0,
          scope: `session:${sessionId}`,
        };
      }
      const evResult = await this.events
        .createQueryBuilder()
        .delete()
        .where('"turnId" IN (:...turnIds)', { turnIds })
        .execute();
      const turnResult = await this.turns
        .createQueryBuilder()
        .delete()
        .where('"platformId" = :platformId', {
          platformId: params.platformId,
        })
        .andWhere('"sessionId" = :sessionId', { sessionId })
        .execute();
      return {
        deletedTurns: turnResult.affected ?? turnIds.length,
        deletedEvents: evResult.affected ?? 0,
        scope: `session:${sessionId}`,
      };
    }

    const evResult = await this.events
      .createQueryBuilder()
      .delete()
      .where('"platformId" = :platformId', {
        platformId: params.platformId,
      })
      .execute();
    const turnResult = await this.turns
      .createQueryBuilder()
      .delete()
      .where('"platformId" = :platformId', {
        platformId: params.platformId,
      })
      .execute();
    return {
      deletedTurns: turnResult.affected ?? 0,
      deletedEvents: evResult.affected ?? 0,
      scope: 'platform',
    };
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function previewText(text: string | null | undefined): string | null {
  if (!text) return null;
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

function toListItem(row: RuntimeChatTurnEntity): RuntimeTraceTurnListItem {
  return {
    id: row.id,
    platformId: row.platformId,
    sessionId: row.sessionId,
    taskId: row.taskId,
    channel: row.channel,
    message: row.message,
    engine: row.engine,
    intent: row.intent,
    decisionType: row.decisionType,
    replyPreview: previewText(row.reply),
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    durationMs: row.durationMs,
    stepCount: 1,
  };
}

/** 同任务多 turn → 列表摘要；id 用任务键便于详情路由 */
function toTaskListItem(
  taskKey: string,
  turns: RuntimeChatTurnEntity[],
): RuntimeTraceTurnListItem {
  const first = turns[0];
  const last = turns[turns.length - 1];
  const startedAt = first.startedAt;
  const finishedAt = last.finishedAt ?? last.startedAt;
  const wallMs = Math.max(0, finishedAt.getTime() - startedAt.getTime());
  const error =
    [...turns].reverse().find((t) => t.error)?.error ?? null;

  return {
    id: taskKey,
    platformId: first.platformId,
    sessionId: first.sessionId,
    taskId: first.taskId?.trim() || null,
    channel: last.channel || first.channel,
    message: first.message,
    engine: last.engine ?? first.engine,
    intent: last.intent ?? first.intent,
    decisionType: last.decisionType ?? first.decisionType,
    replyPreview: previewText(last.reply),
    error,
    startedAt: startedAt.toISOString(),
    finishedAt: last.finishedAt?.toISOString() ?? null,
    durationMs: wallMs || last.durationMs,
    stepCount: turns.length,
  };
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function capPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    out[key] = capValue(value);
  }
  const json = JSON.stringify(out);
  if (json.length <= TRACE_PAYLOAD_MAX_CHARS) return out;
  return {
    truncated: true,
    originalBytes: json.length,
    preview: json.slice(0, TRACE_PAYLOAD_MAX_CHARS),
  };
}

function capValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value.length <= TRACE_PAYLOAD_MAX_CHARS) return value;
    return {
      truncated: true,
      length: value.length,
      text: value.slice(0, TRACE_PAYLOAD_MAX_CHARS),
    };
  }
  if (Array.isArray(value)) {
    const json = JSON.stringify(value);
    if (json.length <= TRACE_PAYLOAD_MAX_CHARS) return value;
    return {
      truncated: true,
      length: value.length,
      preview: json.slice(0, TRACE_PAYLOAD_MAX_CHARS),
    };
  }
  if (value && typeof value === 'object') {
    const json = JSON.stringify(value);
    if (json.length <= TRACE_PAYLOAD_MAX_CHARS) return value;
    return {
      truncated: true,
      originalBytes: json.length,
      preview: json.slice(0, TRACE_PAYLOAD_MAX_CHARS),
    };
  }
  return value;
}
