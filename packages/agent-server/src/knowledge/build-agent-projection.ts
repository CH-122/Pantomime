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

/**
 * 将已发布包 + 试规划结果压成 Runtime 可读投影（体积受限）。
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
  const matchedNode = byFeatureId.get(plan.matched.featureId);

  const routeHints = collectRouteHints(plan, matchedNode, byFeatureId);
  const onTargetRoute = routeHints.some((p) =>
    routesLooselyMatch(currentRoute, p),
  );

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
    features.push({
      featureId,
      title: node?.title ?? step?.title ?? featureId,
      summary: node?.summary ?? step?.summary,
      prerequisites:
        featureId === plan.matched.featureId ? prereqTitles.slice(0, 4) : [],
      related:
        featureId === plan.matched.featureId ? relatedTitles.slice(0, 4) : [],
    });
  }

  const entryHints: KnowledgeAgentProjection['entryHints'] = [];
  for (const step of plan.steps) {
    if (step.kind !== 'entry' && step.kind !== 'action') continue;
    const node = byFeatureId.get(step.featureId);
    const pathFromNode = firstHintedPath(node);
    const pathFromNote = extractPathFromNote(step.note);
    const routePath =
      pathFromNode ??
      pathFromNote ??
      plan.pageMentions.find((m) => m.hintedPath)?.hintedPath;
    entryHints.push({
      featureId: step.featureId,
      label: step.title,
      routePath,
      verified: false,
    });
    if (entryHints.length >= 5) break;
  }
  if (entryHints.length === 0 && routeHints[0]) {
    entryHints.push({
      featureId: plan.matched.featureId,
      label: plan.matched.title,
      routePath: routeHints[0],
      verified: false,
    });
  }

  const steps = plan.steps.slice(0, MAX_STEPS).map((s) => ({
    order: s.order,
    kind: s.kind,
    featureId: s.featureId,
    title: s.title,
    note: rewriteRuntimeNote(s.kind, s.note),
  }));

  return {
    platformId: pkg.platformId,
    version: pkg.version,
    planIntent: plan.intent,
    matchedFeatureId: plan.matched.featureId,
    matchedTitle: plan.matched.title,
    onTargetRoute,
    features,
    entryHints,
    steps,
    answerSnippets: pickAnswerSnippets(pkg, matchedNode, plan.matched.featureId),
    warnings: plan.warnings.slice(0, 6),
  };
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
  note?: string,
): string | undefined {
  if (kind === 'action') {
    return '目标能力：到达相关页后用 snapshot 找控件执行';
  }
  if (!note) return undefined;
  return note.replace(/（干跑，不执行页面操作）/g, '').trim() || undefined;
}

function pickAnswerSnippets(
  pkg: PlatformKnowledgePackage,
  matchedNode: KnowledgeGraphNode | undefined,
  matchedFeatureId: string,
): KnowledgeAgentProjection['answerSnippets'] {
  const chunkById = new Map(pkg.chunks.map((c) => [c.id, c] as const));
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

function routesLooselyMatch(
  current?: string | null,
  hinted?: string | null,
): boolean {
  const a = normalizeRoute(current);
  const b = normalizeRoute(hinted);
  if (!a || !b) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function normalizeRoute(route?: string | null): string {
  if (!route) return '';
  try {
    if (route.includes('://')) {
      return new URL(route).pathname.replace(/\/+$/, '') || '/';
    }
  } catch {
    /* ignore */
  }
  const path = route.split('?')[0]?.split('#')[0] ?? '';
  return path.replace(/\/+$/, '') || '/';
}

function compactKey(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase();
}
