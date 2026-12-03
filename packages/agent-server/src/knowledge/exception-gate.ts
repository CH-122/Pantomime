import type {
  KnowledgeEvidence,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
} from '@pantomime/agent-protocol';

export function hasEvidenceQuote(
  evidence: KnowledgeEvidence[] | undefined,
): boolean {
  return (evidence ?? []).some((e) => Boolean(e.quote?.trim()));
}

/** 节点是否为挡住发布的例外 */
export function isBlockingNodeException(n: KnowledgeGraphNode): boolean {
  if (n.reviewStatus !== 'pending') return false;
  if (n.priority === 'P0') return true;
  return !hasEvidenceQuote(n.evidence);
}

/** 边是否为挡住发布的例外（仅 P0 pending） */
export function isBlockingEdgeException(e: KnowledgeGraphEdge): boolean {
  return e.reviewStatus === 'pending' && e.priority === 'P0';
}

export interface ExceptionGateReport {
  blockingNodes: KnowledgeGraphNode[];
  blockingEdges: KnowledgeGraphEdge[];
  blockingCount: number;
}

export function collectPublishExceptions(
  draft: KnowledgeGraphDraft,
): ExceptionGateReport {
  const blockingNodes = draft.graph.nodes.filter(isBlockingNodeException);
  const blockingEdges = draft.graph.edges.filter(isBlockingEdgeException);
  return {
    blockingNodes,
    blockingEdges,
    blockingCount: blockingNodes.length + blockingEdges.length,
  };
}

/**
 * 放行安全 pending：非 P0 且有摘录的节点；两端已接受且非 P0 的边。
 * pending pageMentions 继续拒绝。
 */
export function acceptSafePending(
  draft: KnowledgeGraphDraft,
  now: string = new Date().toISOString(),
): KnowledgeGraphDraft {
  const nodes = draft.graph.nodes.map((n) => {
    if (n.reviewStatus !== 'pending') return n;
    if (isBlockingNodeException(n)) return n;
    return {
      ...n,
      reviewStatus: 'accepted' as const,
      autoReview: {
        autoAccepted: true,
        ruleIds: ['exception_gate_safe'],
        reviewedAt: now,
      },
    };
  });

  const acceptedIds = new Set(
    nodes.filter((n) => n.reviewStatus === 'accepted').map((n) => n.id),
  );

  const edges = draft.graph.edges.map((e) => {
    if (e.reviewStatus !== 'pending') return e;
    if (isBlockingEdgeException(e)) return e;
    if (!acceptedIds.has(e.from) || !acceptedIds.has(e.to)) return e;
    return { ...e, reviewStatus: 'accepted' as const };
  });

  const pageMentions = draft.pageMentions.map((m) => {
    if (m.reviewStatus !== 'pending') return m;
    return { ...m, reviewStatus: 'rejected' as const };
  });

  return {
    ...draft,
    graph: { nodes, edges },
    pageMentions,
  };
}
