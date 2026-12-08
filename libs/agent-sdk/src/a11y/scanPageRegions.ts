import type {
  A11yNode,
  ActionReveal,
  PageRegion,
  PageRegionAction,
  PageSnapshot,
} from '@pantomime/agent-protocol';
import { inferIconActionLabel, withSectionContext } from './iconActionName';

const UID_ATTR = 'data-agent-uid';
const MAX_REGIONS = 24;
const MAX_ACTIONS_PER_REGION = 8;

/** 结构类名线索（非业务中文词表） */
const ACTION_CLASS_HINT =
  /(action|operate|toolbar|ops|btn|hover|mask|icon|tool|more|edit|del|download|export|share|add|plus|create)/i;

export interface ScanPageRegionsOptions {
  root?: ParentNode;
  /** 服务端下发的关注词，优先匹配区域名 */
  focus?: string[];
  excludeSelectors?: string[];
}

/**
 * 深扫：卡片/行 ↔ 条件操作（含 hover 才显现、纯图标）。
 * 仅在收到 enrich 后调用，不替代日常扁平扫描。
 */
export function scanPageRegions(
  options: ScanPageRegionsOptions = {},
): PageRegion[] {
  const root = options.root ?? document.body;
  const excludeSelectors = [
    '.agent-widget',
    '.agent-widget__fab',
    '[data-agent-cursor]',
    '#agent-root',
    ...(options.excludeSelectors ?? []),
  ];
  const focus = (options.focus ?? [])
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2);

  const cards = collectCardLike(root, excludeSelectors);
  const scored = cards
    .map((el) => ({
      el,
      score: scoreCard(el, focus),
    }))
    .filter((x) => x.score > 0 || focus.length === 0)
    .sort((a, b) => b.score - a.score);

  const regions: PageRegion[] = [];
  for (const { el } of scored) {
    if (regions.length >= MAX_REGIONS) break;
    const region = buildRegion(el, excludeSelectors);
    if (!region) continue;
    // 无 focus 时也要有动作或像样标题才收录
    if (!region.actions.length && region.name.length < 2) continue;
    regions.push(region);
  }

  // focus 命中优先；否则保留有条件动作的区域
  if (focus.length) {
    const focused = regions.filter((r) =>
      focus.some(
        (t) =>
          r.name.toLowerCase().includes(t) ||
          r.actions.some((a) => a.name.toLowerCase().includes(t)),
      ),
    );
    if (focused.length) return focused.slice(0, MAX_REGIONS);
  }

  return regions
    .filter((r) => r.actions.length > 0 || r.name.length >= 2)
    .slice(0, MAX_REGIONS);
}

/** 把 regions 写入快照，并把缺失动作节点并入 tree（供 uid 校验与规划） */
export function mergeRegionsIntoSnapshot(
  snapshot: PageSnapshot,
  regions: PageRegion[],
): PageSnapshot {
  if (!regions.length) return snapshot;

  const existing = new Set(snapshot.tree.map((n) => n.uid));
  const extra: A11yNode[] = [];

  for (const region of regions) {
    if (!existing.has(region.uid)) {
      extra.push({
        uid: region.uid,
        role: 'generic',
        name: region.name,
        category: 'content',
        clickable: true,
        depth: 10,
      });
      existing.add(region.uid);
    }
    for (const action of region.actions) {
      if (existing.has(action.uid)) {
        const node = snapshot.tree.find((n) => n.uid === action.uid);
        if (node) {
          node.parentUid = action.parentUid;
          if (action.reveal === 'hover' || action.reveal === 'menu') {
            node.hiddenUntilHover = true;
          }
          node.clickable = true;
          node.category = 'action';
        }
        continue;
      }
      extra.push({
        uid: action.uid,
        role: 'button',
        name: action.name,
        category: 'action',
        clickable: true,
        hiddenUntilHover:
          action.reveal === 'hover' || action.reveal === 'menu' || undefined,
        parentUid: action.parentUid,
        depth: 12,
      });
      existing.add(action.uid);
    }
  }

  return {
    ...snapshot,
    regions,
    tree: [...snapshot.tree, ...extra],
  };
}

function buildRegion(
  card: HTMLElement,
  excludeSelectors: string[],
): PageRegion | null {
  if (isExcluded(card, excludeSelectors)) return null;
  const uid = ensureUid(card);
  const name = resolveRegionName(card);
  const actions = collectRegionActions(card, uid, excludeSelectors);
  const kind = inferKind(card);
  return { uid, name: name || '未命名区域', kind, actions };
}

function collectRegionActions(
  card: HTMLElement,
  parentUid: string,
  excludeSelectors: string[],
): PageRegionAction[] {
  const out: PageRegionAction[] = [];
  const seen = new Set<HTMLElement>();
  const candidates = card.querySelectorAll<HTMLElement>(
    [
      'button',
      'a',
      '[role="button"]',
      '[role="link"]',
      '[role="menuitem"]',
      '[class*="action"]',
      '[class*="operate"]',
      '[class*="toolbar"]',
      '[class*="download"]',
      '[class*="export"]',
      '[title]',
      '[aria-label]',
      'i',
      'svg',
      'span',
      'div',
    ].join(','),
  );

  for (const el of Array.from(candidates)) {
    if (out.length >= MAX_ACTIONS_PER_REGION) break;
    if (seen.has(el)) continue;
    if (isExcluded(el, excludeSelectors)) continue;
    if (el === card) continue;

    const meta = resolveActionMeta(el);
    if (!meta) continue;

    const target = resolveActionTarget(el);
    if (seen.has(target)) continue;
    seen.add(el);
    seen.add(target);

    const reveal = inferReveal(target, card);
    out.push({
      uid: ensureUid(target),
      name: meta,
      reveal,
      parentUid,
    });
  }
  return out;
}

function resolveActionMeta(el: HTMLElement): string | null {
  const label = (
    el.getAttribute('aria-label') ||
    el.getAttribute('title') ||
    ''
  ).trim();
  const text = (el.innerText || el.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  const cls = el.className?.toString?.() || '';

  // 结构收录：可点 / 短文案 / 工具条 class；文案原样交给 agent，不做词表过滤
  const interactive = looksInteractive(el);
  const shortText =
    text.length >= 1 && text.length <= 16 && !/^[+\-＋]+$/.test(text);
  const classy = ACTION_CLASS_HINT.test(cls);
  const iconLabel = inferIconActionLabel(el);

  if (!interactive && !shortText && !classy && !label && !iconLabel) {
    // 图标挂在可点父级上
    if (el.tagName === 'SVG' || el.tagName === 'I' || el.tagName === 'IMG') {
      const parent = el.parentElement;
      if (parent && looksInteractive(parent)) {
        return resolveActionMeta(parent);
      }
    }
    return null;
  }

  const target = resolveActionTarget(el);
  if (label) return withSectionContext(target, clip(label, 24));
  if (iconLabel) return withSectionContext(target, iconLabel);
  if (shortText) return withSectionContext(target, clip(text, 24));
  if (interactive || classy) {
    const base = clip(text || label || iconLabel || '操作', 24);
    return withSectionContext(target, base);
  }
  return null;
}

function resolveActionTarget(el: HTMLElement): HTMLElement {
  if (looksInteractive(el)) return el;
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 4 && cur; i += 1) {
    if (looksInteractive(cur)) return cur;
    cur = cur.parentElement;
  }
  return el;
}

function looksInteractive(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'button' || tag === 'a') return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'button' || role === 'link' || role === 'menuitem') return true;
  if (el.hasAttribute('onclick')) return true;
  try {
    return window.getComputedStyle(el).cursor === 'pointer';
  } catch {
    return false;
  }
}

function inferReveal(el: HTMLElement, card: HTMLElement): ActionReveal {
  if (!isEffectivelyVisible(el)) return 'hover';
  // 父级到 card 之间有隐藏层 → hover
  let cur: HTMLElement | null = el.parentElement;
  while (cur && cur !== card) {
    if (!isEffectivelyVisible(cur)) return 'hover';
    cur = cur.parentElement;
  }
  const cls = `${el.className?.toString?.() || ''} ${el.parentElement?.className?.toString?.() || ''}`;
  if (/dropdown|popover|menu|more/i.test(cls)) return 'menu';
  return 'none';
}

function isEffectivelyVisible(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  try {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) return false;
  } catch {
    return false;
  }
  return true;
}

function collectCardLike(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const selector = [
    '[class*="card"]',
    '[class*="Card"]',
    '[class*="cert"]',
    '[class*="Cert"]',
    '[class*="item"]',
    '[class*="Item"]',
    '[class*="tile"]',
    '[class*="row"]',
    'li',
    'article',
    'section',
    '[role="listitem"]',
    '[role="row"]',
    '[role="article"]',
  ].join(',');

  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  for (const el of Array.from(root.querySelectorAll<HTMLElement>(selector))) {
    if (isExcluded(el, excludeSelectors)) continue;
    if (seen.has(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 32) continue;
    if (rect.height > 900) continue;
    // 跳过过大的页面壳
    if (el === document.body || el === document.documentElement) continue;
    seen.add(el);
    out.push(el);
    if (out.length >= 80) break;
  }
  return out;
}

function scoreCard(el: HTMLElement, focus: string[]): number {
  let score = 1;
  const text = (el.innerText || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const cls = el.className?.toString?.() || '';
  if (/card|cert|certificate|tile/i.test(cls)) score += 3;
  if (/item|row/i.test(cls)) score += 1;
  for (const t of focus) {
    if (text.includes(t)) score += 8;
  }
  if (ACTION_CLASS_HINT.test(cls)) score += 2;
  // 区域内有短操作文案（不解析语义）
  if (/\b.{1,8}\b/.test(text) && text.length < 200) score += 1;
  // 有隐藏子节点加分（更可能含 hover 操作）
  if (hasHiddenActionChild(el)) score += 4;
  return score;
}

function hasHiddenActionChild(card: HTMLElement): boolean {
  const kids = card.querySelectorAll<HTMLElement>(
    'button, a, [role="button"], [class*="action"], [class*="download"]',
  );
  for (const k of Array.from(kids).slice(0, 30)) {
    if (!isEffectivelyVisible(k)) return true;
  }
  return false;
}

function resolveRegionName(el: HTMLElement): string {
  const labelled =
    el.getAttribute('aria-label') || el.getAttribute('title') || '';
  if (labelled.trim()) return clip(labelled.trim(), 48);
  const heading = el.querySelector(
    'h1,h2,h3,h4,h5,h6,[class*="title"],[class*="name"]',
  );
  if (heading) {
    const t = (heading.textContent || '').replace(/\s+/g, ' ').trim();
    if (t.length >= 2) return clip(t, 48);
  }
  const full = (el.innerText || '').replace(/\s+/g, ' ').trim();
  return clip(full.split(/[\n|]/)[0] || full, 48);
}

function inferKind(el: HTMLElement): PageRegion['kind'] {
  const cls = el.className?.toString?.() || '';
  if (/card|tile|cert/i.test(cls)) return 'card';
  if (/row|tr/i.test(cls) || el.getAttribute('role') === 'row') return 'row';
  return 'section';
}

function isExcluded(el: HTMLElement, selectors: string[]): boolean {
  return selectors.some((sel) => {
    try {
      return el.matches(sel) || Boolean(el.closest(sel));
    } catch {
      return false;
    }
  });
}

function ensureUid(el: HTMLElement): string {
  const existing = el.getAttribute(UID_ATTR);
  if (existing) return existing;
  const uid = `r-${Math.random().toString(36).slice(2, 10)}`;
  el.setAttribute(UID_ATTR, uid);
  return uid;
}

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
}
