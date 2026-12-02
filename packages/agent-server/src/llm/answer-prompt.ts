import type { ChatRequest } from '@pantomime/agent-protocol';
import {
  conversationBlock,
  type CompactConversation,
} from './conversation-memory';

/** 问答专用 system：与操作 decideAct 隔离，禁止 JSON */
export function buildAnswerSystemPrompt(
  intent: 'describe_page' | 'chat',
): string {
  if (intent === 'describe_page') {
    return '你是页面助手。根据用户问题、对话上下文与页面 a11y 快照回答。snapshot.tree 为缩进文本树（见 treeFmt，#uid 标识节点）；outline 为正文要点。要覆盖标题、正文要点、可输入与可点击，不要只列按钮。不要输出 JSON。';
  }
  return '你是页面操作助手。结合对话上下文，用简短中文说明你能描述当前页并代为操作。不要输出 JSON。';
}

export function buildAnswerUserPrompt(
  request: ChatRequest,
  compact: CompactConversation,
  snapshotProj: Record<string, unknown> | null | undefined,
): string {
  return JSON.stringify({
    question: request.message,
    conversation: conversationBlock(compact),
    snapshot: snapshotProj ?? null,
  });
}
