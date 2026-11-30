import type { ChatRequest } from '@pantomime/agent-protocol';

/** 轻量意图分类：只判意图，不规划动作 */
export function buildIntentSystemPrompt(): string {
  return `你是网页操作助手的意图分类器。根据用户一句话，判断意图类别。

类别定义：
- describe_page：询问当前页有什么、有哪些内容/按钮/功能、描述/介绍页面
- operate：要求代为操作（点击、填写、提交、加入课程、搜索等）
- navigate：要求打开/跳转某个页面或路由
- chat：闲聊、身份询问、与当前页无关的问题
- unknown：实在无法判断

只输出 JSON：
{
  "intent": "describe_page" | "operate" | "navigate" | "chat" | "unknown",
  "confidence": 0.0到1.0,
  "reason": "一句中文理由"
}`;
}

export function buildIntentUserPayload(request: ChatRequest): string {
  const snap = request.context?.snapshot;
  return JSON.stringify(
    {
      message: request.message,
      route: request.context?.currentRoute ?? snap?.route ?? null,
      pageTitle: snap?.title ?? null,
      // 仅给一点点页面上下文，帮助区分「这是什么页」类问题
      textOutlinePreview: snap?.textOutline?.slice(0, 8) ?? null,
      actionNamesPreview: (snap?.tree ?? [])
        .filter(
          (n) =>
            n.category === 'action' ||
            n.clickable ||
            n.role === 'tab' ||
            n.role === 'menuitem' ||
            n.role === 'link',
        )
        .slice(0, 16)
        .map((n) => n.name),
    },
    null,
    2,
  );
}
