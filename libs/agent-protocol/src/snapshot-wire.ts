import type {
  A11yCategory,
  A11yNode,
  A11yRole,
  ActionReveal,
  PageRegion,
  PageRegionAction,
  PageSnapshot,
} from './snapshot';

/** 与进模型投影共用的行格式说明 */
export const SNAPSHOT_TREE_FORMAT =
  'indent2 role "name" #uid [clk|hov|val=|st=|cat=|lv=]';

const CATEGORIES = new Set<A11yCategory>(['action', 'content', 'structure']);
const REVEALS = new Set<ActionReveal>(['hover', 'menu', 'none']);

/**
 * 将结构化节点编码为紧凑缩进文本（线协议 / 模型视图）。
 */
export function encodeA11yTree(
  tree: A11yNode[],
  options: { maxNameLen?: number } = {},
): string {
  const maxNameLen = options.maxNameLen ?? 120;
  if (!tree.length) return '';
  const forest = buildForest(tree);
  const lines: string[] = [];
  function walk(nodes: BuildNode[], depth: number) {
    for (const n of nodes) {
      lines.push(formatNodeLine(n.node, maxNameLen, depth));
      if (n.children.length) walk(n.children, depth + 1);
    }
  }
  walk(forest, 0);
  return lines.join('\n');
}

/** 解析 treeText → A11yNode[]（depth 由缩进恢复） */
export function decodeA11yTree(treeText: string): A11yNode[] {
  const text = (treeText || '').trim();
  if (!text) return [];
  const nodes: A11yNode[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const parsed = parseNodeLine(line);
    if (parsed) nodes.push(parsed);
  }
  return nodes;
}

export function encodeRegions(
  regions: PageRegion[],
  options: { maxNameLen?: number } = {},
): string {
  const maxNameLen = options.maxNameLen ?? 120;
  const lines: string[] = [];
  for (const r of regions.slice(0, 40)) {
    lines.push(
      `region ${r.kind || 'section'} "${clip(r.name, maxNameLen)}" #${r.uid}`,
    );
    for (const a of r.actions.slice(0, 20)) {
      const bits = [
        '  act',
        `"${clip(a.name.replace(/"/g, "'"), maxNameLen)}"`,
        `#${a.uid}`,
      ];
      if (a.reveal) bits.push(`reveal=${a.reveal}`);
      bits.push(`parent=#${a.parentUid}`);
      lines.push(bits.join(' '));
    }
  }
  return lines.join('\n');
}

export function decodeRegions(regionsText: string): PageRegion[] {
  const text = (regionsText || '').trim();
  if (!text) return [];
  const regions: PageRegion[] = [];
  let current: PageRegion | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    const regionMatch = line.match(/^region\s+(\S+)\s+"([^"]*)"\s+#(\S+)\s*$/);
    if (regionMatch) {
      current = {
        uid: regionMatch[3]!,
        name: regionMatch[2]!,
        kind: parseRegionKind(regionMatch[1]!),
        actions: [],
      };
      regions.push(current);
      continue;
    }
    const actMatch = line.match(/^\s+act\s+"([^"]*)"\s+#(\S+)(.*)$/);
    if (actMatch && current) {
      const rest = actMatch[3] || '';
      const reveal = matchToken(rest, /(?:^|\s)reveal=(\S+)/);
      const parent = matchToken(rest, /(?:^|\s)parent=#(\S+)/);
      const action: PageRegionAction = {
        uid: actMatch[2]!,
        name: actMatch[1]!,
        parentUid: parent || current.uid,
      };
      if (reveal && REVEALS.has(reveal as ActionReveal)) {
        action.reveal = reveal as ActionReveal;
      }
      current.actions.push(action);
    }
  }
  return regions;
}

export interface ToWireSnapshotOptions {
  reuse?: boolean;
  maxNameLen?: number;
}

/**
 * SDK 发送前：全量 → treeText；reuse → 仅指纹元数据。
 */
export function toWireSnapshot(
  snapshot: PageSnapshot,
  options: ToWireSnapshotOptions = {},
): PageSnapshot {
  if (options.reuse) {
    return {
      route: snapshot.route,
      title: snapshot.title,
      fingerprint: snapshot.fingerprint,
      focusUid: snapshot.focusUid,
      truncated: snapshot.truncated,
      tree: [],
    };
  }
  const maxNameLen = options.maxNameLen ?? 120;
  const wire: PageSnapshot = {
    route: snapshot.route,
    title: snapshot.title,
    fingerprint: snapshot.fingerprint,
    focusUid: snapshot.focusUid,
    truncated: snapshot.truncated,
    tree: [],
    treeText: encodeA11yTree(snapshot.tree, { maxNameLen }),
  };
  if (snapshot.textOutline?.length) {
    wire.textOutline = snapshot.textOutline;
  }
  if (snapshot.regions?.length) {
    wire.regionsText = encodeRegions(snapshot.regions, { maxNameLen });
  }
  return wire;
}

/**
 * Server 入口：treeText/regionsText → 结构化 tree/regions。
 * 若已有非空 tree 则只补 regionsText。
 */
export function normalizeWireSnapshot(
  snapshot: PageSnapshot | undefined,
): PageSnapshot | undefined {
  if (!snapshot) return undefined;

  let tree = Array.isArray(snapshot.tree) ? snapshot.tree : [];
  if ((!tree.length || !tree[0]?.uid) && snapshot.treeText) {
    tree = decodeA11yTree(snapshot.treeText);
  }

  let regions = snapshot.regions;
  if ((!regions || !regions.length) && snapshot.regionsText) {
    regions = decodeRegions(snapshot.regionsText);
  }

  const out: PageSnapshot = {
    route: snapshot.route,
    fingerprint: snapshot.fingerprint,
    tree,
  };
  if (snapshot.title !== undefined) out.title = snapshot.title;
  if (snapshot.focusUid !== undefined) out.focusUid = snapshot.focusUid;
  if (snapshot.truncated !== undefined) out.truncated = snapshot.truncated;
  if (snapshot.textOutline?.length) out.textOutline = snapshot.textOutline;
  if (regions?.length) out.regions = regions;
  // 保留 treeText 供直通投影；无则可由 tree 再编码
  if (snapshot.treeText) out.treeText = snapshot.treeText;
  else if (tree.length) out.treeText = encodeA11yTree(tree);
  if (snapshot.regionsText) out.regionsText = snapshot.regionsText;
  else if (regions?.length) out.regionsText = encodeRegions(regions);

  return out;
}

interface BuildNode {
  node: A11yNode;
  children: BuildNode[];
}

function formatNodeLine(n: A11yNode, nameLen: number, depth: number): string {
  const indent = '  '.repeat(depth);
  const role = n.role || 'generic';
  const name = clip((n.name || '').replace(/"/g, "'"), nameLen);
  const parts: string[] = [`${indent}${role}`];
  if (name) parts.push(`"${name}"`);
  parts.push(`#${n.uid}`);
  if (n.clickable) parts.push('clk');
  if (n.hiddenUntilHover) parts.push('hov');
  if (n.value) {
    parts.push(`val=${clip(n.value.replace(/\s+/g, ' '), nameLen)}`);
  }
  if (n.states?.length) parts.push(`st=${n.states.join(',')}`);
  if (n.category) parts.push(`cat=${n.category}`);
  if (n.level != null) parts.push(`lv=${n.level}`);
  return parts.join(' ');
}

function parseNodeLine(line: string): A11yNode | null {
  const m = line.match(/^(\s*)(\S+)(?:\s+"([^"]*)")?\s+#(\S+)(.*)$/);
  if (!m) return null;
  const indent = m[1] || '';
  const depth = Math.floor(indent.length / 2);
  const role = m[2] as A11yRole;
  const name = m[3] ?? '';
  const uid = m[4]!;
  const rest = m[5] || '';

  const node: A11yNode = { uid, role, name, depth };
  if (/(?:^|\s)clk(?:\s|$)/.test(rest)) node.clickable = true;
  if (/(?:^|\s)hov(?:\s|$)/.test(rest)) node.hiddenUntilHover = true;
  const value = matchToken(rest, /(?:^|\s)val=(\S+)/);
  if (value) node.value = value;
  const states = matchToken(rest, /(?:^|\s)st=(\S+)/);
  if (states) {
    node.states = states.split(',').filter(Boolean) as NonNullable<
      A11yNode['states']
    >;
  }
  const cat = matchToken(rest, /(?:^|\s)cat=(\S+)/);
  if (cat && CATEGORIES.has(cat as A11yCategory)) {
    node.category = cat as A11yCategory;
  }
  const level = matchToken(rest, /(?:^|\s)lv=(\S+)/);
  if (level != null && level !== '') {
    const n = Number(level);
    if (Number.isFinite(n)) node.level = n;
  }
  return node;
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
      while (
        stack.length &&
        (stack[stack.length - 1]!.node.depth ?? 0) >= depth
      ) {
        stack.pop();
      }
      stack.push(cur);
      continue;
    }

    while (
      stack.length &&
      (stack[stack.length - 1]!.node.depth ?? 0) >= depth
    ) {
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

function parseRegionKind(raw: string): PageRegion['kind'] | undefined {
  if (raw === 'card' || raw === 'row' || raw === 'section') return raw;
  return undefined;
}

function matchToken(rest: string, re: RegExp): string | undefined {
  const m = rest.match(re);
  return m?.[1];
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
