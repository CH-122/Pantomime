import { Injectable } from '@nestjs/common';
import type {
  ChatRequest,
  ChatResponse,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import {
  ChatOrchestrator,
  type ChatOrchestrateResult,
} from './chat-orchestrator.service';
import type { RouteResult } from './intent-router';
import { RuntimeTraceService } from './runtime-trace.service';

/**
 * 同步 Chat：共享编排 → 一次性 JSON。
 * 语义与 StreamChatService 一致，仅返回方式不同。
 */
@Injectable()
export class RuntimeService {
  constructor(
    private readonly orchestrator: ChatOrchestrator,
    private readonly traces: RuntimeTraceService,
  ) {}

  async chat(
    request: ChatRequest,
    published?: PublishedManifest | null,
  ): Promise<ChatResponse> {
    const result = await this.traces.runWithTurn(
      { request, channel: 'sync' },
      () => this.orchestrator.run(request, {}, published),
    );
    return withEngineTagOnResponse(result);
  }

  llmEnabled(): boolean {
    return this.orchestrator.llmEnabled();
  }
}

function withEngineTagOnResponse(result: ChatOrchestrateResult): ChatResponse {
  return {
    ...result.response,
    reply: withEngineTag(result.response.reply, result.engine, result.routed),
  };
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
