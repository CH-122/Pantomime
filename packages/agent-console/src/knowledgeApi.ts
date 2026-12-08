import type {
  DocumentExtractImpact,
  KnowledgeDocumentMeta,
  KnowledgeDocumentRole,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgePlanResult,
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
    headers:
      isForm || body === undefined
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
  return request<KnowledgeDocumentMeta[]>(
    'GET',
    `${base(platformId)}/documents`,
  );
}

export interface KnowledgeDocumentDetail extends KnowledgeDocumentMeta {
  parsedText?: string;
  /** 预览面板用：与 meta.sourceKind（知识来源）不同 */
  previewKind: 'text' | 'pdf' | 'binary';
  sourceText?: string;
}

export function getKnowledgeDocument(platformId: string, documentId: string) {
  return request<KnowledgeDocumentDetail>(
    'GET',
    `${base(platformId)}/documents/${documentId}`,
  );
}

export function getKnowledgeDocumentImpact(
  platformId: string,
  documentId: string,
) {
  return request<DocumentExtractImpact>(
    'GET',
    `${base(platformId)}/documents/${documentId}/impact`,
  );
}

export function knowledgeDocumentFileUrl(
  platformId: string,
  documentId: string,
) {
  return `${base(platformId)}/documents/${documentId}/file`;
}

export function uploadKnowledgeDocument(
  platformId: string,
  file: File,
  documentRole: KnowledgeDocumentRole = 'requirement',
  extractHint?: string,
) {
  const form = new FormData();
  form.append('file', file);
  form.append('documentRole', documentRole);
  const hint = extractHint?.trim();
  if (hint) form.append('extractHint', hint);
  return request<KnowledgeDocumentMeta>(
    'POST',
    `${base(platformId)}/documents`,
    form,
  );
}

export function patchKnowledgeDocument(
  platformId: string,
  documentId: string,
  patch: { documentRole?: KnowledgeDocumentRole; extractHint?: string | null },
) {
  return request<KnowledgeDocumentMeta>(
    'PATCH',
    `${base(platformId)}/documents/${documentId}`,
    patch,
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

export function createKnowledgeDraftNode(
  platformId: string,
  body: {
    kind: 'module' | 'page' | 'feature';
    title: string;
    summary?: string;
    parentId?: string;
    hintedPath?: string;
  },
) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/nodes`,
    body,
  );
}

export function patchKnowledgeDraftNode(
  platformId: string,
  nodeId: string,
  body: {
    title?: string;
    summary?: string | null;
    hintedPath?: string | null;
    parentId?: string | null;
  },
) {
  return request<KnowledgeGraphDraft>(
    'PATCH',
    `${base(platformId)}/draft/nodes/${encodeURIComponent(nodeId)}`,
    body,
  );
}

export function deleteKnowledgeDraftNode(platformId: string, nodeId: string) {
  return request<KnowledgeGraphDraft>(
    'DELETE',
    `${base(platformId)}/draft/nodes/${encodeURIComponent(nodeId)}`,
  );
}

export function createKnowledgeDraftEdge(
  platformId: string,
  body: {
    from: string;
    to: string;
    rel: KnowledgeGraphEdge['rel'];
  },
) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/edges`,
    body,
  );
}

export function deleteKnowledgeDraftEdge(platformId: string, edgeId: string) {
  return request<KnowledgeGraphDraft>(
    'DELETE',
    `${base(platformId)}/draft/edges/${encodeURIComponent(edgeId)}`,
  );
}

export function consolidateKnowledgeDraft(platformId: string) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/consolidate`,
  );
}

export function sanitizeKnowledgeDraft(platformId: string) {
  return request<KnowledgeGraphDraft | null>(
    'POST',
    `${base(platformId)}/draft/sanitize`,
  );
}

/** 保留 keepNodeId，把 absorbNodeIds 并进去并重映射关系 */
export function mergeKnowledgeNodes(
  platformId: string,
  keepNodeId: string,
  absorbNodeIds: string[],
) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/merge-nodes`,
    { keepNodeId, absorbNodeIds },
  );
}

export function planKnowledge(platformId: string, message: string) {
  return request<KnowledgePlanResult>('POST', `${base(platformId)}/plan`, {
    message,
  });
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

export function agentReviewKnowledge(platformId: string) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/agent-review`,
  );
}

export function trustNonP0Knowledge(platformId: string) {
  return request<KnowledgeGraphDraft>(
    'POST',
    `${base(platformId)}/draft/trust-non-p0`,
  );
}

export interface KnowledgePublishExceptions {
  blockingCount: number;
  nodes: Array<{ id: string; title: string; reason: string }>;
  edges: Array<{ id: string; reason: string }>;
}

export function getKnowledgePublishExceptions(platformId: string) {
  return request<KnowledgePublishExceptions>(
    'GET',
    `${base(platformId)}/draft/exceptions`,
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
