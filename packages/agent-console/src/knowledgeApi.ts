import type {
  KnowledgeDocumentMeta,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgePriority,
  KnowledgeReviewStatus,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  init?: RequestInit,
): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const res = await fetch(path, {
    method,
    headers: isForm || body === undefined
      ? undefined
      : { 'content-type': 'application/json' },
    body: isForm
      ? (body as FormData)
      : body !== undefined
        ? JSON.stringify(body)
        : undefined,
    ...init,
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

function base(platformId: string) {
  return `/v1/platforms/${platformId}/knowledge`;
}

export function listKnowledgeDocuments(platformId: string) {
  return request<KnowledgeDocumentMeta[]>('GET', `${base(platformId)}/documents`);
}

export function getKnowledgeDocument(platformId: string, documentId: string) {
  return request<KnowledgeDocumentMeta & { parsedText?: string }>(
    'GET',
    `${base(platformId)}/documents/${documentId}`,
  );
}

export function uploadKnowledgeDocument(platformId: string, file: File) {
  const form = new FormData();
  form.append('file', file);
  return request<KnowledgeDocumentMeta>(
    'POST',
    `${base(platformId)}/documents`,
    form,
  );
}

export function reprocessKnowledgeDocument(
  platformId: string,
  documentId: string,
) {
  return request<KnowledgeDocumentMeta>(
    'POST',
    `${base(platformId)}/documents/${documentId}/reprocess`,
  );
}

export function deleteKnowledgeDocument(
  platformId: string,
  documentId: string,
) {
  return request<{ ok: boolean }>(
    'DELETE',
    `${base(platformId)}/documents/${documentId}`,
  );
}

export function getKnowledgeDraft(platformId: string) {
  return request<KnowledgeGraphDraft | null>(
    'GET',
    `${base(platformId)}/draft`,
  );
}

export function reviewKnowledgeItems(
  platformId: string,
  updates: Array<{
    kind: 'node' | 'edge' | 'mention';
    id: string;
    reviewStatus: KnowledgeReviewStatus;
    title?: string;
    summary?: string;
    rel?: KnowledgeGraphEdge['rel'];
  }>,
) {
  return request<KnowledgeGraphDraft>('POST', `${base(platformId)}/review`, {
    updates,
  });
}

export function batchReviewKnowledge(
  platformId: string,
  priority: KnowledgePriority,
  reviewStatus: KnowledgeReviewStatus,
  includeMentions = false,
) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/review/batch`,
    { priority, reviewStatus, includeMentions },
  );
}

export function publishKnowledge(
  platformId: string,
  publishedBy = 'agent-console',
) {
  return request<PlatformKnowledgePackage>(
    'POST',
    `${base(platformId)}/publish`,
    { publishedBy },
  );
}

export function getPublishedKnowledge(platformId: string) {
  return request<PlatformKnowledgePackage | null>(
    'GET',
    `${base(platformId)}/published`,
  );
}
