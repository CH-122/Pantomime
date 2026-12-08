import type { ChatRequest, ChatResponse } from '@pantomime/agent-protocol';
import {
  postChatSync,
  postGoalContinuation,
  streamChat,
  type StreamChatHandlers,
} from './streamClient';

/**
 * 默认走 Vercel AI SDK UI Message Stream。
 * 需要一次性 JSON 时请用 postChatSync（/v1/chat/sync）。
 */
export async function postChat(
  apiBaseUrl: string,
  body: ChatRequest,
  handlers?: StreamChatHandlers,
): Promise<ChatResponse> {
  const result = await streamChat(apiBaseUrl, body, handlers);
  return {
    decision: result.decision,
    reply: result.reply,
    snapshotCacheMiss: result.snapshotCacheMiss,
  };
}

export { streamChat, postChatSync, postGoalContinuation };
export type {
  StreamChatHandlers,
  StreamChatResult,
  StreamStatusPayload,
} from './streamClient';
