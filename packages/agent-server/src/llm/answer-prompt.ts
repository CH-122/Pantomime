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
    return '你是页面助手。根据用户问题、对话上下文与页面 a11y 快照回答。snapshot.tree 为缩进文本树（见 treeFmt，#uid 标识节点）；outline 为正文要点。若有 knowledgeSnippets，仅作补充依据并优先与当前页一致；冲突以页面为准。要覆盖标题、正文要点、可输入与可点击，不要只列按钮。若用户实际在问平台/产品整体功能（而非本页控件），不要把答案缩成当前页入口清单，应结合 knowledgeSnippets 概括平台能力，并说明可从哪些入口进入。不要输出 JSON。';
  }
  return '你是页面操作助手。结合对话上下文与可选的平台知识摘录（knowledgeSnippets），用简短中文说明平台/产品能力与入口；摘录仅供参考，不要编造文档未写的功能。回答「平台有哪些功能」类问题时，以知识摘录与产品能力为主，不要只罗列当前页可见按钮。若用户在问「怎么做 / 如何创建」且只要路径说明：按步骤讲清从哪进、关键注意点，不要声称已代为操作页面。不要输出 JSON。';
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
