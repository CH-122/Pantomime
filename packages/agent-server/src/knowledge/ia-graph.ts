import type {
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeNodeKind,
} from '@pantomime/agent-protocol';

const CONTAINS_OK: ReadonlyArray<
  readonly [KnowledgeNodeKind, KnowledgeNodeKind]
> = [
  ['module', 'page'],
  ['page', 'feature'],
];

export function isContainsPairAllowed(
  parentKind: KnowledgeNodeKind,
  childKind: KnowledgeNodeKind,
): boolean {
  return CONTAINS_OK.some(([a, b]) => a === parentKind && b === childKind);
}

/** 非法 contains / 自环 → 丢弃；related 等若两端为 feature 默认丢弃 */
export function filterIllegalEdges(
  nodes: KnowledgeGraphNode[],
  edges: KnowledgeGraphEdge[],
): KnowledgeGraphEdge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return edges.filter((e) => {
    if (e.from === e.to) return false;
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) return false;
    if (e.rel === 'contains') return isContainsPairAllowed(a.kind, b.kind);
    if (a.kind === 'feature' && b.kind === 'feature') return false;
    return true;
  });
}

export function nodesByKind(
  nodes: KnowledgeGraphNode[],
  kind: KnowledgeNodeKind,
): KnowledgeGraphNode[] {
  return nodes.filter((n) => n.kind === kind);
}
