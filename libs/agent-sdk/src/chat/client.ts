import type { ChatRequest, ChatResponse } from '@athena/agent-protocol';

/** 调用运行时 Chat API */
export async function postChat(
  apiBaseUrl: string,
  body: ChatRequest,
): Promise<ChatResponse> {
  const base = apiBaseUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const message =
      typeof data === 'object' &&
      data &&
      'message' in data &&
      typeof (data as { message: unknown }).message === 'string'
        ? (data as { message: string }).message
        : text || res.statusText;
    throw new Error(`Chat 请求失败：${res.status} ${message}`);
  }
  return data as ChatResponse;
}
