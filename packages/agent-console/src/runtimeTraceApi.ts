/** Runtime Chat 运行日志 API */

export interface RuntimeTraceTurnListItem {
  id: string;
  platformId: string;
  sessionId: string;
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
}

export interface RuntimeTraceEvent {
  id: string;
  seq: number;
  kind: string;
  summary: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface RuntimeTraceTurnDetail extends RuntimeTraceTurnListItem {
  reply: string | null;
  events: RuntimeTraceEvent[];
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

export function getRuntimeTrace(platformId: string, turnId: string) {
  return request<RuntimeTraceTurnDetail>(
    'GET',
    `/v1/platforms/${encodeURIComponent(platformId)}/runtime/traces/${encodeURIComponent(turnId)}`,
  );
}
