import type {
  DocumentExtractChangeItem,
  DocumentExtractChangeKind,
  DocumentExtractChangeSnapshot,
  DocumentExtractImpact,
  DocumentExtractImpactSummary,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgePageMention,
} from '@pantomime/agent-protocol';

export interface ExtractBundleLike {
  graph: {
    nodes: KnowledgeGraphNode[];
    edges: KnowledgeGraphEdge[];
  };
  pageMentions: KnowledgePageMention[];
}

function nodeKey(n: Pick<KnowledgeGraphNode, 'kind' | 'featureId'>): string {
  return `${n.kind}:${n.featureId}`;
}

function edgeKey(e: Pick<KnowledgeGraphEdge, 'from' | 'rel' | 'to'>): string {
  return `${e.from}|${e.rel}|${e.to}`;
}

function mentionKey(m: Pick<KnowledgePageMention, 'label'>): string {
  return m.label.toLowerCase();
}

function emptySummary(): DocumentExtractImpactSummary {
  return { created: 0, reinforced: 0, updated: 0, conflict: 0 };
}

function nodeSnap(n: KnowledgeGraphNode): DocumentExtractChangeSnapshot {
  return {
    title: n.title,
    summary: n.summary,
    kind: n.kind,
    priority: n.priority,
    reviewStatus: n.reviewStatus,
  };
}

function edgeSnap(e: KnowledgeGraphEdge): DocumentExtractChangeSnapshot {
  return {
    title: `${e.from} -[${e.rel}]-> ${e.to}`,
    rel: e.rel,
    from: e.from,
    to: e.to,
    priority: e.priority,
    reviewStatus: e.reviewStatus,
  };
}

function mentionSnap(m: KnowledgePageMention): DocumentExtractChangeSnapshot {
  return {
    title: m.label,
    priority: m.priority,
    reviewStatus: m.reviewStatus,
  };
}

function classifyNode(
  before: KnowledgeGraphNode | undefined,
  after: KnowledgeGraphNode,
): DocumentExtractChangeKind {
  if (!before) return 'created';

  const sameCore =
    before.title === after.title &&
    (before.summary || '') === (after.summary || '') &&
    before.kind === after.kind;

  const acceptedLocked =
    before.reviewStatus === 'accepted' && after.reviewStatus === 'accepted';

  if (sameCore && acceptedLocked) return 'reinforced';

  const bouncedFromAccepted =
    before.reviewStatus === 'accepted' && after.reviewStatus === 'pending';

  const substantiveConflict =
    after.priority === 'P0' &&
    (!sameCore || bouncedFromAccepted || before.kind !== after.kind);

  if (substantiveConflict) return 'conflict';

  if (
    sameCore &&
    before.reviewStatus === after.reviewStatus &&
    before.priority === after.priority
  ) {
    return 'reinforced';
  }

  return 'updated';
}

function classifyEdgeOrMention(
  before:
    | Pick<KnowledgeGraphEdge, 'priority' | 'reviewStatus'>
    | Pick<KnowledgePageMention, 'priority' | 'reviewStatus'>
    | undefined,
  after:
    | Pick<KnowledgeGraphEdge, 'priority' | 'reviewStatus'>
    | Pick<KnowledgePageMention, 'priority' | 'reviewStatus'>,
): DocumentExtractChangeKind {
  if (!before) return 'created';
  if (
    before.reviewStatus === 'accepted' &&
    after.reviewStatus === 'accepted'
  ) {
    return 'reinforced';
  }
  if (
    after.priority === 'P0' &&
    (before.reviewStatus === 'accepted' || before.priority !== 'P0')
  ) {
    return 'conflict';
  }
  if (
    before.reviewStatus === after.reviewStatus &&
    before.priority === after.priority
  ) {
    return 'reinforced';
  }
  return 'updated';
}

/**
 * 相对合并前草稿，统计本 documentId 在合并结果中的贡献。
 * 应在 mergeIntoDraft 之后、auto-review 之前调用。
 */
export function diffDraftExtractImpact(
  before: ExtractBundleLike | null,
  after: ExtractBundleLike,
  documentId: string,
  extractedAt: string = new Date().toISOString(),
): DocumentExtractImpact {
  const beforeNodes = new Map(
    (before?.graph.nodes ?? []).map((n) => [nodeKey(n), n]),
  );
  const beforeEdges = new Map(
    (before?.graph.edges ?? []).map((e) => [edgeKey(e), e]),
  );
  const beforeMentions = new Map(
    (before?.pageMentions ?? []).map((m) => [mentionKey(m), m]),
  );

  const changes: DocumentExtractChangeItem[] = [];

  for (const n of after.graph.nodes) {
    if (!(n.sourceDocumentIds ?? []).includes(documentId)) continue;
    const prev = beforeNodes.get(nodeKey(n));
    const change = classifyNode(prev, n);
    changes.push({
      target: 'node',
      change,
      id: n.id,
      title: n.title,
      kind: n.kind,
      before: prev ? nodeSnap(prev) : undefined,
      after: nodeSnap(n),
    });
  }

  for (const e of after.graph.edges) {
    if (!(e.sourceDocumentIds ?? []).includes(documentId)) continue;
    const prev = beforeEdges.get(edgeKey(e));
    const change = classifyEdgeOrMention(prev, e);
    changes.push({
      target: 'edge',
      change,
      id: e.id,
      title: `${e.from} -[${e.rel}]-> ${e.to}`,
      rel: e.rel,
      before: prev ? edgeSnap(prev) : undefined,
      after: edgeSnap(e),
    });
  }

  for (const m of after.pageMentions) {
    if (!(m.sourceDocumentIds ?? []).includes(documentId)) continue;
    const prev = beforeMentions.get(mentionKey(m));
    const change = classifyEdgeOrMention(prev, m);
    changes.push({
      target: 'mention',
      change,
      id: m.id,
      title: m.label,
      before: prev ? mentionSnap(prev) : undefined,
      after: mentionSnap(m),
    });
  }

  const summary = emptySummary();
  for (const c of changes) {
    summary[c.change] += 1;
  }

  // 稳定排序：conflict → created → updated → reinforced；同档 node/edge/mention
  const changeRank: Record<DocumentExtractChangeKind, number> = {
    conflict: 0,
    created: 1,
    updated: 2,
    reinforced: 3,
  };
  const targetRank = { node: 0, edge: 1, mention: 2 } as const;
  changes.sort(
    (a, b) =>
      changeRank[a.change] - changeRank[b.change] ||
      targetRank[a.target] - targetRank[b.target] ||
      a.title.localeCompare(b.title, 'zh'),
  );

  return {
    documentId,
    extractedAt,
    summary,
    changes,
  };
}

export function cloneExtractBundle(bundle: ExtractBundleLike): ExtractBundleLike {
  return {
    graph: {
      nodes: bundle.graph.nodes.map((n) => ({
        ...n,
        sourceDocumentIds: [...(n.sourceDocumentIds ?? [])],
        evidence: n.evidence ? [...n.evidence] : undefined,
        routes: n.routes?.map((r) => ({ ...r })),
      })),
      edges: bundle.graph.edges.map((e) => ({
        ...e,
        sourceDocumentIds: [...(e.sourceDocumentIds ?? [])],
        evidence: e.evidence ? [...e.evidence] : undefined,
      })),
    },
    pageMentions: bundle.pageMentions.map((m) => ({
      ...m,
      sourceDocumentIds: [...(m.sourceDocumentIds ?? [])],
      evidence: m.evidence ? [...m.evidence] : undefined,
    })),
  };
}
