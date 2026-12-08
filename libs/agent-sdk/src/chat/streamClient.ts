import type {
  ChatRequest,
  ChatResponse,
  GoalContinuationRequest,
  GoalContinuationResponse,
  RuntimeDecision,
} from '@pantomime/agent-protocol';

export interface StreamStatusPayload {
  phase?: string;
  message?: string;
  at?: number;
}

export interface StreamChatHandlers {
  /** 文本增量（用于打字机效果） */
  onTextDelta?: (delta: string, fullText: string) => void;
  /** 服务端阶段状态（识别意图 / 规划中…） */
  onStatus?: (status: StreamStatusPayload) => void;
  /** 意图数据部分 */
  onIntent?: (intent: unknown) => void;
  /** 任意 data-* 部分 */
  onData?: (type: string, data: unknown) => void;
}

export interface StreamChatResult extends ChatResponse {
  /** 流式过程中累积的文本 */
  streamedText: string;
}

/**
 * 调用 Vercel AI SDK UI Message Stream（SSE）。
 * 协议头：x-vercel-ai-ui-message-stream: v1
 * 结束标记：data: [DONE]
 */
export async function streamChat(
  apiBaseUrl: string,
  body: ChatRequest,
  handlers: StreamChatHandlers = {},
): Promise<StreamChatResult> {
  const base = apiBaseUrl.replace(/\/$/, '');

  handlers.onStatus?.({
    phase: 'connecting',
    message: '正在连接助手…',
    at: Date.now(),
  });

  const res = await fetch(`${base}/v1/chat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Chat 流式请求失败：${res.status} ${text || res.statusText}`,
    );
  }

  if (!res.body) {
    throw new Error('Chat 流式响应无 body');
  }

  handlers.onStatus?.({
    phase: 'connected',
    message: '已连接，等待响应…',
    at: Date.now(),
  });

  let streamedText = '';
  let decision: RuntimeDecision | null = null;
  let replyFromData = '';
  let cacheMissFromData = false;

  await readUiMessageSse(res.body, (part) => {
    const type = String(part.type || '');

    if (type === 'text-delta') {
      const delta = String(part.delta ?? part.textDelta ?? '');
      if (delta) {
        streamedText += delta;
        handlers.onTextDelta?.(delta, streamedText);
      }
      return;
    }

    if (type === 'text' && typeof part.text === 'string') {
      streamedText += part.text;
      handlers.onTextDelta?.(part.text, streamedText);
      return;
    }

    if (type === 'data-status') {
      const status = (part.data || {}) as StreamStatusPayload;
      handlers.onStatus?.(status);
      handlers.onData?.('status', part.data);
      return;
    }

    if (type === 'data-intent') {
      handlers.onIntent?.(part.data);
      handlers.onData?.('intent', part.data);
      return;
    }

    if (type === 'data-decision') {
      decision = part.data as RuntimeDecision;
      handlers.onData?.('decision', part.data);
      return;
    }

    if (type === 'data-chat-response') {
      const payload = part.data as ChatResponse;
      if (payload?.decision) decision = payload.decision;
      if (payload?.reply) replyFromData = payload.reply;
      if (payload?.snapshotCacheMiss) cacheMissFromData = true;
      handlers.onData?.('chat-response', part.data);
      return;
    }

    if (type.startsWith('data-')) {
      handlers.onData?.(type.slice('data-'.length), part.data);
      return;
    }

    if (type === 'error') {
      throw new Error(String(part.errorText || part.error || '流式错误'));
    }
  });

  if (!decision) {
    decision = {
      type: 'answer',
      markdown: streamedText || replyFromData || '',
    };
  }

  const reply = streamedText || replyFromData || summarizeDecision(decision);
  return {
    decision,
    reply,
    streamedText,
    snapshotCacheMiss: cacheMissFromData,
  };
}

/** 兼容旧 JSON 接口 */
export async function postChatSync(
  apiBaseUrl: string,
  body: ChatRequest,
): Promise<ChatResponse> {
  const base = apiBaseUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/v1/chat/sync`, {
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
    throw new Error(
      `Chat sync 失败：${res.status} ${typeof data === 'string' ? data : JSON.stringify(data)}`,
    );
  }
  return data as ChatResponse;
}

/** ask/追问后：判 continue | new_goal（意图模型；失败由调用方兜底） */
export async function postGoalContinuation(
  apiBaseUrl: string,
  body: GoalContinuationRequest,
): Promise<GoalContinuationResponse> {
  const base = apiBaseUrl.replace(/\/$/, '');
  const res = await fetch(`${base}/v1/chat/goal-continuation`, {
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
    throw new Error(
      `Goal continuation 失败：${res.status} ${
        typeof data === 'string' ? data : JSON.stringify(data)
      }`,
    );
  }
  return data as GoalContinuationResponse;
}

function summarizeDecision(decision: RuntimeDecision): string {
  if (decision.type === 'answer') return decision.markdown;
  if (decision.type === 'ask') return decision.question;
  if (decision.type === 'refuse') return decision.reason;
  if (decision.type === 'done') return decision.summary || '完成';
  if (decision.type === 'act')
    return decision.act.description || decision.act.action;
  if (decision.type === 'enrich') {
    return decision.reason || '补充查看页面结构';
  }
  return '';
}

/** 解析 UI Message Stream SSE */
async function readUiMessageSse(
  body: ReadableStream<Uint8Array>,
  onPart: (part: Record<string, unknown>) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const chunks = buffer.split(/\r?\n\r?\n/);
    buffer = chunks.pop() ?? '';

    for (const chunk of chunks) {
      const lines = chunk.split(/\r?\n/);
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (!dataLines.length) continue;
      const data = dataLines.join('\n');
      if (data === '[DONE]') return;
      try {
        const part = JSON.parse(data) as Record<string, unknown>;
        onPart(part);
      } catch {
        // 忽略心跳注释等
      }
    }
  }

  if (buffer.trim()) {
    const dataLines = buffer
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart());
    const data = dataLines.join('\n');
    if (data && data !== '[DONE]') {
      try {
        onPart(JSON.parse(data) as Record<string, unknown>);
      } catch {
        // ignore
      }
    }
  }
}
