import { Injectable, Logger } from '@nestjs/common';
import type { ChatRequest, ChatResponse } from '@pantomime/agent-protocol';
import {
  createUIMessageStream,
  generateId,
  pipeUIMessageStreamToResponse,
  streamText,
} from 'ai';
import type { Response } from 'express';
import { AiSdkProvider } from '../llm/ai-sdk.provider';
import { conversationBlock } from '../llm/conversation-memory';
import { LlmService } from '../llm/llm.service';
import { projectSnapshotForPrompt } from '../llm/snapshot-for-prompt';
import { ManifestService } from '../governance/manifest.service';
import {
  routeIntentByRules,
  type RouteResult,
} from './intent-router';
import { orchestrate as orchestrateRules } from './orchestrate';

type StreamWriter = {
  write: (part: never) => void;
};

/**
 * Vercel AI SDK UI Message Stream：
 * - data-status：阶段进度（避免长时间空白）
 * - text-*：流式回复
 * - data-intent / data-decision / data-chat-response
 */
@Injectable()
export class StreamChatService {
  private readonly logger = new Logger(StreamChatService.name);

  constructor(
    private readonly manifests: ManifestService,
    private readonly llm: LlmService,
    private readonly aiSdk: AiSdkProvider,
  ) {}

  async pipeChat(body: ChatRequest, res: Response): Promise<void> {
    const messageId = generateId();
    const textId = generateId();

    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const writeStatus = (phase: string, message: string) => {
          writeData(writer, 'data-status', { phase, message, at: Date.now() });
        };

        writer.write({ type: 'start', messageId } as never);
        // 立刻给前端反馈，再去做 DB / LLM
        writeStatus('received', '已收到，正在准备…');

        try {
          const hasSnapshot = Boolean(body.context?.snapshot);
          const turn = body.context?.loop?.turn ?? 0;
          const inLoop =
            turn > 0 || (body.context?.loop?.history?.length ?? 0) > 0;

          writeStatus('manifest', '正在加载能力配置…');
          const published = await this.manifests.getPublished(body.platformId);

          if (hasSnapshot && this.llm.isEnabled() && this.aiSdk.isConfigured()) {
            writeStatus('intent', '正在识别意图…');
            const routed = await this.resolveIntent(body, inLoop);
            writeData(writer, 'data-intent', routed);
            writeStatus(
              'intent_done',
              `意图：${intentLabel(routed.intent)}，继续处理…`,
            );

            if (
              routed.intent === 'describe_page' ||
              routed.intent === 'chat'
            ) {
              writeStatus('generate', '正在生成回答…');
              const conversation = await this.llm.prepareConversation(body);
              const snapshot = projectSnapshotForPrompt(
                body.context?.snapshot,
                routed.intent,
              );
              const system =
                routed.intent === 'describe_page'
                  ? '你是页面助手。根据用户问题、对话上下文与页面 a11y 快照（含 textOutline、tree）用中文回答当前页内容。要覆盖标题、正文要点、可输入与可点击，不要只列按钮。不要输出 JSON。'
                  : '你是页面操作助手。结合对话上下文，用简短中文说明你能描述当前页并代为操作。不要输出 JSON。';

              const result = streamText({
                model: this.aiSdk.languageModel(),
                system,
                prompt: JSON.stringify({
                  question: body.message,
                  conversation: conversationBlock(conversation),
                  snapshot,
                }),
                temperature: 0.3,
              });

              writer.merge(
                result.toUIMessageStream({
                  sendStart: false,
                }),
              );

              const fullText = await result.text;
              const response: ChatResponse = {
                decision: { type: 'answer', markdown: fullText },
                reply: fullText,
              };
              writeData(writer, 'data-decision', response.decision);
              writeData(writer, 'data-chat-response', response);
              writeStatus('done', '完成');
              writer.write({ type: 'finish' } as never);
              return;
            }

            writeStatus('decide', '正在规划下一步操作…');
            const { response, intent } = await this.llm.decideAct(
              body,
              published,
              routed.intent,
            );
            writeData(writer, 'data-intent', {
              ...routed,
              intent,
              id: 'intent-final',
            });
            writeStatus('reply', '正在输出结果…');
            await writeTextChunks(writer, textId, response.reply);
            writeData(writer, 'data-decision', response.decision);
            writeData(writer, 'data-chat-response', response);
            writeStatus('done', '完成');
            writer.write({ type: 'finish' } as never);
            return;
          }

          writeStatus('rules', '正在用本地规则处理…');
          const rulesRoute = routeIntentByRules(body.message);
          writeData(writer, 'data-intent', rulesRoute);
          const response = orchestrateRules(body, published);
          writeStatus('reply', '正在输出结果…');
          await writeTextChunks(writer, textId, response.reply);
          writeData(writer, 'data-decision', response.decision);
          writeData(writer, 'data-chat-response', response);
          writeStatus('done', '完成');
          writer.write({ type: 'finish' } as never);
        } catch (err) {
          this.logger.error(
            `流式 Chat 失败：${err instanceof Error ? err.message : String(err)}`,
          );
          writeStatus(
            'error',
            err instanceof Error ? err.message : '流式对话失败',
          );
          writer.write({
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
        // 降低中间代理缓冲
        'x-accel-buffering': 'no',
      },
      keepAliveMs: 8000,
    });
  }

  /**
   * 意图：闭环中跳过；规则高置信直接用；否则再打一次 LLM。
   * 减少不必要的串行请求，缩短空白等待。
   */
  private async resolveIntent(
    body: ChatRequest,
    inLoop: boolean,
  ): Promise<RouteResult> {
    if (inLoop) {
      return {
        intent: 'operate',
        confidence: 1,
        reason: '操作闭环进行中',
        source: 'llm',
      };
    }

    const rules = routeIntentByRules(body.message);
    // 描述页 / 明确操作：规则够用，省一次分类 RTT
    if (
      rules.confidence >= 0.7 &&
      (rules.intent === 'describe_page' ||
        rules.intent === 'operate' ||
        rules.intent === 'chat' ||
        rules.intent === 'navigate')
    ) {
      return rules;
    }

    try {
      return await this.llm.classifyIntent(body);
    } catch (err) {
      this.logger.warn(
        `意图 LLM 失败，用规则：${err instanceof Error ? err.message : String(err)}`,
      );
      return rules;
    }
  }
}

function intentLabel(intent: string): string {
  const map: Record<string, string> = {
    describe_page: '查看页面',
    operate: '页面操作',
    navigate: '页面跳转',
    chat: '闲聊',
    unknown: '待确认',
  };
  return map[intent] || intent;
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
