/** Runtime Chat 运行日志 API（列表按任务聚合） */

export interface RuntimeTraceTurnListItem {
  id: string;
  platformId: string;
  sessionId: string;
  taskId: string | null;
  channel: string;
  message: string;
  engine: string | null;
  intent: string | null;
  decisionType: string | null;
  replyPreview: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  /** 同任务下 Chat 步数 */
  stepCount?: number;
}

export interface RuntimeTraceEvent {
  id: string;
  seq: number;
  kind: string;
  summary: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface RuntimeTraceStepDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  events: RuntimeTraceEvent[];
}

/** 任务详情：摘要 + 逐步 Chat */
export interface RuntimeTraceTurnDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  steps: RuntimeTraceStepDetail[];
  /** 兼容旧字段：无 steps 时可能仍带 events（不应再出现） */
  events?: RuntimeTraceEvent[];
}

async function request<T>(
  method: string,
  path: string,
): Promise<T> {
  const res = await fetch(path, { method });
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
    throw new Error(`${method} ${path} → ${res.status}: ${message}`);
  }
  return data as T;
}

export function listRuntimeTraces(
  platformId: string,
  params?: { sessionId?: string; limit?: number; offset?: number },
) {
  const q = new URLSearchParams();
  if (params?.sessionId) q.set('sessionId', params.sessionId);
  if (params?.limit != null) q.set('limit', String(params.limit));
  if (params?.offset != null) q.set('offset', String(params.offset));
  const qs = q.toString();
  return request<{ items: RuntimeTraceTurnListItem[]; total: number }>(
    'GET',
    `/v1/platforms/${encodeURIComponent(platformId)}/runtime/traces${
      qs ? `?${qs}` : ''
    }`,
  );
}

export function getRuntimeTrace(platformId: string, taskOrTurnId: string) {
  return request<RuntimeTraceTurnDetail>(
    'GET',
    `/v1/platforms/${encodeURIComponent(platformId)}/runtime/traces/${encodeURIComponent(taskOrTurnId)}`,
  );
}

/** 清空运行日志；传 sessionId 时只清该会话 */
export function clearRuntimeTraces(
  platformId: string,
  params?: { sessionId?: string },
) {
  const q = new URLSearchParams();
  if (params?.sessionId) q.set('sessionId', params.sessionId);
  const qs = q.toString();
  return request<{
    deletedTurns: number;
    deletedEvents: number;
    scope: string;
  }>(
    'DELETE',
    `/v1/platforms/${encodeURIComponent(platformId)}/runtime/traces${
      qs ? `?${qs}` : ''
    }`,
  );
}
