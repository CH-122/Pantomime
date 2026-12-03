/**
 * Console 图谱视图模型 — 纯函数管道 + 命令归约。
 * 权威说明：docs/superpowers/specs/2026-12-03-console-graph-view-model-design.md
 */
import type {
  KnowledgeFeatureEdgeRel,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgePageMention,
} from '@pantomime/agent-protocol';

export const ROOT_CAP = 12;
export const CHILDREN_PER_SEED = 0;

export type GraphMode = 'draft' | 'published';
export type HighlightScope = 'upstream' | 'both';
export type NodeKind = 'module' | 'feature' | 'page';
export type NodeVisual = 'normal' | 'selected' | 'path' | 'dim';

export interface GraphFocus {
  kind: 'module' | 'page';
  id: string;
}

export interface LayerVisibility {
  module: boolean;
  page: boolean;
  feature: boolean;
}

export interface GraphPolicy {
  mode: GraphMode;
  focus: GraphFocus | null;
  layers: LayerVisibility;
  highlightScope: HighlightScope;
  /** 仅显示需核对节点（及其 contains 祖先，便于定位） */
  needsReviewOnly: boolean;
}

export interface GraphReveal {
  ids: Set<string>;
  expanded: Set<string>;
  seedIds: string[];
}

export interface GraphSelection {
  selectedId: string | null;
  menu: null | { id: string; x: number; y: number };
}

export interface GraphSource {
  features: KnowledgeGraphFeatureNode[];
  mentions: KnowledgePageMention[];
  edges: KnowledgeGraphEdge[];
  containsChildren: Map<string, Set<string>>;
  containsParentOf: Map<string, string>;
  featureById: Map<string, KnowledgeGraphFeatureNode>;
  seedModuleIds: string[];
  legacyFlat: boolean;
}

export interface GraphViewState {
  policy: GraphPolicy;
  reveal: GraphReveal;
  selection: GraphSelection;
}

export type GraphCommand =
  | { type: 'SetMode'; mode: GraphMode }
  | { type: 'SetLayer'; key: keyof LayerVisibility; on: boolean }
  | { type: 'SetHighlightScope'; scope: HighlightScope }
  | { type: 'SetNeedsReviewOnly'; on: boolean }
  | { type: 'Select'; id: string | null }
  | { type: 'OpenMenu'; id: string; x: number; y: number }
  | { type: 'CloseMenu' }
  | { type: 'Focus'; focus: GraphFocus }
  | { type: 'ClearFocus' }
  | { type: 'ResetView' }
  | { type: 'Expand'; id: string }
  | { type: 'ExpandAll' }
  | { type: 'CollapseAll' }
  | { type: 'Jump'; id: string }
  | { type: 'FitNode'; id: string }
  | { type: 'HydrateReveal'; source: GraphSource };

export interface SceneNode {
  id: string;
  title: string;
  kind: NodeKind;
  cluster: string;
  priority: string;
  reviewStatus: string;
  childTotal: number;
  childShown: number;
  canExpand: boolean;
  visual: NodeVisual;
  /** 草稿：pending / P0 / 缺摘录 */
  needsReview: boolean;
}

export interface SceneEdge {
  id: string;
  source: string;
  target: string;
  rel: KnowledgeFeatureEdgeRel;
  touchesHighlight: boolean;
  showLabel: boolean;
  opacity: number;
  lineWidth: number;
}

export interface GraphScene {
  nodes: SceneNode[];
  edges: SceneEdge[];
  upstreamIds: Set<string>;
  downstreamIds: Set<string>;
}

export const DEFAULT_LAYERS: LayerVisibility = {
  module: true,
  page: true,
  feature: false,
};

export const DEFAULT_POLICY: GraphPolicy = {
  mode: 'draft',
  focus: null,
  layers: { ...DEFAULT_LAYERS },
  highlightScope: 'both',
  needsReviewOnly: false,
};

/**
 * 图谱「例外候选 / 仅需核对」：与发布门禁一致——仅 pending 且（P0 或无摘录）。
 * 已接受 / 已拒绝不再标橙，否则核对完仍只剩「改回待审 / 拒绝」、看不到正向确认。
 */
export function nodeNeedsReview(input: {
  reviewStatus?: string;
  priority?: string;
  evidence?: Array<{ quote?: string }>;
}): boolean {
  if (input.reviewStatus !== 'pending') return false;
  if (input.priority === 'P0') return true;
  const hasQuote = (input.evidence ?? []).some((e) => Boolean(e.quote?.trim()));
  return !hasQuote;
}

export const REL_LABEL: Record<KnowledgeFeatureEdgeRel, string> = {
  contains: '包含',
  depends_on: '依赖',
  prerequisite: '前置',
  related: '相关',
};

export const REL_COLOR: Record<KnowledgeFeatureEdgeRel, string> = {
  contains: '#1677ff',
  depends_on: '#d48806',
  prerequisite: '#722ed1',
  related: '#8c8c8c',
};

export function resolveNodeKind(n: KnowledgeGraphFeatureNode): NodeKind {
  return n.kind ?? 'feature';
}

export function isPageId(id: string): boolean {
  return id.startsWith('mention:');
}

export function passLayer(
  id: string,
  source: GraphSource,
  layers: LayerVisibility,
): boolean {
  const feature = source.featureById.get(id);
  if (feature) {
    const kind = resolveNodeKind(feature);
    if (kind === 'module') return layers.module;
    if (kind === 'page') return layers.page;
    return layers.feature;
  }
  if (isPageId(id) || source.mentions.some((m) => m.id === id)) {
    return layers.page;
  }
  return false;
}

export function isDisplayContainsAllowed(
  fromKind: NodeKind,
  toKind: NodeKind,
): boolean {
  return (
    (fromKind === 'module' && toKind === 'page') ||
    (fromKind === 'page' && toKind === 'feature') ||
    (fromKind === 'module' && toKind === 'module')
  );
}

export function emptyReveal(): GraphReveal {
  return { ids: new Set(), expanded: new Set(), seedIds: [] };
}

export function initialViewState(): GraphViewState {
  return {
    policy: { ...DEFAULT_POLICY, layers: { ...DEFAULT_LAYERS } },
    reveal: emptyReveal(),
    selection: { selectedId: null, menu: null },
  };
}

export function buildSource(
  features: KnowledgeGraphFeatureNode[],
  mentions: KnowledgePageMention[],
  rawEdges: KnowledgeGraphEdge[],
  mode: GraphMode,
): GraphSource {
  const filteredFeatures =
    mode === 'published'
      ? features
      : features.filter((n) => n.reviewStatus !== 'rejected');
  const featureById = new Map(filteredFeatures.map((n) => [n.id, n]));
  const ids = new Set(featureById.keys());
  const edges = rawEdges.filter((e) => {
    if (mode !== 'published' && e.reviewStatus === 'rejected') return false;
    if (!ids.has(e.from) || !ids.has(e.to)) return false;
    if (e.rel !== 'contains') return true;
    const from = featureById.get(e.from);
    const to = featureById.get(e.to);
    if (!from || !to) return false;
    return isDisplayContainsAllowed(
      resolveNodeKind(from),
      resolveNodeKind(to),
    );
  });
  const filteredMentions =
    mode === 'published'
      ? mentions
      : mentions.filter((m) => m.reviewStatus !== 'rejected');
  const containsChildren = adjacencyFrom(edges, 'contains', 'forward');
  const containsParentOf = new Map<string, string>();
  for (const e of edges) {
    if (e.rel !== 'contains') continue;
    if (!containsParentOf.has(e.to)) containsParentOf.set(e.to, e.from);
  }
  const seedPick = pickSeedModules(filteredFeatures, edges, ROOT_CAP);
  return {
    features: filteredFeatures,
    mentions: filteredMentions,
    edges,
    containsChildren,
    containsParentOf,
    featureById,
    seedModuleIds: seedPick.seedIds,
    legacyFlat: seedPick.legacyFlat,
  };
}

export function collectContainsClosure(
  rootId: string,
  containsChildren: Map<string, Set<string>>,
): Set<string> {
  const out = new Set<string>([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const child of containsChildren.get(cur) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

export function allowedIds(source: GraphSource, policy: GraphPolicy): Set<string> | null {
  if (!policy.focus) return null;
  if (policy.focus.kind === 'module') {
    return collectContainsClosure(policy.focus.id, source.containsChildren);
  }
  const ids = collectContainsClosure(policy.focus.id, source.containsChildren);
  const parent = source.containsParentOf.get(policy.focus.id);
  if (parent) ids.add(parent);
  return ids;
}

export function defaultReveal(
  source: GraphSource,
  policy: GraphPolicy,
): GraphReveal {
  const include = (id: string) => passLayer(id, source, policy.layers);

  if (!policy.focus) {
    const seeds = source.seedModuleIds.filter(include);
    const ids = new Set<string>(seeds);
    const expanded = new Set<string>();
    for (const seed of seeds) {
      const kids = [...(source.containsChildren.get(seed) ?? [])].filter(
        include,
      );
      const take = kids.slice(0, CHILDREN_PER_SEED);
      for (const id of take) ids.add(id);
      if (take.length > 0) expanded.add(seed);
    }
    return { ids, expanded, seedIds: seeds };
  }

  if (policy.focus.kind === 'module') {
    const revealed = include(policy.focus.id) ? [policy.focus.id] : [];
    return {
      ids: new Set(revealed),
      expanded: new Set(),
      seedIds: revealed,
    };
  }

  const ids = new Set<string>();
  if (include(policy.focus.id)) ids.add(policy.focus.id);
  const parent = source.containsParentOf.get(policy.focus.id);
  if (parent && include(parent)) ids.add(parent);
  return {
    ids,
    expanded: new Set(),
    seedIds: parent && include(parent) ? [parent] : [policy.focus.id],
  };
}

export function projectReveal(
  reveal: GraphReveal,
  source: GraphSource,
  policy: GraphPolicy,
): GraphReveal {
  const allowed = allowedIds(source, policy);
  const base = defaultReveal(source, policy);
  const ids = new Set<string>(base.ids);
  for (const id of reveal.ids) {
    if (allowed && !allowed.has(id)) continue;
    if (!passLayer(id, source, policy.layers)) continue;
    ids.add(id);
  }
  const expanded = new Set<string>();
  for (const id of reveal.expanded) {
    if (ids.has(id)) expanded.add(id);
  }
  return { ids, expanded, seedIds: base.seedIds };
}

function clampLayers(layers: LayerVisibility): LayerVisibility {
  if (!layers.module && !layers.page && !layers.feature) {
    return { ...layers, module: true };
  }
  return layers;
}

function layersForExpanding(
  parentId: string,
  source: GraphSource,
  policy: GraphPolicy,
): LayerVisibility {
  const allowed = allowedIds(source, policy);
  let needPage = false;
  let needFeature = false;
  for (const id of source.containsChildren.get(parentId) ?? []) {
    if (allowed && !allowed.has(id)) continue;
    const n = source.featureById.get(id);
    if (!n) {
      if (isPageId(id)) needPage = true;
      continue;
    }
    const kind = resolveNodeKind(n);
    if (kind === 'page') needPage = true;
    if (kind === 'feature') needFeature = true;
  }
  return clampLayers({
    ...policy.layers,
    page: needPage ? true : policy.layers.page,
    feature: needFeature ? true : policy.layers.feature,
  });
}

function expandDirectChildren(
  reveal: GraphReveal,
  parentId: string,
  source: GraphSource,
  policy: GraphPolicy,
): GraphReveal {
  const allowed = allowedIds(source, policy);
  const ids = new Set(reveal.ids);
  const expanded = new Set(reveal.expanded);
  for (const id of source.containsChildren.get(parentId) ?? []) {
    if (allowed && !allowed.has(id)) continue;
    if (!passLayer(id, source, policy.layers)) continue;
    ids.add(id);
  }
  expanded.add(parentId);
  return { ...reveal, ids, expanded };
}

function expandAllReveal(
  reveal: GraphReveal,
  source: GraphSource,
  policy: GraphPolicy,
): GraphReveal {
  const allowed = allowedIds(source, policy);
  const ids = new Set(reveal.ids);
  const expanded = new Set(reveal.expanded);
  const roots =
    policy.focus != null
      ? [policy.focus.id]
      : reveal.seedIds.length > 0
        ? reveal.seedIds
        : [...ids];
  for (const root of roots) {
    const closure = collectContainsClosure(root, source.containsChildren);
    for (const id of closure) {
      if (allowed && !allowed.has(id)) continue;
      if (!passLayer(id, source, policy.layers)) continue;
      ids.add(id);
    }
  }
  if (policy.focus?.kind === 'page') {
    const parent = source.containsParentOf.get(policy.focus.id);
    if (parent && passLayer(parent, source, policy.layers)) ids.add(parent);
  }
  for (const id of ids) {
    const kids = [...(source.containsChildren.get(id) ?? [])];
    if (kids.some((k) => ids.has(k))) expanded.add(id);
  }
  return { ...reveal, ids, expanded };
}

export function reduceGraphView(
  state: GraphViewState,
  cmd: GraphCommand,
  source: GraphSource,
): GraphViewState {
  switch (cmd.type) {
    case 'HydrateReveal': {
      const base = defaultReveal(cmd.source, state.policy);
      const alive = (id: string) =>
        cmd.source.featureById.has(id) ||
        cmd.source.mentions.some((m) => m.id === id);
      const ids = new Set(base.ids);
      for (const id of state.reveal.ids) {
        if (alive(id)) ids.add(id);
      }
      const expanded = new Set<string>();
      for (const id of state.reveal.expanded) {
        if (ids.has(id)) expanded.add(id);
      }
      for (const id of base.expanded) expanded.add(id);
      const selectedId =
        state.selection.selectedId && alive(state.selection.selectedId)
          ? state.selection.selectedId
          : null;
      return {
        ...state,
        reveal: {
          ids,
          expanded,
          seedIds: base.seedIds,
        },
        selection: { selectedId, menu: null },
      };
    }
    case 'SetMode': {
      const policy = { ...state.policy, mode: cmd.mode };
      // mode 切换后 source 会变；调用方应再 HydrateReveal。此处先清空。
      return {
        policy,
        reveal: emptyReveal(),
        selection: { selectedId: null, menu: null },
      };
    }
    case 'SetLayer': {
      const layers = clampLayers({
        ...state.policy.layers,
        [cmd.key]: cmd.on,
      });
      const policy = { ...state.policy, layers };
      return {
        ...state,
        policy,
        reveal: projectReveal(state.reveal, source, policy),
        selection: { ...state.selection, menu: null },
      };
    }
    case 'SetHighlightScope':
      return {
        ...state,
        policy: { ...state.policy, highlightScope: cmd.scope },
        selection: { ...state.selection, menu: null },
      };
    case 'SetNeedsReviewOnly': {
      const policy = { ...state.policy, needsReviewOnly: cmd.on };
      return {
        ...state,
        policy,
        reveal: projectReveal(state.reveal, source, policy),
        selection: { ...state.selection, menu: null },
      };
    }
    case 'Select':
      return {
        ...state,
        selection: {
          selectedId:
            cmd.id == null
              ? null
              : state.selection.selectedId === cmd.id
                ? null
                : cmd.id,
          menu: null,
        },
      };
    case 'OpenMenu':
      return {
        ...state,
        selection: {
          selectedId: cmd.id,
          menu: { id: cmd.id, x: cmd.x, y: cmd.y },
        },
      };
    case 'CloseMenu':
      return {
        ...state,
        selection: { ...state.selection, menu: null },
      };
    case 'Focus': {
      let layers = { ...state.policy.layers };
      if (cmd.focus.kind === 'page') {
        layers = { ...layers, page: true, feature: true };
      } else {
        layers = { ...layers, module: true, page: true };
      }
      const policy: GraphPolicy = {
        ...state.policy,
        focus: cmd.focus,
        layers: clampLayers(layers),
      };
      return {
        policy,
        reveal: projectReveal(state.reveal, source, policy),
        selection: {
          selectedId: cmd.focus.id,
          menu: null,
        },
      };
    }
    case 'ClearFocus': {
      const policy = { ...state.policy, focus: null };
      return {
        ...state,
        policy,
        reveal: projectReveal(state.reveal, source, policy),
        selection: { ...state.selection, menu: null },
      };
    }
    case 'ResetView': {
      const policy: GraphPolicy = {
        ...DEFAULT_POLICY,
        mode: state.policy.mode,
        layers: { ...DEFAULT_LAYERS },
      };
      return {
        policy,
        reveal: defaultReveal(source, policy),
        selection: { selectedId: null, menu: null },
      };
    }
    case 'Expand': {
      const layers = layersForExpanding(cmd.id, source, state.policy);
      const policy =
        layers.page !== state.policy.layers.page ||
        layers.feature !== state.policy.layers.feature
          ? { ...state.policy, layers }
          : state.policy;
      const reveal = expandDirectChildren(
        projectReveal(state.reveal, source, policy),
        cmd.id,
        source,
        policy,
      );
      return {
        policy,
        reveal,
        selection: {
          selectedId: state.selection.selectedId ?? cmd.id,
          menu: null,
        },
      };
    }
    case 'ExpandAll': {
      const reveal = expandAllReveal(state.reveal, source, state.policy);
      return {
        ...state,
        reveal,
        selection: { ...state.selection, menu: null },
      };
    }
    case 'CollapseAll': {
      const base = defaultReveal(source, state.policy);
      let selectedId = state.selection.selectedId;
      if (selectedId && !base.ids.has(selectedId)) {
        selectedId = state.policy.focus?.id ?? null;
      }
      return {
        ...state,
        reveal: base,
        selection: { selectedId, menu: null },
      };
    }
    case 'Jump': {
      const allowed = allowedIds(source, state.policy);
      if (allowed && !allowed.has(cmd.id)) {
        const node = source.featureById.get(cmd.id);
        const kind = node ? resolveNodeKind(node) : null;
        if (kind === 'module' || kind === 'page') {
          return reduceGraphView(
            state,
            { type: 'Focus', focus: { kind, id: cmd.id } },
            source,
          );
        }
        if (isPageId(cmd.id) || source.mentions.some((m) => m.id === cmd.id)) {
          return reduceGraphView(
            state,
            { type: 'Focus', focus: { kind: 'page', id: cmd.id } },
            source,
          );
        }
        return { ...state, selection: { ...state.selection, menu: null } };
      }
      const ids = new Set(state.reveal.ids);
      ids.add(cmd.id);
      return {
        ...state,
        reveal: { ...state.reveal, ids },
        selection: { selectedId: cmd.id, menu: null },
      };
    }
    case 'FitNode':
      return {
        ...state,
        selection: { selectedId: cmd.id, menu: null },
      };
    default:
      return state;
  }
}

function collectDirected(
  startId: string,
  edges: KnowledgeGraphEdge[],
  rels: Set<KnowledgeFeatureEdgeRel>,
  direction: 'upstream' | 'downstream',
): Set<string> {
  const result = new Set<string>([startId]);
  const queue = [startId];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const e of edges) {
      if (!rels.has(e.rel)) continue;
      const next =
        direction === 'upstream'
          ? e.to === cur
            ? e.from
            : null
          : e.from === cur
            ? e.to
            : null;
      if (next && !result.has(next)) {
        result.add(next);
        queue.push(next);
      }
    }
  }
  return result;
}

function edgeOnHighlightPath(
  e: KnowledgeGraphEdge,
  selectedId: string | null,
  upstreamIds: Set<string>,
  downstreamIds: Set<string>,
  scope: HighlightScope,
): boolean {
  if (!selectedId) return false;
  if (e.from === selectedId || e.to === selectedId) return true;
  if (upstreamIds.has(e.from) && upstreamIds.has(e.to)) return true;
  if (upstreamIds.has(e.from) && e.to === selectedId) return true;
  if (scope === 'both') {
    if (downstreamIds.has(e.from) && downstreamIds.has(e.to)) return true;
    if (e.from === selectedId && downstreamIds.has(e.to)) return true;
  }
  return false;
}

function resolveCluster(
  id: string,
  seedSet: Set<string>,
  parentOf: Map<string, string>,
): string {
  if (seedSet.has(id)) return id;
  let cur = id;
  const seen = new Set<string>();
  while (parentOf.has(cur) && !seen.has(cur)) {
    seen.add(cur);
    const parent = parentOf.get(cur)!;
    if (seedSet.has(parent)) return parent;
    cur = parent;
  }
  return id;
}

export function deriveScene(
  source: GraphSource,
  policy: GraphPolicy,
  reveal: GraphReveal,
  selection: GraphSelection,
): GraphScene {
  const projected = projectReveal(reveal, source, policy);
  const allowed = allowedIds(source, policy);
  const seedSet = new Set(projected.seedIds);
  const needsReviewKeep = policy.needsReviewOnly
    ? collectNeedsReviewKeepSet(source)
    : null;

  function isIdVisible(id: string): boolean {
    if (!projected.ids.has(id)) return false;
    if (allowed && !allowed.has(id)) return false;
    if (!passLayer(id, source, policy.layers)) return false;
    if (needsReviewKeep && !needsReviewKeep.has(id)) return false;
    return true;
  }

  function expandableKids(id: string): string[] {
    return [...(source.containsChildren.get(id) ?? [])].filter(isIdVisible);
  }

  const selectedId = selection.selectedId;
  const upstreamIds = selectedId
    ? collectDirected(
        selectedId,
        source.edges,
        new Set(['depends_on', 'prerequisite', 'contains']),
        'upstream',
      )
    : new Set<string>();
  const downstreamIds = selectedId
    ? collectDirected(
        selectedId,
        source.edges,
        new Set(['depends_on', 'prerequisite', 'contains']),
        'downstream',
      )
    : new Set<string>();

  const highlightIds = selectedId
    ? (() => {
        const set = new Set<string>([selectedId]);
        for (const id of upstreamIds) set.add(id);
        if (policy.highlightScope === 'both') {
          for (const id of downstreamIds) set.add(id);
        }
        return set;
      })()
    : null;

  const nodes: SceneNode[] = [];
  for (const id of projected.ids) {
    if (!isIdVisible(id)) continue;
    const feature = source.featureById.get(id);
    if (feature) {
      const kids = expandableKids(id);
      const childTotal = kids.length;
      const childShown = kids.filter((cid) => projected.ids.has(cid)).length;
      const selected = selectedId === id;
      let visual: NodeVisual = 'normal';
      if (highlightIds) {
        if (selected) visual = 'selected';
        else if (highlightIds.has(id)) visual = 'path';
        else visual = 'dim';
      }
      nodes.push({
        id,
        title: feature.title,
        kind: resolveNodeKind(feature),
        cluster: resolveCluster(id, seedSet, source.containsParentOf),
        priority: feature.priority,
        reviewStatus: feature.reviewStatus,
        childTotal,
        childShown,
        canExpand: childShown < childTotal,
        visual,
        needsReview: nodeNeedsReview(feature),
      });
      continue;
    }
    const mention = source.mentions.find((m) => m.id === id);
    if (mention && policy.layers.page) {
      const kids = expandableKids(id);
      const childTotal = kids.length;
      const childShown = kids.filter((cid) => projected.ids.has(cid)).length;
      const selected = selectedId === id;
      let visual: NodeVisual = 'normal';
      if (highlightIds) {
        if (selected) visual = 'selected';
        else if (highlightIds.has(id)) visual = 'path';
        else visual = 'dim';
      }
      nodes.push({
        id,
        title: mention.label,
        kind: 'page',
        cluster: 'page',
        priority: 'P3',
        reviewStatus: mention.reviewStatus,
        childTotal,
        childShown,
        canExpand: childShown < childTotal,
        visual,
        needsReview: nodeNeedsReview(mention),
      });
    }
  }

  const edges: SceneEdge[] = [];
  for (const e of source.edges) {
    if (!isIdVisible(e.from) || !isIdVisible(e.to)) continue;
    const isContains = e.rel === 'contains';
    const touchesHighlight =
      Boolean(highlightIds) &&
      highlightIds!.has(e.from) &&
      highlightIds!.has(e.to) &&
      edgeOnHighlightPath(
        e,
        selectedId,
        upstreamIds,
        downstreamIds,
        policy.highlightScope,
      );
    if (!highlightIds && e.rel === 'related') continue;

    let opacity = isContains ? 0.55 : 0.85;
    let lineWidth = isContains ? 1.4 : 1.8;
    let showLabel = false;
    if (highlightIds) {
      if (touchesHighlight) {
        lineWidth = 2.8;
        opacity = 1;
        showLabel = true;
      } else if (isContains) {
        opacity = 0.12;
      } else {
        opacity = 0.06;
      }
    }
    edges.push({
      id: e.id,
      source: e.from,
      target: e.to,
      rel: e.rel,
      touchesHighlight,
      showLabel,
      opacity,
      lineWidth,
    });
  }

  return { nodes, edges, upstreamIds, downstreamIds };
}

export function resolveTitle(source: GraphSource, id: string): string {
  return (
    source.featureById.get(id)?.title ??
    source.mentions.find((m) => m.id === id)?.label ??
    id
  );
}

export function reviewLabel(status: string): string {
  if (status === 'pending') return '待审';
  if (status === 'accepted') return '已接受';
  if (status === 'rejected') return '已拒绝';
  return status;
}

function priorityWeight(p: string): number {
  if (p === 'P0') return 4;
  if (p === 'P1') return 3;
  if (p === 'P2') return 2;
  return 1;
}

function adjacencyFrom(
  edges: KnowledgeGraphEdge[],
  rel: KnowledgeFeatureEdgeRel,
  dir: 'forward' | 'backward',
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const e of edges) {
    if (e.rel !== rel) continue;
    const from = dir === 'forward' ? e.from : e.to;
    const to = dir === 'forward' ? e.to : e.from;
    if (!map.has(from)) map.set(from, new Set());
    map.get(from)!.add(to);
  }
  return map;
}

function pickSeedModules(
  features: KnowledgeGraphFeatureNode[],
  edges: KnowledgeGraphEdge[],
  cap: number,
): { seedIds: string[]; legacyFlat: boolean } {
  if (features.length === 0) return { seedIds: [], legacyFlat: false };

  const parentOf = adjacencyFrom(edges, 'contains', 'backward');
  const childCount = adjacencyFrom(edges, 'contains', 'forward');
  const degree = new Map<string, number>();
  for (const n of features) degree.set(n.id, 0);
  for (const e of edges) {
    degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
    degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
  }

  const score = (n: KnowledgeGraphFeatureNode) =>
    (childCount.get(n.id)?.size ?? 0) * 4 +
    (degree.get(n.id) ?? 0) * 2 +
    n.confidence * 2 +
    priorityWeight(n.priority);

  const modules = features.filter((n) => resolveNodeKind(n) === 'module');
  if (modules.length > 0) {
    modules.sort((a, b) => score(b) - score(a));
    return {
      seedIds: modules.slice(0, Math.min(cap, modules.length)).map((n) => n.id),
      legacyFlat: false,
    };
  }

  const modularRoots = features.filter(
    (n) =>
      (parentOf.get(n.id)?.size ?? 0) === 0 &&
      (childCount.get(n.id)?.size ?? 0) > 0,
  );
  const plainRoots = features.filter(
    (n) => (parentOf.get(n.id)?.size ?? 0) === 0,
  );
  const pool = (
    modularRoots.length > 0
      ? modularRoots
      : plainRoots.length > 0
        ? plainRoots
        : features
  ).slice();
  pool.sort((a, b) => score(b) - score(a));
  return {
    seedIds: pool.slice(0, Math.min(cap, pool.length)).map((n) => n.id),
    legacyFlat: true,
  };
}

function collectNeedsReviewKeepSet(source: GraphSource): Set<string> {
  const keep = new Set<string>();
  for (const f of source.features) {
    if (!nodeNeedsReview(f)) continue;
    keep.add(f.id);
    let p = source.containsParentOf.get(f.id);
    while (p) {
      keep.add(p);
      p = source.containsParentOf.get(p);
    }
  }
  for (const m of source.mentions) {
    if (!nodeNeedsReview(m)) continue;
    keep.add(m.id);
    let p = source.containsParentOf.get(m.id);
    while (p) {
      keep.add(p);
      p = source.containsParentOf.get(p);
    }
  }
  return keep;
}
