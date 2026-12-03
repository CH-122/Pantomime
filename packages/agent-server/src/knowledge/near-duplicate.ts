import type {
  KnowledgeEvidence,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgePageMention,
  KnowledgeRouteHint,
} from '@pantomime/agent-protocol';
import { derivePriority } from './priority';

export interface ExtractBundleLike {
  graph: {
    nodes: KnowledgeGraphFeatureNode[];
    edges: KnowledgeGraphEdge[];
  };
  pageMentions: KnowledgePageMention[];
}

/**
 * 近重复功能归并（方案 A）：
 * - 标题规范化相同 / 强包含 / 双字 Jaccard≥阈值 → 同簇
 * - 无摘要冲突：并入主节点（已接受优先锁定文案）
 * - 有摘要冲突：不合并，双方标 P0，摘要加「疑似重复」提示
 */
export function consolidateNearDuplicates<T extends ExtractBundleLike>(
  bundle: T,
): T {
  const nodes = bundle.graph.nodes.map((n) => ({
    ...n,
    sourceDocumentIds: [...n.sourceDocumentIds],
    evidence: n.evidence ? [...n.evidence] : undefined,
  }));
  if (nodes.length <= 1) return bundle;

  const clusters = clusterNodes(nodes);
  const kept: KnowledgeGraphFeatureNode[] = [];
  const idRemap = new Map<string, string>();

  for (const cluster of clusters) {
    if (cluster.length === 1) {
      kept.push(cluster[0]);
      continue;
    }

    const { merged, remnant, remap } = reduceCluster(cluster);
    kept.push(merged);
    for (const r of remnant) kept.push(r);
    for (const [from, to] of remap) idRemap.set(from, to);
  }

  const edges = remapAndDedupeEdges(bundle.graph.edges, idRemap);
  return {
    ...bundle,
    graph: { nodes: kept, edges },
  };
}

function reduceCluster(cluster: KnowledgeGraphFeatureNode[]): {
  merged: KnowledgeGraphFeatureNode;
  remnant: KnowledgeGraphFeatureNode[];
  remap: Array<[string, string]>;
} {
  const canonical = pickCanonical(cluster);
  const remnant: KnowledgeGraphFeatureNode[] = [];
  const remap: Array<[string, string]> = [];
  let merged: KnowledgeGraphFeatureNode = { ...canonical };

  for (const node of cluster) {
    if (node.id === canonical.id) continue;

    const architectureAlias = isArchitectureProductAliasPair(
      merged.title,
      node.title,
    );

    // 壳层↔产品名：强制并入，摘要差异不挡合并（产品名作主）
    if (
      !architectureAlias &&
      summariesConflict(merged.summary, node.summary)
    ) {
      remnant.push(markDuplicateConflict(node, merged.title));
      if (merged.reviewStatus !== 'accepted') {
        merged = markDuplicateConflict(merged, node.title);
      } else {
        // 已接受主节点保持文案，仅抬到 P0 提示存在冲突候选
        merged = {
          ...merged,
          priority: 'P0',
          summary: ensureConflictNote(merged.summary, node.title),
        };
      }
      continue;
    }

    merged = absorbNode(merged, node);
    remap.push([node.id, merged.id]);
  }

  return { merged, remnant, remap };
}

function absorbNode(
  canonical: KnowledgeGraphFeatureNode,
  incoming: KnowledgeGraphFeatureNode,
): KnowledgeGraphFeatureNode {
  const acceptedLock = canonical.reviewStatus === 'accepted';
  const evidence = mergeEvidence(canonical.evidence, incoming.evidence);
  const sourceDocumentIds = uniq([
    ...canonical.sourceDocumentIds,
    ...incoming.sourceDocumentIds,
  ]);
  const confidence = Math.max(canonical.confidence, incoming.confidence);

  // 别名记一笔，避免信息丢光
  const aliasNote =
    normalizeTitleKey(incoming.title) !== normalizeTitleKey(canonical.title)
      ? `亦称「${incoming.title}」`
      : '';

  const routes = mergeRoutesByHintedPath(canonical.routes, incoming.routes);
  const kind = canonical.kind ?? incoming.kind ?? 'feature';

  if (acceptedLock) {
    return {
      ...canonical,
      kind,
      confidence,
      priority: derivePriority({ confidence }),
      sourceDocumentIds,
      evidence,
      routes,
      summary: appendNote(canonical.summary, aliasNote),
      // 已接受不因换说法打回 pending
      reviewStatus: 'accepted',
    };
  }

  const preferIncomingSummary =
    (incoming.summary?.length ?? 0) > (canonical.summary?.length ?? 0);
  return {
    ...canonical,
    kind,
    title: preferMoreSpecificTitle(canonical.title, incoming.title),
    summary: appendNote(
      preferIncomingSummary
        ? incoming.summary || canonical.summary
        : canonical.summary || incoming.summary,
      aliasNote,
    ),
    confidence,
    priority: derivePriority({ confidence }),
    reviewStatus: 'pending',
    sourceDocumentIds,
    evidence,
    routes,
  };
}

function mergeRoutesByHintedPath(
  a?: KnowledgeRouteHint[],
  b?: KnowledgeRouteHint[],
): KnowledgeRouteHint[] | undefined {
  const all = [...(a ?? []), ...(b ?? [])];
  if (all.length === 0) return a ?? b;
  const byPath = new Map<string, KnowledgeRouteHint>();
  for (const r of all) {
    const key = r.hintedPath.trim();
    if (!key) continue;
    const prev = byPath.get(key);
    if (!prev) {
      byPath.set(key, { ...r });
      continue;
    }
    byPath.set(key, {
      ...prev,
      sourceDocumentIds: uniq([
        ...(prev.sourceDocumentIds ?? []),
        ...(r.sourceDocumentIds ?? []),
      ]),
      quote: prev.quote || r.quote,
    });
  }
  const merged = [...byPath.values()];
  return merged.length > 0 ? merged : undefined;
}

function markDuplicateConflict(
  node: KnowledgeGraphFeatureNode,
  otherTitle: string,
): KnowledgeGraphFeatureNode {
  return {
    ...node,
    priority: 'P0',
    reviewStatus:
      node.reviewStatus === 'accepted' ? 'accepted' : 'pending',
    summary: ensureConflictNote(node.summary, otherTitle),
  };
}

function ensureConflictNote(
  summary: string | undefined,
  otherTitle: string,
): string {
  const note = `【疑似重复: ${otherTitle}】`;
  const base = (summary || '').trim();
  if (base.includes('【疑似重复:')) return base;
  return base ? `${note} ${base}` : note;
}

function appendNote(
  summary: string | undefined,
  note: string,
): string | undefined {
  if (!note) return summary;
  const base = (summary || '').trim();
  if (base.includes(note)) return base || undefined;
  return base ? `${base}（${note}）` : `（${note}）`;
}

function preferMoreSpecificTitle(a: string, b: string): string {
  const aArch = isArchitectureTitle(a);
  const bArch = isArchitectureTitle(b);
  // 产品名优先于壳层/导航等实现说法
  if (aArch && !bArch) return b;
  if (bArch && !aArch) return a;

  const na = normalizeTitleKey(a);
  const nb = normalizeTitleKey(b);
  if (nb.includes(na) && nb.length > na.length) return b;
  if (na.includes(nb) && na.length > nb.length) return a;
  return a.length >= b.length ? a : b;
}

function pickCanonical(
  cluster: KnowledgeGraphFeatureNode[],
): KnowledgeGraphFeatureNode {
  return [...cluster].sort((a, b) => scoreCanonical(b) - scoreCanonical(a))[0];
}

function scoreCanonical(n: KnowledgeGraphFeatureNode): number {
  return (
    (n.reviewStatus === 'accepted' ? 100 : 0) +
    (n.reviewStatus === 'rejected' ? -50 : 0) +
    // 用户可感知名称优先于壳层/布局等实现隐喻
    (isArchitectureTitle(n.title) ? -40 : 8) +
    n.confidence * 10 +
    (n.evidence?.length ?? 0) * 2 +
    (n.sourceDocumentIds.length ?? 0) +
    Math.min(normalizeTitleKey(n.title).length, 20) * 0.05
  );
}

function clusterNodes(
  nodes: KnowledgeGraphFeatureNode[],
): KnowledgeGraphFeatureNode[][] {
  const parent = nodes.map((_, i) => i);
  function find(i: number): number {
    if (parent[i] !== i) parent[i] = find(parent[i]);
    return parent[i];
  }
  function union(i: number, j: number) {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[rj] = ri;
  }

  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      if ((nodes[i].kind ?? 'feature') !== (nodes[j].kind ?? 'feature')) {
        continue;
      }
      if (isNearDuplicateTitle(nodes[i].title, nodes[j].title)) {
        union(i, j);
      }
    }
  }

  const groups = new Map<number, KnowledgeGraphFeatureNode[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r)!.push(nodes[i]);
  }
  return [...groups.values()];
}

export function isNearDuplicateTitle(a: string, b: string): boolean {
  const na = normalizeTitleKey(a);
  const nb = normalizeTitleKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  // 实现隐喻 ↔ 用户可感知名：剥掉架构词后比核心，普通 Jaccard 常对不上
  if (isArchitectureProductAliasPair(a, b)) return true;

  const [shorter, longer] =
    na.length <= nb.length ? [na, nb] : [nb, na];
  if (longer.includes(shorter)) {
    if (shorter.length >= 4) return true;
    if (shorter.length >= 2 && shorter.length / longer.length >= 0.55) {
      return true;
    }
  }

  return jaccardBigrams(na, nb) >= 0.72;
}

/** 壳层 / 布局 / shell 等实现隐喻标记（与具体业务域无关） */
const ARCHITECTURE_TOKEN_RE =
  /壳层|外壳|布局框架|导航容器|页面骨架|与导航|主导航|layout\s*shell|wrapper/gi;

export function isArchitectureTitle(title: string): boolean {
  ARCHITECTURE_TOKEN_RE.lastIndex = 0;
  return ARCHITECTURE_TOKEN_RE.test(title);
}

function stripArchitectureTokens(title: string): string {
  return normalizeTitleKey(title.replace(ARCHITECTURE_TOKEN_RE, ''));
}

/**
 * 一侧带实现隐喻、一侧为普通功能名，且剥掉架构词后的核心被对方标题包含
 * （或核心高度相似）→ 视为同一功能的不同叫法。
 */
export function isArchitectureProductAliasPair(
  a: string,
  b: string,
): boolean {
  const aArch = isArchitectureTitle(a);
  const bArch = isArchitectureTitle(b);
  if (aArch === bArch) return false;

  const archTitle = aArch ? a : b;
  const productTitle = aArch ? b : a;
  const core = stripArchitectureTokens(archTitle);
  if (core.length < 2) return false;

  const productKey = normalizeTitleKey(productTitle);
  if (!productKey) return false;
  if (productKey.includes(core) && core.length / productKey.length >= 0.35) {
    return true;
  }
  return jaccardBigrams(core, productKey) >= 0.55;
}

export function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\u3000\-_/|｜、，,。:：;；·•【】\[\]「」"'“”]+/g, '')
    .replace(/的/g, '')
    .trim();
}

function summariesConflict(a?: string, b?: string): boolean {
  const sa = (a || '').trim();
  const sb = (b || '').trim();
  if (!sa || !sb) return false;
  // 已有疑似重复标记时不再用摘要挡合并
  if (sa.includes('【疑似重复:') || sb.includes('【疑似重复:')) return false;
  const na = normalizeTitleKey(sa);
  const nb = normalizeTitleKey(sb);
  if (!na || !nb) return false;
  if (na === nb) return false;
  if (na.includes(nb) || nb.includes(na)) return false;
  return jaccardBigrams(na, nb) < 0.35;
}

function jaccardBigrams(a: string, b: string): number {
  const ba = bigrams(a);
  const bb = bigrams(b);
  if (ba.size === 0 || bb.size === 0) return 0;
  let inter = 0;
  for (const x of ba) if (bb.has(x)) inter += 1;
  const union = ba.size + bb.size - inter;
  return union === 0 ? 0 : inter / union;
}

function bigrams(text: string): Set<string> {
  const s = new Set<string>();
  if (text.length < 2) {
    if (text) s.add(text);
    return s;
  }
  for (let i = 0; i < text.length - 1; i += 1) {
    s.add(text.slice(i, i + 2));
  }
  return s;
}

function mergeEvidence(
  a?: KnowledgeEvidence[],
  b?: KnowledgeEvidence[],
): KnowledgeEvidence[] | undefined {
  const merged = [...(a ?? []), ...(b ?? [])];
  if (merged.length === 0) return undefined;
  const seen = new Set<string>();
  const out: KnowledgeEvidence[] = [];
  for (const e of merged) {
    const key = `${e.chunkId}|${e.quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
    if (out.length >= 8) break;
  }
  return out;
}

function remapAndDedupeEdges(
  edges: KnowledgeGraphEdge[],
  idRemap: Map<string, string>,
): KnowledgeGraphEdge[] {
  const mapped = edges
    .map((e) => ({
      ...e,
      from: idRemap.get(e.from) ?? e.from,
      to: idRemap.get(e.to) ?? e.to,
    }))
    .filter((e) => e.from !== e.to);

  const seen = new Map<string, KnowledgeGraphEdge>();
  for (const e of mapped) {
    const key = `${e.from}|${e.rel}|${e.to}`;
    const prev = seen.get(key);
    if (!prev || e.confidence > prev.confidence) seen.set(key, e);
  }
  return [...seen.values()];
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}
