import type { ConversationTurn } from '@pantomime/agent-protocol';

const MAX_TURNS = 12;
const MAX_CONTENT_LEN = 280;

export interface WidgetChatMessageLike {
  role: string;
  text: string;
}

/**
 * 从 Widget 气泡生成发给服务端的短对话记忆。
 * 只保留 user/bot；排除欢迎语与当前正在发送的那句。
 */
export function buildConversationPayload(
  messages: WidgetChatMessageLike[],
  currentText: string,
  options?: { welcomeText?: string },
): ConversationTurn[] {
  const welcome = (options?.welcomeText || '').trim();
  const current = currentText.trim();
  const turns: ConversationTurn[] = [];

  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'bot') continue;
    const text = String(m.text || '').trim();
    if (!text) continue;
    if (welcome && text === welcome) continue;
    turns.push({
      role: m.role === 'bot' ? 'assistant' : 'user',
      content: clip(text, MAX_CONTENT_LEN),
    });
  }

  // 去掉与当前输入重复的末尾 user（handleSend 会先 push 再跑闭环）
  if (
    current &&
    turns.length &&
    turns[turns.length - 1]?.role === 'user' &&
    turns[turns.length - 1]?.content === clip(current, MAX_CONTENT_LEN)
  ) {
    turns.pop();
  }

  return turns.slice(-MAX_TURNS);
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
