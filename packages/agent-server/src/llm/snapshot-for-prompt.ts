import type { A11yNode, PageSnapshot } from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

export type SnapshotPromptIntent = RouteIntent | 'intent_classify';

interface ProjectOptions {
  maxTree?: number;
  maxOutline?: number;
  maxNameLen?: number;
  charBudget?: number;
  preferActions?: boolean;
}

interface CompactNode {
  uid: string;
  role: string;
  name: string;
  value?: string;
  states?: A11yNode['states'];
  category?: string;
  level?: number;
  clickable?: boolean;
  hiddenUntilHover?: boolean;
  parentUid?: string;
}

/**
 * 按意图把 PageSnapshot 投影成进模型的瘦身结构。
 * 线协议仍可带完整树；这里只控制 prompt token。
 */
export function projectSnapshotForPrompt(
  snapshot: PageSnapshot | undefined,
  intent: SnapshotPromptIntent,
): Record<string, unknown> | null {
  if (!snapshot) return null;

  const opts = optionsForIntent(intent);
  const textOutline = (snapshot.textOutline ?? [])
    .slice(0, opts.maxOutline)
    .map((line) => clip(line, opts.maxNameLen));

  const tree = selectNodes(snapshot.tree ?? [], opts).map((n) =>
    compactNode(n, opts.maxNameLen),
  );

  const projected: Record<string, unknown> = {
    route: snapshot.route,
    title: snapshot.title,
    truncated: snapshot.truncated,
    textOutline: textOutline.length ? textOutline : undefined,
    tree,
  };

  if (snapshot.focusUid) projected.focusUid = snapshot.focusUid;

  if (
    (intent === 'operate' || intent === 'navigate') &&
    snapshot.regions?.length
  ) {
    projected.regions = snapshot.regions.slice(0, 24).map((r) => ({
      uid: r.uid,
      name: clip(r.name, opts.maxNameLen),
      kind: r.kind,
      actions: r.actions.slice(0, 12).map((a) => ({
        uid: a.uid,
        name: clip(a.name, opts.maxNameLen),
        reveal: a.reveal,
        parentUid: a.parentUid,
      })),
    }));
  }

  return fitSnapshotBudget(projected, opts.charBudget);
}

/** 意图分类用的超轻预览（兼容旧 intent payload 形状） */
export function projectSnapshotIntentPreview(
  snapshot: PageSnapshot | undefined,
): Record<string, unknown> {
  const projected = projectSnapshotForPrompt(snapshot, 'intent_classify');
  if (!projected) {
    return {
      textOutlinePreview: null,
      actionNamesPreview: [],
    };
  }
  const tree = (projected.tree as CompactNode[] | undefined) ?? [];
  return {
    textOutlinePreview: projected.textOutline ?? null,
    actionNamesPreview: tree
      .filter(
        (n) =>
          n.category === 'action' ||
          n.clickable ||
          n.role === 'tab' ||
          n.role === 'menuitem' ||
          n.role === 'link' ||
          n.role === 'button',
      )
      .slice(0, 16)
      .map((n) => n.name),
  };
}

function optionsForIntent(intent: SnapshotPromptIntent): Required<ProjectOptions> {
  switch (intent) {
    case 'intent_classify':
      return {
        maxTree: 24,
        maxOutline: 8,
        maxNameLen: 60,
        charBudget: 1200,
        preferActions: true,
      };
    case 'chat':
      return {
        maxTree: 20,
        maxOutline: 10,
        maxNameLen: 60,
        charBudget: 1500,
        preferActions: true,
      };
    case 'describe_page':
      return {
        maxTree: 80,
        maxOutline: 40,
        maxNameLen: 80,
        charBudget: 5000,
        preferActions: false,
      };
    case 'operate':
    case 'navigate':
      return {
        maxTree: 100,
        maxOutline: 24,
        maxNameLen: 80,
        charBudget: 6000,
        preferActions: true,
      };
    default:
      return {
        maxTree: 60,
        maxOutline: 16,
        maxNameLen: 80,
        charBudget: 4000,
        preferActions: true,
      };
  }
}

function selectNodes(
  tree: A11yNode[],
  opts: Required<ProjectOptions>,
): A11yNode[] {
  if (tree.length <= opts.maxTree) {
    return opts.preferActions ? sortForActions(tree).slice(0, opts.maxTree) : tree;
  }

  if (!opts.preferActions) {
    // describe：正文/结构优先，仍保留一部分可点
    const content = tree.filter(
      (n) => n.category === 'content' || n.category === 'structure' || n.role === 'heading',
    );
    const actions = sortForActions(
      tree.filter(
        (n) =>
          n.category === 'action' ||
          n.clickable ||
          n.role === 'textbox' ||
          n.role === 'combobox',
      ),
    );
    const picked: A11yNode[] = [];
    const seen = new Set<string>();
    for (const n of [...content, ...actions, ...tree]) {
      if (seen.has(n.uid)) continue;
      seen.add(n.uid);
      picked.push(n);
      if (picked.length >= opts.maxTree) break;
    }
    return picked;
  }

  // operate/navigate：可点/输入优先，再补少量正文线索
  const ranked = sortForActions(tree);
  const actionsFirst = ranked.filter(
    (n) =>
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
  const filler = ranked.filter((n) => !actionsFirst.includes(n));
  const actionBudget = Math.min(opts.maxTree, Math.max(60, Math.floor(opts.maxTree * 0.75)));
  const picked = [
    ...actionsFirst.slice(0, actionBudget),
    ...filler.slice(0, opts.maxTree - Math.min(actionsFirst.length, actionBudget)),
  ];
  return picked.slice(0, opts.maxTree);
}

function sortForActions(tree: A11yNode[]): A11yNode[] {
  return [...tree].sort((a, b) => hintRank(a) - hintRank(b));
}

function hintRank(n: A11yNode): number {
  const label = (n.name || '').split('｜')[0]?.trim() || '';
  const shortVisible =
    !n.hiddenUntilHover &&
    label.length > 0 &&
    label.length <= 8 &&
    (n.clickable || n.category === 'action');
  if (shortVisible) return 0;
  if (n.role === 'textbox' || n.role === 'combobox') return 1;
  if (n.hiddenUntilHover) return 3;
  if (n.clickable || n.category === 'action') return 2;
  return 4;
}

function compactNode(n: A11yNode, maxNameLen: number): CompactNode {
  const node: CompactNode = {
    uid: n.uid,
    role: n.role,
    name: clip(n.name || '', maxNameLen),
  };
  if (n.value) node.value = clip(n.value, maxNameLen);
  if (n.states?.length) node.states = n.states;
  if (n.category) node.category = n.category;
  if (n.level != null) node.level = n.level;
  if (n.clickable) node.clickable = true;
  if (n.hiddenUntilHover) node.hiddenUntilHover = true;
  if (n.parentUid) node.parentUid = n.parentUid;
  return node;
}

function fitSnapshotBudget(
  projected: Record<string, unknown>,
  charBudget: number,
): Record<string, unknown> {
  let current = projected;
  let size = jsonSize(current);
  if (size <= charBudget) return current;

  // 1) 砍 outline
  const outline = [...((current.textOutline as string[]) ?? [])];
  while (size > charBudget && outline.length > 4) {
    outline.pop();
    current = { ...current, textOutline: outline.length ? outline : undefined };
    size = jsonSize(current);
  }

  // 2) 砍 content 节点，尽量留 action/input
  let tree = [...((current.tree as CompactNode[]) ?? [])];
  while (size > charBudget && tree.length > 24) {
    const idx = tree.findIndex(
      (n) =>
        !(
          n.category === 'action' ||
          n.clickable ||
          n.role === 'textbox' ||
          n.role === 'combobox' ||
          n.role === 'button' ||
          n.role === 'link' ||
          n.role === 'tab' ||
          n.role === 'menuitem'
        ),
    );
    if (idx < 0) break;
    tree.splice(idx, 1);
    current = { ...current, tree };
    size = jsonSize(current);
  }

  // 3) 硬裁 tree
  while (size > charBudget && tree.length > 16) {
    tree = tree.slice(0, tree.length - 8);
    current = { ...current, tree };
    size = jsonSize(current);
  }

  if (size > charBudget && current.regions) {
    const { regions: _drop, ...rest } = current;
    current = rest;
  }

  return current;
}

function jsonSize(value: unknown): number {
  return JSON.stringify(value).length;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}
