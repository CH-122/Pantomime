import type {
  ChatRequest,
  KnowledgeAgentProjection,
} from '@pantomime/agent-protocol';
import {
  conversationBlock,
  type CompactConversation,
} from './conversation-memory';

/** 问答专用 system：与操作 decideAct 隔离，禁止 JSON */
export function buildAnswerSystemPrompt(
  intent: 'describe_page' | 'chat',
): string {
  if (intent === 'describe_page') {
    return '你是页面助手。根据用户问题、对话上下文与页面 a11y 快照回答。snapshot.tree 为缩进文本树（见 treeFmt，#uid 标识节点）；outline 为正文要点。若有 knowledgeSnippets，仅作补充依据并优先与当前页一致；冲突以页面为准。要覆盖标题、正文要点、可输入与可点击，不要只列按钮。不要输出 JSON。';
  }
  return '你是页面操作助手。结合对话上下文与可选的平台知识摘录（knowledgeSnippets），用简短中文说明能力与入口；摘录仅供参考，不要编造文档未写的功能。不要输出 JSON。';
}

export function buildAnswerUserPrompt(
  request: ChatRequest,
  compact: CompactConversation,
  snapshotProj: Record<string, unknown> | null | undefined,
  iaNavPrior?: KnowledgeAgentProjection | null,
): string {
  return JSON.stringify({
    question: request.message,
    conversation: conversationBlock(compact),
    snapshot: snapshotProj ?? null,
    knowledgeSnippets: iaNavPrior?.answerSnippets?.length
      ? iaNavPrior.answerSnippets
      : undefined,
    knowledgeMatch: iaNavPrior?.matchedTitle
      ? {
          title: iaNavPrior.matchedTitle,
          featureId: iaNavPrior.matchedFeatureId,
          entryHints: iaNavPrior.entryHints,
        }
      : undefined,
  });
}
