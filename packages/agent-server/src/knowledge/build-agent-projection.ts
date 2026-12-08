import type {
  KnowledgeAgentProjection,
  KnowledgeGraphNode,
  KnowledgePlanResult,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';

const MAX_STEPS = 8;
const MAX_SNIPPETS = 4;
const MAX_QUOTE_CHARS = 280;
const MAX_FEATURES = 6;
const MAX_SUMMARY_CHARS = 120;
const MAX_PAGE_FEATURE_TITLES = 12;

/**
 * 将已发布包 + 试规划结果压成 Runtime 可读投影（体积受限）。
 * 图谱职责：① 页面路径导航 ② 告知该页大致有哪些功能。
 * 具体点哪个控件：仍看 snapshot。
 */
export function buildKnowledgeAgentProjection(
  pkg: PlatformKnowledgePackage,
  plan: KnowledgePlanResult,
  currentRoute?: string | null,
): KnowledgeAgentProjection | null {
  if (!plan.matched) return null;

  const byFeatureId = new Map(
    pkg.graph.nodes.map((n) => [n.featureId, n] as const),
  );
  const byNodeId = new Map(pkg.graph.nodes.map((n) => [n.id, n] as const));
  const matchedNode = byFeatureId.get(plan.matched.featureId);

  const routeHints = collectRouteHints(plan, matchedNode, byFeatureId);
  const onTargetRoute = routeHints.some((p) =>
    routesExactlyMatch(currentRoute, p),
  );
  const routeHintMatched =
    onTargetRoute ||
    routeHints.some((p) => routesLooselyMatch(currentRoute, p));

  const prereqTitles = plan.steps
    .filter((s) => s.kind === 'prerequisite')
    .map((s) => s.title);
  const relatedTitles = plan.steps
    .filter((s) => s.kind === 'related' || s.kind === 'module')
    .map((s) => s.title);

  const stepFeatureIds = new Set(plan.steps.map((s) => s.featureId));
  stepFeatureIds.add(plan.matched.featureId);

  const features: KnowledgeAgentProjection['features'] = [];
  for (const featureId of stepFeatureIds) {
    if (features.length >= MAX_FEATURES) break;
    const node = byFeatureId.get(featureId);
    const step = plan.steps.find((s) => s.featureId === featureId);
    const isMatched = featureId === plan.matched.featureId;
    features.push({
      featureId,
      title: node?.title ?? step?.title ?? featureId,
      // 短摘要即可；长「支持搜索、筛选、加入…」清单改由 pageFeatureTitles 表达
      summary: clipSummary(shortCapabilitySummary(node?.summary ?? step?.summary)),
      prerequisites: isMatched ? prereqTitles.slice(0, 4) : [],
      related: isMatched ? relatedTitles.slice(0, 4) : [],
    });
  }

  const pageNode = resolvePageNode({
    plan,
    matchedNode,
    byFeatureId,
    currentRoute,
  });
  const pageFeatureTitles = collectPageFeatureTitles(
    pkg,
    pageNode,
    byNodeId,
  );

  const entryHints = buildEntryHints({
    plan,
    byFeatureId,
    onTargetRoute,
    matchedFeatureId: plan.matched.featureId,
    matchedTitle: plan.matched.title,
  });

  const steps = plan.steps.slice(0, MAX_STEPS).map((s) => ({
    order: s.order,
    kind: s.kind,
    featureId: s.featureId,
    title: s.title,
    note: rewriteRuntimeNote(s.kind, s.note, onTargetRoute),
  }));

  return {
    platformId: pkg.platformId,
    version: pkg.version,
    planIntent: plan.intent,
    matchedFeatureId: plan.matched.featureId,
    matchedTitle: plan.matched.title,
    onTargetRoute,
    routeHintMatched,
    targetControlHint: plan.matched.title,
    pageFeatureTitles:
      pageFeatureTitles.length > 0 ? pageFeatureTitles : undefined,
    features,
    entryHints,
    steps,
    answerSnippets: pickAnswerSnippets(pkg, matchedNode, plan.matched.featureId),
    warnings: plan.warnings.slice(0, 6),
  };
}

function buildEntryHints(options: {
  plan: KnowledgePlanResult;
  byFeatureId: Map<string, KnowledgeGraphNode>;
  onTargetRoute: boolean;
  matchedFeatureId: string;
  matchedTitle: string;
}): KnowledgeAgentProjection['entryHints'] {
  const {
    plan,
    byFeatureId,
    onTargetRoute,
    matchedFeatureId,
    matchedTitle,
  } = options;
  const out: KnowledgeAgentProjection['entryHints'] = [];

  // 已在目标页：导航完成，不再塞页内 Feature 当「再打开某页」
  if (onTargetRoute) {
    return out;
  }

  for (const step of plan.steps) {
    if (step.kind !== 'entry' && step.kind !== 'module') continue;
    const node = byFeatureId.get(step.featureId);
    if (node?.kind === 'feature' && !firstHintedPath(node)) continue;

    const pathFromNode = firstHintedPath(node);
    const pathFromNote = extractPathFromNote(step.note);
    const routePath =
      pathFromNode ??
      pathFromNote ??
      plan.pageMentions.find((m) => m.hintedPath)?.hintedPath;
    out.push({
      featureId: step.featureId,
      label: step.title,
      routePath,
      verified: false,
    });
    if (out.length >= 5) break;
  }

  if (out.length === 0) {
    const pagePath =
      plan.pageMentions.find((m) => m.hintedPath)?.hintedPath ??
      firstHintedPath(byFeatureId.get(matchedFeatureId));
    if (pagePath) {
      out.push({
        featureId: matchedFeatureId,
        label: matchedTitle,
        routePath: pagePath,
        verified: false,
      });
    }
  }

  return out;
}

function resolvePageNode(options: {
  plan: KnowledgePlanResult;
  matchedNode?: KnowledgeGraphNode;
  byFeatureId: Map<string, KnowledgeGraphNode>;
  currentRoute?: string | null;
}): KnowledgeGraphNode | undefined {
  const { plan, matchedNode, byFeatureId, currentRoute } = options;
  if (matchedNode?.kind === 'page') return matchedNode;

  for (const step of plan.steps) {
    const node = byFeatureId.get(step.featureId);
    if (node?.kind === 'page') {
      const path = firstHintedPath(node);
      if (!currentRoute || !path || routesLooselyMatch(currentRoute, path)) {
        return node;
      }
    }
  }

  for (const node of byFeatureId.values()) {
    if (node.kind !== 'page') continue;
    const path = firstHintedPath(node);
    if (path && routesExactlyMatch(currentRoute, path)) return node;
  }

  return undefined;
}

function collectPageFeatureTitles(
  pkg: PlatformKnowledgePackage,
  pageNode: KnowledgeGraphNode | undefined,
  byNodeId: Map<string, KnowledgeGraphNode>,
): string[] {
  if (!pageNode) return [];
  const titles: string[] = [];
  const seen = new Set<string>();
  for (const edge of pkg.graph.edges) {
    if (edge.rel !== 'contains' || edge.from !== pageNode.id) continue;
    const child = byNodeId.get(edge.to);
    if (!child || child.kind !== 'feature') continue;
    const title = child.title.trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    titles.push(title);
    if (titles.length >= MAX_PAGE_FEATURE_TITLES) break;
  }
  return titles;
}

/** 去掉「支持 A、B、C」式功能袋，避免搜索/加入挤在同一句里带偏选点 */
function shortCapabilitySummary(summary?: string): string | undefined {
  const text = summary?.trim();
  if (!text) return undefined;
  // 截到第一个「支持/包含」清单前，保留职责句
  const cut = text.search(/[，,。；;]?\s*(支持|包含|可进行)/);
  if (cut > 8) return text.slice(0, cut).replace(/[，,；;]\s*$/, '');
  return text;
}

function collectRouteHints(
  plan: KnowledgePlanResult,
  matchedNode: KnowledgeGraphNode | undefined,
  byFeatureId: Map<string, KnowledgeGraphNode>,
): string[] {
  const out: string[] = [];
  function push(path?: string): void {
    const p = path?.trim();
    if (!p || out.includes(p)) return;
    out.push(p);
  }
  push(firstHintedPath(matchedNode));
  for (const step of plan.steps) {
    push(firstHintedPath(byFeatureId.get(step.featureId)));
    push(extractPathFromNote(step.note));
  }
  for (const m of plan.pageMentions) {
    push(m.hintedPath);
  }
  return out;
}

function firstHintedPath(node?: KnowledgeGraphNode): string | undefined {
  return node?.routes
    ?.map((r) => r.hintedPath?.trim())
    .find((p) => Boolean(p));
}

function extractPathFromNote(note?: string): string | undefined {
  if (!note) return undefined;
  const m = note.match(/\/[\w\-./]+/);
  return m?.[0];
}

function rewriteRuntimeNote(
  kind: KnowledgePlanResult['steps'][number]['kind'],
  note: string | undefined,
  onTargetRoute: boolean,
): string | undefined {
  if (kind === 'action') {
    return onTargetRoute
      ? '已在目标页：对照 pageFeatureTitles 知道页内有啥；用 snapshot 找名称接近目标的按钮/链接；勿用搜索框冒充入口'
      : '先按 entryHints 到相关页面，再用 snapshot 找控件';
  }
  if (kind === 'entry' || kind === 'module') {
    if (onTargetRoute) return '导航已完成（当前已在目标页）';
  }
  if (!note) return undefined;
  return note.replace(/（干跑，不执行页面操作）/g, '').trim() || undefined;
}

function clipSummary(summary?: string): string | undefined {
  const text = summary?.trim();
  if (!text) return undefined;
  if (text.length <= MAX_SUMMARY_CHARS) return text;
  return `${text.slice(0, MAX_SUMMARY_CHARS)}…`;
}

function pickAnswerSnippets(
  pkg: PlatformKnowledgePackage,
  matchedNode: KnowledgeGraphNode | undefined,
  matchedFeatureId: string,
): KnowledgeAgentProjection['answerSnippets'] {
  const out: KnowledgeAgentProjection['answerSnippets'] = [];
  const seen = new Set<string>();

  function push(chunkId: string, quote: string, featureId?: string): void {
    if (out.length >= MAX_SNIPPETS || seen.has(chunkId)) return;
    const text = quote.trim();
    if (!text) return;
    seen.add(chunkId);
    out.push({
      featureId,
      chunkId,
      quote:
        text.length > MAX_QUOTE_CHARS
          ? `${text.slice(0, MAX_QUOTE_CHARS)}…`
          : text,
    });
  }

  for (const ev of matchedNode?.evidence ?? []) {
    push(ev.chunkId, ev.quote, matchedFeatureId);
  }

  if (out.length < MAX_SNIPPETS && matchedNode) {
    const titleKey = compactKey(matchedNode.title);
    for (const chunk of pkg.chunks) {
      if (out.length >= MAX_SNIPPETS) break;
      if (!titleKey || !compactKey(chunk.text).includes(titleKey)) continue;
      push(chunk.id, chunk.text.slice(0, MAX_QUOTE_CHARS), matchedFeatureId);
    }
  }

  return out;
}

function routesExactlyMatch(
  current?: string | null,
  hinted?: string | null,
): boolean {
  const a = normalizeRoute(current);
  const b = normalizeRoute(hinted);
  if (!a || !b) return false;
  return a === b;
}

function routesLooselyMatch(
  current?: string | null,
  hinted?: string | null,
): boolean {
  const a = normalizeRoute(current);
  const b = normalizeRoute(hinted);
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function extractSpaHashRoute(hash: string): string | null {
  if (hash.startsWith('#/')) return hash.slice(1);
  if (hash.startsWith('#!/')) return hash.slice(2);
  return null;
}

function normalizeRoute(route?: string | null): string {
  const raw = route?.trim();
  if (!raw) return '';
  try {
    if (raw.includes('://')) {
      const u = new URL(raw);
      const hashRoute = extractSpaHashRoute(u.hash);
      const target = hashRoute ?? u.pathname;
      const pathOnly = target.split('?')[0]?.split('#')[0] ?? '';
      if (!pathOnly) return '/';
      const withLeading = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
      return withLeading.replace(/\/+$/, '') || '/';
    }
  } catch {
    /* ignore */
  }
  const hashIdx = raw.indexOf('#');
  if (hashIdx >= 0) {
    const hashRoute = extractSpaHashRoute(raw.slice(hashIdx));
    if (hashRoute) {
      const pathOnly = hashRoute.split('?')[0]?.split('#')[0] ?? '';
      return pathOnly.replace(/\/+$/, '') || '/';
    }
  }
  const path = raw.split('?')[0]?.split('#')[0] ?? '';
  if (!path) return '';
  const withLeading = path.startsWith('/') ? path : `/${path}`;
  return withLeading.replace(/\/+$/, '') || '/';
}

function compactKey(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase();
}
