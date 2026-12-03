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
  eventCount?: number;
}

export interface RuntimeTraceTurnDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  events: Array<{
    id: string;
    seq: number;
    kind: string;
    summary: string | null;
    payload: Record<string, unknown>;
    createdAt: string;
  }>;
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
      turn = await this.turns.save(
        this.turns.create({
          platformId: params.request.platformId,
          sessionId: params.request.sessionId || 'unknown',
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
    await this.recordEvent(
      'snapshot',
      `route=${snap.route || '?'} nodes=${snap.tree?.length ?? 0}`,
      {
        present: true,
        route: snap.route,
        title: snap.title,
        fingerprint: snap.fingerprint,
        truncated: snap.truncated ?? false,
        focusUid: snap.focusUid,
        treeNodeCount: snap.tree?.length ?? 0,
        regionCount: snap.regions?.length ?? 0,
        textOutline: snap.textOutline,
        tree: snap.tree,
        regions: snap.regions,
        currentRoute: request.context?.currentRoute,
        loop: request.context?.loop ?? null,
        args: request.context?.args ?? null,
      },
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
    await this.recordEvent(
      'llm_call',
      `${params.purpose} · ${params.model}${tokenHint}`,
      {
        purpose: params.purpose,
        model: params.model,
        messages: params.messages,
        system: params.system,
        prompt: params.prompt,
        response: params.response,
        temperature: params.temperature,
        json: params.json,
        usage: params.usage,
        durationMs: params.durationMs,
        error: params.error,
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

  async listTurns(params: {
    platformId: string;
    sessionId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ items: RuntimeTraceTurnListItem[]; total: number }> {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const offset = Math.max(params.offset ?? 0, 0);

    const where: { platformId: string; sessionId?: string } = {
      platformId: params.platformId,
    };
    if (params.sessionId?.trim()) {
      where.sessionId = params.sessionId.trim();
    }

    const [rows, total] = await this.turns.findAndCount({
      where,
      order: { startedAt: 'DESC' },
      take: limit,
      skip: offset,
    });

    const items = rows.map((row) => toListItem(row));
    return { items, total };
  }

  async getTurn(
    platformId: string,
    turnId: string,
  ): Promise<RuntimeTraceTurnDetail> {
    const turn = await this.turns.findOne({
      where: { id: turnId, platformId },
    });
    if (!turn) {
      throw new NotFoundException('未找到该运行日志');
    }
    const events = await this.events.find({
      where: { turnId },
      order: { seq: 'ASC' },
    });
    return {
      ...toListItem(turn),
      reply: turn.reply,
      events: events.map((e) => ({
        id: e.id,
        seq: e.seq,
        kind: e.kind,
        summary: e.summary,
        payload: e.payload,
        createdAt: e.createdAt.toISOString(),
      })),
    };
  }
}

function toListItem(row: RuntimeChatTurnEntity): RuntimeTraceTurnListItem {
  return {
    id: row.id,
    platformId: row.platformId,
    sessionId: row.sessionId,
    channel: row.channel,
    message: row.message,
    engine: row.engine,
    intent: row.intent,
    decisionType: row.decisionType,
    replyPreview: row.reply
      ? row.reply.length > 160
        ? `${row.reply.slice(0, 160)}…`
        : row.reply
      : null,
    error: row.error,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    durationMs: row.durationMs,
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
