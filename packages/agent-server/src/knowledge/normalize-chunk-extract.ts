import { randomUUID } from 'node:crypto';
import type {
  KnowledgeFeatureEdgeRel,
  KnowledgeFeatureGraph,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeNodeKind,
  KnowledgePageMention,
  KnowledgeRouteHint,
} from '@pantomime/agent-protocol';
import { featureIdFromTitle } from './feature-id';
import { filterIllegalEdges } from './ia-graph';
import { clampConfidence, derivePriority } from './priority';
import { appendConstraintToSummary, isRuleOrControlNoise } from './rule-noise';

export interface ExtractBundle {
  graph: KnowledgeFeatureGraph;
  pageMentions: KnowledgePageMention[];
}

/**
 * 将单次 LLM 抽取 JSON 规范为 IA 图。
 * - 允许同名并存（按 kind+title 索引，如 Module「门户首页」与 Page「门户首页」）
 * - contains 按端点 kind 消歧；module→feature 自动拆成 module→page→feature
 * - related / depends_on / prerequisite 缺端时建 pending module stub
 */
export function normalizeChunkExtract(
  raw: Record<string, unknown>,
  documentId: string,
  chunkId: string,
): ExtractBundle {
  const nodesRaw = Array.isArray(raw.nodes)
    ? raw.nodes
    : Array.isArray(raw.features)
      ? raw.features
      : [];
  const edgesRaw = Array.isArray(raw.edges) ? raw.edges : [];

  const byKindTitle = new Map<string, KnowledgeGraphNode>();
  const byTitle = new Map<string, KnowledgeGraphNode[]>();
  const nodes: KnowledgeGraphNode[] = [];
  const droppedConstraints: string[] = [];

  function registerNode(node: KnowledgeGraphNode): KnowledgeGraphNode {
    const key = kindTitleKey(node.kind, node.title);
    const prev = byKindTitle.get(key);
    if (prev) {
      mergeNodesSameKind(prev, node);
      return prev;
    }
    byKindTitle.set(key, node);
    nodes.push(node);
    const tKey = node.title.trim().toLowerCase();
    const list = byTitle.get(tKey) ?? [];
    list.push(node);
    byTitle.set(tKey, list);
    return node;
  }

  for (const item of nodesRaw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const title = String(row.title || '').trim();
    if (!title) continue;

    const summary = String(row.summary || '').trim() || undefined;
    if (isRuleOrControlNoise(title, summary)) {
      droppedConstraints.push(summary || title);
      continue;
    }

    let kind = parseNodeKind(row.kind);
    if (Array.isArray(raw.features) && !raw.nodes) {
      kind = 'feature';
    } else if (!kind) {
      kind = 'feature';
    }

    const featureId = featureIdFromTitle(title);
    const confidence = clampConfidence(row.confidence);
    const hintedPath =
      kind === 'page' && row.hintedPath != null
        ? String(row.hintedPath).trim()
        : '';
    const routes: KnowledgeRouteHint[] | undefined =
      hintedPath.length > 0
        ? [
            {
              hintedPath,
              verified: false as const,
              sourceDocumentIds: [documentId],
              quote:
                String(row.quote || '')
                  .trim()
                  .slice(0, 240) || undefined,
            },
          ]
        : undefined;

    registerNode({
      id: nodeIdForKind(kind, featureId),
      kind,
      featureId,
      title,
      summary,
      confidence,
      priority: derivePriority({ confidence }),
      reviewStatus: 'pending',
      evidence: quoteEvidence(chunkId, row.quote),
      sourceDocumentIds: [documentId],
      routes,
    });
  }

  applyDroppedConstraints(nodes, droppedConstraints);

  const edges: KnowledgeGraphEdge[] = [];
  const edgeKeys = new Set<string>();

  function pushEdge(
    from: KnowledgeGraphNode,
    to: KnowledgeGraphNode,
    rel: KnowledgeFeatureEdgeRel,
    confidence: number,
    quote: unknown,
  ): void {
    if (from.id === to.id) return;
    const key = `${from.id}|${rel}|${to.id}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({
      id: `edge:${randomUUID()}`,
      from: from.id,
      to: to.id,
      rel,
      confidence,
      priority: derivePriority({ confidence, edgeRel: rel }),
      reviewStatus: 'pending',
      evidence: quoteEvidence(chunkId, quote),
      sourceDocumentIds: [documentId],
    });
  }

  function ensureStub(
    title: string,
    kind: KnowledgeNodeKind,
  ): KnowledgeGraphNode | null {
    const existing = byKindTitle.get(kindTitleKey(kind, title));
    if (existing) return existing;
    if (isRuleOrControlNoise(title)) return null;
    return registerNode(stubNode(title, kind, documentId, chunkId));
  }

  for (const item of edgesRaw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const fromTitle = String(row.fromTitle || '').trim();
    const toTitle = String(row.toTitle || '').trim();
    const rel = normalizeRel(row.rel);
    if (!fromTitle || !toTitle || !rel) continue;

    const confidence = clampConfidence(row.confidence);
    const sameTitle =
      fromTitle.trim().toLowerCase() === toTitle.trim().toLowerCase();

    let preferredFrom: KnowledgeNodeKind | null = null;
    let preferredTo: KnowledgeNodeKind | null = null;
    if (rel === 'contains') {
      if (sameTitle) {
        preferredFrom = 'module';
        preferredTo = 'page';
      } else {
        preferredFrom = 'module';
        preferredTo = null;
      }
    } else {
      preferredFrom = 'module';
      preferredTo = 'module';
    }

    let from = pickByTitle(byTitle, fromTitle, preferredFrom);
    let to = pickByTitle(byTitle, toTitle, preferredTo);

    // 第二轮：若已解析一端，按 contains 端点约束消歧另一端
    // module→feature 留给后续拆边，避免提前把 from 收成 page 而漏掉 module→page
    if (rel === 'contains') {
      if (to && !from) {
        preferredFrom = parentKindForContains(to.kind);
        from = pickByTitle(byTitle, fromTitle, preferredFrom);
      }
      if (from && !to) {
        preferredTo = childKindForContains(from.kind);
        to = pickByTitle(byTitle, toTitle, preferredTo);
      }
      if (from && to && !(from.kind === 'module' && to.kind === 'feature')) {
        const refinedFrom = pickByTitle(
          byTitle,
          fromTitle,
          parentKindForContains(to.kind),
        );
        const refinedTo = pickByTitle(
          byTitle,
          toTitle,
          childKindForContains(from.kind),
        );
        if (refinedFrom) from = refinedFrom;
        if (refinedTo) to = refinedTo;
      }
    }

    if (!from) {
      const kind =
        rel === 'contains' && to
          ? parentKindForContains(to.kind)
          : stubKindForEndpoint(rel, 'from', to);
      from = ensureStub(fromTitle, kind) ?? undefined;
    }
    if (!to) {
      const kind =
        rel === 'contains' && from
          ? childKindForContains(from.kind)
          : stubKindForEndpoint(rel, 'to', from);
      to = ensureStub(toTitle, kind) ?? undefined;
    }
    if (!from || !to) continue;

    // 扁平 module→feature：拆成 module→page→feature（同名 Page 可自动补）
    if (rel === 'contains' && from.kind === 'module' && to.kind === 'feature') {
      let page = pickByTitle(byTitle, from.title, 'page');
      if (!page) {
        page = ensureStub(from.title, 'page') ?? undefined;
      }
      if (!page) continue;
      pushEdge(from, page, 'contains', confidence, row.quote);
      from = page;
    }

    // module→module 的 contains 非法；同名已按 module→page 处理，异名则降为 related
    if (rel === 'contains' && from.kind === 'module' && to.kind === 'module') {
      pushEdge(from, to, 'related', confidence, row.quote);
      continue;
    }

    pushEdge(from, to, rel, confidence, row.quote);
  }

  const legalEdges = filterIllegalEdges(nodes, edges);
  return { graph: { nodes, edges: legalEdges }, pageMentions: [] };
}

function kindTitleKey(kind: KnowledgeNodeKind, title: string): string {
  return `${kind}:${title.trim().toLowerCase()}`;
}

function pickByTitle(
  byTitle: Map<string, KnowledgeGraphNode[]>,
  title: string,
  preferred: KnowledgeNodeKind | null,
): KnowledgeGraphNode | undefined {
  const list = byTitle.get(title.trim().toLowerCase()) ?? [];
  if (list.length === 0) return undefined;
  if (preferred) {
    const hit = list.find((n) => n.kind === preferred);
    if (hit) return hit;
  }
  return pickPreferredKind(list);
}

function pickPreferredKind(
  list: KnowledgeGraphNode[],
): KnowledgeGraphNode | undefined {
  const order: KnowledgeNodeKind[] = ['module', 'page', 'feature'];
  for (const kind of order) {
    const hit = list.find((n) => n.kind === kind);
    if (hit) return hit;
  }
  return list[0];
}

function applyDroppedConstraints(
  nodes: KnowledgeGraphNode[],
  constraints: string[],
): void {
  if (constraints.length === 0) return;
  const candidates = nodes.filter(
    (n) => n.kind === 'page' || n.kind === 'feature',
  );
  if (candidates.length !== 1) return;
  const parent = candidates[0];
  for (const c of constraints) {
    parent.summary = appendConstraintToSummary(parent.summary, c);
  }
}

function parseNodeKind(value: unknown): KnowledgeNodeKind | null {
  const v = String(value || '')
    .trim()
    .toLowerCase();
  if (v === 'module' || v === 'page' || v === 'feature') return v;
  return null;
}

export function nodeIdForKind(
  kind: KnowledgeNodeKind,
  featureId: string,
): string {
  const prefix = kind === 'module' ? 'mod' : kind === 'page' ? 'page' : 'feat';
  return `${prefix}:${featureId}`;
}

function stubKindForEndpoint(
  rel: KnowledgeFeatureEdgeRel,
  role: 'from' | 'to',
  other?: KnowledgeGraphNode,
): KnowledgeNodeKind {
  if (rel === 'contains' && other) {
    if (role === 'from') return parentKindForContains(other.kind);
    return childKindForContains(other.kind);
  }
  // related / depends_on / prerequisite：缺端按 module stub
  if (rel === 'related' || rel === 'depends_on' || rel === 'prerequisite') {
    return 'module';
  }
  return 'feature';
}

function parentKindForContains(
  childKind: KnowledgeNodeKind,
): KnowledgeNodeKind {
  if (childKind === 'feature') return 'page';
  if (childKind === 'page') return 'module';
  return 'module';
}

function childKindForContains(
  parentKind: KnowledgeNodeKind,
): KnowledgeNodeKind {
  if (parentKind === 'module') return 'page';
  if (parentKind === 'page') return 'feature';
  return 'feature';
}

function stubNode(
  title: string,
  kind: KnowledgeNodeKind,
  documentId: string,
  chunkId: string,
): KnowledgeGraphNode {
  const featureId = featureIdFromTitle(title);
  const confidence = 0.55;
  return {
    id: nodeIdForKind(kind, featureId),
    kind,
    featureId,
    title,
    confidence,
    priority: derivePriority({ confidence }),
    reviewStatus: 'pending',
    evidence: [{ chunkId, quote: title }],
    sourceDocumentIds: [documentId],
  };
}

function mergeNodesSameKind(
  existing: KnowledgeGraphNode,
  incoming: KnowledgeGraphNode,
): void {
  existing.confidence = Math.max(existing.confidence, incoming.confidence);
  if (!existing.summary && incoming.summary)
    existing.summary = incoming.summary;
  existing.routes = mergeRoutes(existing.routes, incoming.routes);
  existing.evidence = [
    ...(existing.evidence ?? []),
    ...(incoming.evidence ?? []),
  ].slice(0, 8);
  existing.sourceDocumentIds = uniq([
    ...existing.sourceDocumentIds,
    ...incoming.sourceDocumentIds,
  ]);
}

function mergeRoutes(
  a?: KnowledgeRouteHint[],
  b?: KnowledgeRouteHint[],
): KnowledgeRouteHint[] | undefined {
  const all = [...(a ?? []), ...(b ?? [])];
  if (all.length === 0) return undefined;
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

function quoteEvidence(
  chunkId: string,
  quote: unknown,
): { chunkId: string; quote: string }[] | undefined {
  const q = String(quote || '').trim();
  if (!q) return undefined;
  return [{ chunkId, quote: q.slice(0, 240) }];
}

function normalizeRel(value: unknown): KnowledgeFeatureEdgeRel | null {
  const v = String(value || '').trim();
  if (
    v === 'contains' ||
    v === 'depends_on' ||
    v === 'prerequisite' ||
    v === 'related'
  ) {
    return v;
  }
  return null;
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}
