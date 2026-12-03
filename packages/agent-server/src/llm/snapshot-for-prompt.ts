import {
  SNAPSHOT_TREE_FORMAT,
  type A11yNode,
  type PageRegion,
  type PageSnapshot,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

export type SnapshotPromptIntent = RouteIntent | 'intent_classify';

export { SNAPSHOT_TREE_FORMAT };

/**
 * 进模型的 a11y 树为缩进文本（非 JSON 嵌套数组）。
 * 例：
 *   button "提交" #u1 clk
 *     textbox "关键词" #u2 val=hello
 * 缩进 2 空格 = 父子；#uid 供 act；clk/hov 等为紧凑标记。
 * 与线协议 treeText 同族（见 @pantomime/agent-protocol encodeA11yTree）。
 */

interface ProjectOptions {
  maxTree: number;
  maxOutline: number;
  maxNameLen: number;
  charBudget: number;
  dropContentFirst: boolean;
  includeRegions: boolean;
}

interface BuildNode {
  node: A11yNode;
  children: BuildNode[];
}

/**
 * 按意图投影快照：结构用可解析缩进字符串，体积优于 JSON 嵌套数组。
 */
export function projectSnapshotForPrompt(
  snapshot: PageSnapshot | undefined,
  intent: SnapshotPromptIntent,
): Record<string, unknown> | null {
  if (!snapshot) return null;

  const opts = optionsForIntent(intent);
  const nodes = selectNodesPreserveOrder(
    snapshot.tree ?? [],
    opts.maxTree,
    opts.dropContentFirst,
  );
  let nameLen = opts.maxNameLen;
  let outlineMax = opts.maxOutline;
  let forest = buildForest(nodes);

  let projected = buildProjected(
    snapshot,
    forest,
    nameLen,
    outlineMax,
    opts,
  );
  let size = jsonSize(projected);

  while (size > opts.charBudget && nameLen > 40) {
    nameLen = Math.max(40, Math.floor(nameLen * 0.75));
    projected = buildProjected(snapshot, forest, nameLen, outlineMax, opts);
    size = jsonSize(projected);
  }
  while (size > opts.charBudget && outlineMax > 0) {
    outlineMax = Math.max(0, outlineMax - 8);
    projected = buildProjected(snapshot, forest, nameLen, outlineMax, opts);
    size = jsonSize(projected);
  }

  while (size > opts.charBudget) {
    const before = countBuildNodes(forest);
    forest = pruneBuildForest(forest, opts.dropContentFirst);
    const after = countBuildNodes(forest);
    projected = buildProjected(snapshot, forest, nameLen, outlineMax, opts);
    size = jsonSize(projected);
    if (after >= before || after <= 24) break;
  }

  return projected;
}

/** 意图分类用的超轻预览 */
export function projectSnapshotIntentPreview(
  snapshot: PageSnapshot | undefined,
): Record<string, unknown> {
  if (!snapshot) {
    return {
      textOutlinePreview: null,
      actionNamesPreview: [],
    };
  }
  const opts = optionsForIntent('intent_classify');
  const nodes = selectNodesPreserveOrder(
    snapshot.tree ?? [],
    opts.maxTree,
    opts.dropContentFirst,
  );
  const forest = buildForest(nodes);
  const names: string[] = [];
  walkBuild(forest, (n) => {
    if (names.length >= 16) return;
    if (isActionLike(n.node)) {
      const label = (n.node.name || '').trim();
      if (label) names.push(clip(label, opts.maxNameLen));
    }
  });
  return {
    textOutlinePreview: (snapshot.textOutline ?? []).slice(0, opts.maxOutline),
    actionNamesPreview: names,
  };
}

function optionsForIntent(intent: SnapshotPromptIntent): ProjectOptions {
  switch (intent) {
    case 'intent_classify':
      return {
        maxTree: 48,
        maxOutline: 12,
        maxNameLen: 48,
        charBudget: 1800,
        dropContentFirst: true,
        includeRegions: false,
      };
    case 'chat':
      return {
        maxTree: 64,
        maxOutline: 16,
        maxNameLen: 64,
        charBudget: 2500,
        dropContentFirst: true,
        includeRegions: false,
      };
    case 'describe_page':
      return {
        maxTree: 240,
        maxOutline: 50,
        maxNameLen: 120,
        charBudget: 14000,
        dropContentFirst: false,
        includeRegions: true,
      };
    case 'operate':
    case 'navigate':
      return {
        maxTree: 240,
        maxOutline: 50,
        maxNameLen: 120,
        charBudget: 14000,
        dropContentFirst: true,
        includeRegions: true,
      };
    default:
      return {
        maxTree: 160,
        maxOutline: 32,
        maxNameLen: 100,
        charBudget: 10000,
        dropContentFirst: true,
        includeRegions: true,
      };
  }
}

function buildProjected(
  snapshot: PageSnapshot,
  forest: BuildNode[],
  nameLen: number,
  outlineMax: number,
  opts: ProjectOptions,
): Record<string, unknown> {
  const outline = (snapshot.textOutline ?? [])
    .slice(0, outlineMax)
    .map((line) => clip(line, nameLen));

  const treeText = formatForest(forest, nameLen);
  const projected: Record<string, unknown> = {
    route: snapshot.route,
    title: snapshot.title ? clip(snapshot.title, nameLen) : undefined,
    trunc: snapshot.truncated ? 1 : undefined,
    focus: snapshot.focusUid || undefined,
    outline: outline.length ? outline.join('\n') : undefined,
    treeFmt: SNAPSHOT_TREE_FORMAT,
    tree: treeText || undefined,
  };

  if (opts.includeRegions && snapshot.regions?.length) {
    const regionsText = formatRegions(snapshot.regions, nameLen);
    if (regionsText) projected.regions = regionsText;
  }

  return stripUndefined(projected);
}

function formatForest(forest: BuildNode[], nameLen: number): string {
  const lines: string[] = [];
  function walk(nodes: BuildNode[], depth: number) {
    for (const n of nodes) {
      lines.push(formatNodeLine(n.node, nameLen, depth));
      if (n.children.length) walk(n.children, depth + 1);
    }
  }
  walk(forest, 0);
  return lines.join('\n');
}

function formatNodeLine(
  n: A11yNode,
  nameLen: number,
  depth: number,
): string {
  const indent = '  '.repeat(depth);
  const role = n.role || 'generic';
  const name = clip((n.name || '').replace(/"/g, "'"), nameLen);
  const parts: string[] = [`${indent}${role}`];
  if (name) parts.push(`"${name}"`);
  parts.push(`#${n.uid}`);
  if (n.clickable) parts.push('clk');
  if (n.hiddenUntilHover) parts.push('hov');
  if (n.value) parts.push(`val=${clip(n.value.replace(/\s+/g, ' '), nameLen)}`);
  if (n.states?.length) parts.push(`st=${n.states.join(',')}`);
  if (n.category) parts.push(`cat=${n.category}`);
  if (n.level != null) parts.push(`lv=${n.level}`);
  return parts.join(' ');
}

function formatRegions(regions: PageRegion[], nameLen: number): string {
  const lines: string[] = [];
  for (const r of regions.slice(0, 40)) {
    lines.push(
      `region ${r.kind || 'section'} "${clip(r.name, nameLen)}" #${r.uid}`,
    );
    for (const a of r.actions.slice(0, 20)) {
      const bits = [
        '  act',
        `"${clip(a.name.replace(/"/g, "'"), nameLen)}"`,
        `#${a.uid}`,
      ];
      if (a.reveal) bits.push(`reveal=${a.reveal}`);
      bits.push(`parent=#${a.parentUid}`);
      lines.push(bits.join(' '));
    }
  }
  return lines.join('\n');
}

function selectNodesPreserveOrder(
  tree: A11yNode[],
  maxTree: number,
  dropContentFirst: boolean,
): A11yNode[] {
  if (tree.length <= maxTree) return tree;

  const keep = new Set<string>();
  if (dropContentFirst) {
    for (const n of tree) {
      if (isActionLike(n)) keep.add(n.uid);
    }
    for (const n of tree) {
      if (keep.size >= maxTree) break;
      keep.add(n.uid);
    }
  } else {
    for (const n of tree) {
      if (
        n.category === 'content' ||
        n.category === 'structure' ||
        n.role === 'heading' ||
        isActionLike(n)
      ) {
        keep.add(n.uid);
      }
    }
    for (const n of tree) {
      if (keep.size >= maxTree) break;
      keep.add(n.uid);
    }
  }

  const ordered = tree.filter((n) => keep.has(n.uid));
  return ordered.length <= maxTree ? ordered : ordered.slice(0, maxTree);
}

function buildForest(nodes: A11yNode[]): BuildNode[] {
  const byUid = new Map<string, BuildNode>();
  for (const n of nodes) {
    byUid.set(n.uid, { node: n, children: [] });
  }

  const roots: BuildNode[] = [];
  const stack: BuildNode[] = [];
  const attached = new Set<string>();

  for (const n of nodes) {
    const cur = byUid.get(n.uid)!;
    const depth = n.depth ?? 0;

    if (n.parentUid && byUid.has(n.parentUid) && n.parentUid !== n.uid) {
      byUid.get(n.parentUid)!.children.push(cur);
      attached.add(n.uid);
      while (stack.length && (stack[stack.length - 1]!.node.depth ?? 0) >= depth) {
        stack.pop();
      }
      stack.push(cur);
      continue;
    }

    while (stack.length && (stack[stack.length - 1]!.node.depth ?? 0) >= depth) {
      stack.pop();
    }
    if (stack.length) {
      stack[stack.length - 1]!.children.push(cur);
    } else {
      roots.push(cur);
    }
    attached.add(n.uid);
    stack.push(cur);
  }

  for (const n of nodes) {
    if (!attached.has(n.uid)) {
      roots.push(byUid.get(n.uid)!);
    }
  }

  return roots;
}

function pruneBuildForest(
  nodes: BuildNode[],
  dropContentFirst: boolean,
): BuildNode[] {
  const out: BuildNode[] = [];
  for (const n of nodes) {
    const children = pruneBuildForest(n.children, dropContentFirst);
    const keepSelf =
      !dropContentFirst ||
      isActionLike(n.node) ||
      n.node.category === 'structure' ||
      n.node.role === 'heading' ||
      n.node.role === 'dialog' ||
      n.node.role === 'navigation' ||
      n.node.role === 'main' ||
      n.node.role === 'region' ||
      children.length > 0;

    if (
      dropContentFirst &&
      n.node.category === 'content' &&
      !isActionLike(n.node) &&
      children.length === 0
    ) {
      continue;
    }
    if (!keepSelf) continue;
    out.push({ node: n.node, children });
  }
  return out;
}

function isActionLike(n: A11yNode): boolean {
  return Boolean(
    n.category === 'action' ||
      n.clickable ||
      n.hiddenUntilHover ||
      n.role === 'textbox' ||
      n.role === 'combobox' ||
      n.role === 'checkbox' ||
      n.role === 'switch' ||
      n.role === 'radio' ||
      n.role === 'tab' ||
      n.role === 'menuitem' ||
      n.role === 'button' ||
      n.role === 'link',
  );
}

function countBuildNodes(nodes: BuildNode[]): number {
  let n = 0;
  walkBuild(nodes, () => {
    n += 1;
  });
  return n;
}

function walkBuild(
  nodes: BuildNode[],
  visit: (n: BuildNode) => void,
): void {
  for (const n of nodes) {
    visit(n);
    walkBuild(n.children, visit);
  }
}

function stripUndefined(
  obj: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function jsonSize(value: unknown): number {
  return JSON.stringify(value).length;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
