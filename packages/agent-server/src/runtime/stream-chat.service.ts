import { Injectable, Logger } from '@nestjs/common';
import type { ChatRequest } from '@pantomime/agent-protocol';
import {
  createUIMessageStream,
  generateId,
  pipeUIMessageStreamToResponse,
  streamText,
} from 'ai';
import type { Response } from 'express';
import { AiSdkProvider } from '../llm/ai-sdk.provider';
import { ChatOrchestrator } from './chat-orchestrator.service';
import { RuntimeTraceService } from './runtime-trace.service';

type StreamWriter = {
  write: (part: never) => void;
  merge: (stream: unknown) => void;
};

/**
 * Vercel AI SDK UI Message Stream：
 * - data-status：阶段进度
 * - text-*：流式回复（问答真流式；其它路径分块推 reply）
 * - data-intent / data-decision / data-chat-response
 * 决策语义由 ChatOrchestrator 与 /sync 共享。
 */
@Injectable()
export class StreamChatService {
  private readonly logger = new Logger(StreamChatService.name);

  constructor(
    private readonly orchestrator: ChatOrchestrator,
    private readonly aiSdk: AiSdkProvider,
    private readonly traces: RuntimeTraceService,
  ) {}

  async pipeChat(body: ChatRequest, res: Response): Promise<void> {
    const messageId = generateId();
    const textId = generateId();

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const w = writer as unknown as StreamWriter;
        const writeStatus = (phase: string, message: string) => {
          writeData(w, 'data-status', { phase, message, at: Date.now() });
        };

        w.write({ type: 'start', messageId } as never);
        writeStatus('received', '已收到，正在准备…');

        try {
          let streamedAnswer = false;

          const result = await this.traces.runWithTurn(
            { request: body, channel: 'stream' },
            () =>
              this.orchestrator.run(body, {
                onPhase: writeStatus,
                onIntent: (routed) => writeData(w, 'data-intent', routed),
                streamAnswer: async ({ system, prompt, temperature }) => {
                  streamedAnswer = true;
                  const started = Date.now();
                  const answer = streamText({
                    model: this.aiSdk.languageModel(),
                    system,
                    prompt,
                    temperature,
                  });
                  w.merge(
                    answer.toUIMessageStream({
                      sendStart: false,
                    }),
                  );
                  const text = (await answer.text) || '';
                  await this.traces.recordLlmCall({
                    purpose: 'answer/stream',
                    model: this.aiSdk.getModelId(),
                    system,
                    prompt,
                    response: text,
                    temperature,
                    durationMs: Date.now() - started,
                  });
                  return text;
                },
              }),
          );

          if (!streamedAnswer) {
            writeStatus('reply', '正在输出结果…');
            await writeTextChunks(w, textId, result.response.reply);
          }

          writeData(w, 'data-decision', result.response.decision);
          writeData(w, 'data-chat-response', result.response);
          writeStatus('done', '完成');
          w.write({ type: 'finish' } as never);
        } catch (err) {
          this.logger.error(
            `流式 Chat 失败：${err instanceof Error ? err.message : String(err)}`,
          );
          writeStatus(
            'error',
            err instanceof Error ? err.message : '流式对话失败',
          );
          w.write({
            type: 'error',
            errorText: err instanceof Error ? err.message : '流式对话失败',
          } as never);
        }
      },
      onError: (error) =>
        error instanceof Error ? error.message : String(error),
    });

    pipeUIMessageStreamToResponse({
      response: res,
      stream,
      headers: {
        'x-vercel-ai-ui-message-stream': 'v1',
        'cache-control': 'no-cache',
        'x-accel-buffering': 'no',
      },
      keepAliveMs: 8000,
    });
  }
}

function writeData(
  writer: StreamWriter,
  type: string,
  data: unknown,
) {
  (writer.write as (part: { type: string; data: unknown }) => void)({
    type,
    data,
  });
}

async function writeTextChunks(
  writer: StreamWriter,
  textId: string,
  text: string,
) {
  const content = text || '';
  const write = writer.write as (part: {
    type: string;
    id?: string;
    delta?: string;
  }) => void;
  write({ type: 'text-start', id: textId });
  const size = 16;
  for (let i = 0; i < content.length; i += size) {
    write({
      type: 'text-delta',
      id: textId,
      delta: content.slice(i, i + size),
    });
    await new Promise((r) => setImmediate(r));
  }
  write({ type: 'text-end', id: textId });
}
