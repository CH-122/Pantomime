import type {
  ConnectedPlatform,
  CreatePlatformInput,
  UpdatePlatformInput,
} from '@pantomime/agent-protocol';

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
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
        : typeof data === 'object' &&
            data &&
            'message' in data &&
            Array.isArray((data as { message: unknown }).message)
          ? (data as { message: string[] }).message.join(', ')
          : text || res.statusText;
    throw new Error(`${method} ${path} → ${res.status}: ${message}`);
  }
  return data as T;
}

export function listPlatforms() {
  return request<ConnectedPlatform[]>('GET', '/v1/platforms');
}

export function getPlatform(platformId: string) {
  return request<ConnectedPlatform>(
    'GET',
    `/v1/platforms/${encodeURIComponent(platformId)}/meta`,
  );
}

export function createPlatform(input: CreatePlatformInput) {
  return request<ConnectedPlatform>('POST', '/v1/platforms', input);
}

export function updatePlatform(platformId: string, input: UpdatePlatformInput) {
  return request<ConnectedPlatform>(
    'PUT',
    `/v1/platforms/${encodeURIComponent(platformId)}`,
    input,
  );
}

export function deletePlatform(platformId: string) {
  return request<{ ok: boolean }>(
    'DELETE',
    `/v1/platforms/${encodeURIComponent(platformId)}`,
  );
}
