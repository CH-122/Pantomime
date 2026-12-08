import type {
  KnowledgeGraphNode,
  KnowledgePageMention,
  KnowledgeRouteHint,
} from '@pantomime/agent-protocol';
import { normalizeTitleKey } from './near-duplicate';

/** 发布前：按 label 与同标题 page 对齐，将 hintedPath 并入 page.routes */
export function mergePageMentionsIntoPageRoutes(
  nodes: KnowledgeGraphNode[],
  mentions: KnowledgePageMention[],
): { nodes: KnowledgeGraphNode[]; unmergedMentions: KnowledgePageMention[] } {
  const pageByTitle = new Map<string, KnowledgeGraphNode>();
  for (const n of nodes) {
    if (n.kind !== 'page') continue;
    const key = normalizeTitleKey(n.title);
    if (!key || pageByTitle.has(key)) continue;
    pageByTitle.set(key, n);
  }

  const routeAdds = new Map<string, KnowledgeRouteHint[]>();
  const unmerged: KnowledgePageMention[] = [];

  for (const m of mentions) {
    const path = (m.hintedPath ?? '').trim();
    const pageKey = normalizeTitleKey(m.label);
    const page = pageKey ? pageByTitle.get(pageKey) : undefined;
    if (!page || !path) {
      unmerged.push(m);
      continue;
    }
    const hint: KnowledgeRouteHint = {
      hintedPath: path,
      verified: false,
      sourceDocumentIds: m.sourceDocumentIds?.length
        ? [...m.sourceDocumentIds]
        : undefined,
      quote: m.evidence?.[0]?.quote,
    };
    const list = routeAdds.get(page.id) ?? [];
    list.push(hint);
    routeAdds.set(page.id, list);
  }

  const nodesOut = nodes.map((n) => {
    const adds = routeAdds.get(n.id);
    if (!adds?.length) return n;
    return { ...n, routes: mergeRoutesByHintedPath(n.routes, adds) };
  });

  return { nodes: nodesOut, unmergedMentions: unmerged };
}

function mergeRoutesByHintedPath(
  existing: KnowledgeRouteHint[] | undefined,
  incoming: KnowledgeRouteHint[],
): KnowledgeRouteHint[] {
  const all = [...(existing ?? []), ...incoming];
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
  return [...byPath.values()];
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}
