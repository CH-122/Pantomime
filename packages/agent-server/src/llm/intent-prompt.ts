import type { ChatRequest } from '@pantomime/agent-protocol';
import {
  conversationBlock,
  type CompactConversation,
} from './conversation-memory';
import { projectSnapshotIntentPreview } from './snapshot-for-prompt';

/** 轻量意图分类：只判意图，不规划动作 */
export function buildIntentSystemPrompt(): string {
  return `你是网页操作助手的意图分类器。根据用户当前话与可选对话上下文，判断意图类别。

类别定义（按语义判断，不要靠固定业务词表）：
- describe_page：询问当前页有什么、有哪些内容/按钮/功能、描述/介绍页面
- operate：要求代为操作页面（点击、填写、提交、搜索、生成并填入、完善异常展示数据等）；含承接上文的短追问与澄清答复
- navigate：要求打开/跳转某个页面或路由
- chat：闲聊、身份询问、与当前页无关的问题
- unknown：实在无法判断

若有 conversation 文本（summary:/user:/assistant:），用它理解指代与省略，但 intent 以当前 message 为主。短答复若明显是在回答助手上一轮追问，判 operate，不要判 chat。

只输出 JSON：
{
  "intent": "describe_page" | "operate" | "navigate" | "chat" | "unknown",
  "confidence": 0.0到1.0,
  "reason": "一句中文理由"
}`;
}

export function buildIntentUserPayload(
  request: ChatRequest,
  compact?: CompactConversation,
): string {
  const snap = request.context?.snapshot;
  const preview = projectSnapshotIntentPreview(snap);
  const conversation = conversationBlock(compact ?? { recent: [] });

  return JSON.stringify({
    message: request.message,
    route: request.context?.currentRoute ?? snap?.route ?? null,
    pageTitle: snap?.title ?? null,
    conversation,
    ...preview,
  });
}
