import type {
  ChatRequest,
  ChatResponse,
  ManifestFeature,
  PublishedManifest,
  RuntimeDecision,
} from '@athena/agent-protocol';

/**
 * 最小编排：规则匹配 Published Manifest（无 RAG/KG）。
 * 后续可在此接入 LLM tool/function。
 */
export function orchestrate(
  request: ChatRequest,
  published: PublishedManifest | null,
): ChatResponse {
  if (!published || published.features.length === 0) {
    return {
      decision: {
        type: 'refuse',
        reason: '当前平台尚无已发布 Manifest',
      },
      reply: '当前平台还没有已发布的操作剧本，请先在治理台发布后再试。',
    };
  }

  const enabled = published.features.filter((f) => f.enabled);
  const feature = pickFeature(request.message, enabled);

  if (!feature) {
    const names = enabled.map((f) => `「${f.title}」`).join('、');
    return {
      decision: {
        type: 'answer',
        markdown: `我可以协助：${names || '（暂无启用能力）'}`,
        relatedFeatureIds: enabled.map((f) => f.featureId),
      },
      reply: `我没识别到具体操作。当前可执行：${names || '无'}。你可以试试「帮我加入课程，班级码 XXX」。`,
    };
  }

  const args = extractArgs(request.message, feature);
  const missing = missingRequiredParams(feature, args);
  if (missing.length > 0) {
    const decision: RuntimeDecision = {
      type: 'ask',
      question: `请补充参数：${missing.join('、')}`,
      missingParams: missing,
    };
    return {
      decision,
      reply: `好的，准备执行「${feature.title}」。请告诉我${missing
        .map((p) => paramLabel(p))
        .join('、')}。`,
    };
  }

  const confirmRequired = feature.steps.some(
    (s) => s.sensitivity === 'confirm',
  );
  const forbid = feature.steps.some((s) => s.sensitivity === 'forbid');
  if (forbid) {
    return {
      decision: {
        type: 'refuse',
        reason: `能力 ${feature.featureId} 含禁止执行步骤`,
      },
      reply: `「${feature.title}」包含禁止自动执行的步骤，我无法代操作。`,
    };
  }

  const decision: RuntimeDecision = {
    type: 'execute',
    featureId: feature.featureId,
    args,
    steps: feature.steps,
    confirmRequired,
    confirmMessage: confirmRequired
      ? `即将按剧本执行「${feature.title}」，其中含需确认步骤，是否继续？`
      : undefined,
  };

  return {
    decision,
    reply: confirmRequired
      ? `已匹配「${feature.title}」。确认后我将演示并执行页面操作。`
      : `已匹配「${feature.title}」，开始执行。`,
  };
}

function pickFeature(
  message: string,
  features: ManifestFeature[],
): ManifestFeature | null {
  const text = message.toLowerCase();
  let best: { feature: ManifestFeature; score: number } | null = null;

  for (const feature of features) {
    let score = 0;
    const hay = `${feature.title} ${feature.description} ${feature.featureId}`.toLowerCase();
    for (const token of tokenize(hay)) {
      if (token.length >= 2 && text.includes(token)) score += 2;
    }
    // 中文场景补充：加入课程
    if (
      feature.featureId.includes('join') &&
      (text.includes('加入') || text.includes('加课') || text.includes('班级码'))
    ) {
      score += 5;
    }
    if (
      feature.featureId.includes('nav') &&
      (text.includes('打开') || text.includes('跳转') || text.includes('前往'))
    ) {
      score += 3;
    }
    if (
      feature.featureId.includes('search') &&
      (text.includes('搜索') || text.includes('查找'))
    ) {
      score += 3;
    }
    if (!best || score > best.score) {
      best = { feature, score };
    }
  }

  if (!best || best.score <= 0) return null;
  return best.feature;
}

function tokenize(text: string): string[] {
  return text
    .split(/[\s/_.\-，。、:：]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function extractArgs(
  message: string,
  feature: ManifestFeature,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const required = getRequiredParams(feature);

  if (required.includes('classCode')) {
    const match =
      message.match(/班级码\s*[:：]?\s*([A-Za-z0-9_-]+)/) ||
      message.match(/class(?:Code)?\s*[=:：]?\s*([A-Za-z0-9_-]+)/i) ||
      message.match(/(\d{4,})/);
    if (match?.[1]) args.classCode = match[1];
  }

  if (required.includes('query')) {
    const match = message.match(/搜索\s*[:：]?\s*(.+)$/);
    if (match?.[1]) args.query = match[1].trim();
  }

  if (required.includes('route') || required.includes('path')) {
    const match = message.match(/打开\s*([/\w-]+)/);
    if (match?.[1]) {
      args.route = match[1];
      args.path = match[1];
    }
  }

  return args;
}

function getRequiredParams(feature: ManifestFeature): string[] {
  const params = feature.parameters;
  if (
    params &&
    typeof params === 'object' &&
    Array.isArray((params as { required?: unknown }).required)
  ) {
    return (params as { required: string[] }).required;
  }
  return [];
}

function missingRequiredParams(
  feature: ManifestFeature,
  args: Record<string, unknown>,
): string[] {
  return getRequiredParams(feature).filter((key) => {
    const value = args[key];
    return value === undefined || value === null || String(value).trim() === '';
  });
}

function paramLabel(key: string) {
  if (key === 'classCode') return '班级码';
  if (key === 'query') return '搜索关键词';
  if (key === 'route' || key === 'path') return '页面路径';
  return key;
}
