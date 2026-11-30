import type {
  FullDraft,
  PublishedManifest,
  ManifestFeature,
} from '@pantomime/agent-protocol';

/** 调用治理 API；失败时抛出中文错误信息 */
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
      Array.isArray((data as { message: unknown }).message)
        ? (data as { message: string[] }).message.join(', ')
        : typeof data === 'object' &&
            data &&
            'message' in data &&
            typeof (data as { message: unknown }).message === 'string'
          ? (data as { message: string }).message
          : text || res.statusText;
    throw new Error(`${method} ${path} → ${res.status}: ${message}`);
  }
  return data as T;
}

export function listDrafts(platformId: string) {
  return request<FullDraft[]>('GET', `/v1/platforms/${platformId}/drafts`);
}

export function getDraft(platformId: string, draftId: string) {
  return request<FullDraft>(
    'GET',
    `/v1/platforms/${platformId}/drafts/${draftId}`,
  );
}

export function saveDraft(platformId: string, draft: FullDraft) {
  return request<{ ok: boolean; draftId: string }>(
    'PUT',
    `/v1/platforms/${platformId}/drafts/${draft.draftId}`,
    draft,
  );
}

export function createDraft(platformId: string, draft: FullDraft) {
  return request<{ ok: boolean; draftId: string }>(
    'POST',
    `/v1/platforms/${platformId}/drafts`,
    draft,
  );
}

export function publishDraft(
  platformId: string,
  draftId: string,
  publishedBy = 'agent-console',
) {
  return request<PublishedManifest>(
    'POST',
    `/v1/platforms/${platformId}/drafts/${draftId}/publish`,
    { publishedBy },
  );
}

/** 保存草稿并立即发布 */
export function saveAndPublishDraft(
  platformId: string,
  draft: FullDraft,
  publishedBy = 'agent-console',
) {
  return request<PublishedManifest>(
    'POST',
    `/v1/platforms/${platformId}/drafts/${draft.draftId}/save-and-publish`,
    { ...draft, publishedBy },
  );
}

export function getPublished(platformId: string) {
  return request<PublishedManifest>(
    'GET',
    `/v1/platforms/${platformId}/published`,
  );
}

/** 本地调试：直接覆盖最新已发布（不升版本） */
export function putPublished(
  platformId: string,
  features: ManifestFeature[],
  publishedBy = 'local-edit',
) {
  return request<PublishedManifest>(
    'PUT',
    `/v1/platforms/${platformId}/published`,
    { features, publishedBy },
  );
}

/** 生成「加入课程」示例草稿 */
export function createJoinCourseDraft(platformId: string): FullDraft {
  const feature: ManifestFeature = {
    featureId: 'course.join_by_code',
    title: '加入课程',
    description: '通过班级码加入课程',
    parameters: {
      type: 'object',
      properties: { classCode: { type: 'string' } },
      required: ['classCode'],
    },
    enabled: true,
    source: 'human',
    steps: [
      {
        stepId: 's1',
        action: 'navigate',
        route: '/workbench/index/school',
        sensitivity: 'none',
      },
      {
        stepId: 's2',
        action: 'click',
        anchor: 'join-course-btn',
        sensitivity: 'none',
      },
      {
        stepId: 's3',
        action: 'fill',
        anchor: 'join-course-code-input',
        paramBinding: 'classCode',
        sensitivity: 'none',
      },
      {
        stepId: 's4',
        action: 'click',
        anchor: 'join-course-submit',
        sensitivity: 'confirm',
      },
    ],
  };

  return {
    platformId,
    draftId: `draft-${Date.now()}`,
    scanId: 'manual-console',
    createdAt: new Date().toISOString(),
    features: [feature],
  };
}
