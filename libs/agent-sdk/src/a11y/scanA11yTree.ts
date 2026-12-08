import type {
  A11yCategory,
  A11yNode,
  A11yRole,
  PageSnapshot,
} from '@pantomime/agent-protocol';
import { resolveIconActionName, withSectionContext } from './iconActionName';
import { normalizeRoute, resolveCurrentRoute } from '../route/routeUtils';

const UID_ATTR = 'data-agent-uid';
const STABLE_ATTR = 'data-agent-id';
const MAX_NODES = 240;
const MAX_TEXT_OUTLINE = 50;
const MAX_NAME_LEN = 160;
const MAX_SAME_ACTION = 3;

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  '[role="button"]',
  '[role="link"]',
  '[role="textbox"]',
  '[role="searchbox"]',
  '[role="checkbox"]',
  '[role="combobox"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="radio"]',
  '[role="spinbutton"]',
  // 日期/时间面板：格子必须进交互扫描，否则只能填只读框却选不了天
  '[role="gridcell"]',
  '[role="cell"]',
  '[role="grid"] [role="gridcell"]',
  '[role="listbox"] [role="option"]',
  '[contenteditable="true"]',
].join(',');

const STRUCTURE_SELECTOR = [
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  '[role="heading"]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  'nav',
  'main',
  'aside',
  'header',
  'footer',
  'article',
  'section',
  '[role="navigation"]',
  '[role="main"]',
  '[role="complementary"]',
  '[role="region"]',
  '[role="form"]',
  'form',
].join(',');

const CONTENT_SELECTOR = [
  'p',
  'li',
  'dt',
  'dd',
  'th',
  'td',
  'label',
  'legend',
  'caption',
  'figcaption',
  'blockquote',
  'pre',
  '[role="listitem"]',
  '[role="cell"]',
  '[role="gridcell"]',
  '[role="columnheader"]',
  '[role="rowheader"]',
  '[role="status"]',
  '[role="alert"]',
  '[role="img"]',
  'img[alt]',
].join(',');

export interface ScanA11yOptions {
  root?: ParentNode;
  maxNodes?: number;
  excludeSelectors?: string[];
  /** 指定当前逻辑路由（优先于 getRoute 与 location） */
  route?: string;
  /** 自定义读取宿主逻辑路由 */
  getRoute?: () => string;
}

/**
 * 扫描当前页：操作控件 + 结构 + 语义正文 + SPA 常见 div/span 文案块。
 * 同名按钮会限流，避免「已结束」刷屏占满快照。
 */
export function scanA11yTree(options: ScanA11yOptions = {}): PageSnapshot {
  const root = options.root ?? document.body;
  const maxNodes = options.maxNodes ?? MAX_NODES;
  const excludeSelectors = [
    '.agent-widget',
    '.agent-widget__fab',
    '[data-agent-cursor]',
    '#agent-root',
    ...(options.excludeSelectors ?? []),
  ];

  const actionEls = filterVisible(
    Array.from(root.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR)),
    excludeSelectors,
  );
  const structureEls = filterVisible(
    Array.from(root.querySelectorAll<HTMLElement>(STRUCTURE_SELECTOR)),
    excludeSelectors,
  );
  const semanticContentEls = filterVisible(
    Array.from(root.querySelectorAll<HTMLElement>(CONTENT_SELECTOR)),
    excludeSelectors,
  );
  const spaTextEls = filterVisible(
    collectSpaTextBlocks(root, excludeSelectors),
    excludeSelectors,
  );
  // hover 才显现的操作，平时 isVisible=false
  const hoverActionEls = collectHoverOnlyActions(root, excludeSelectors);
  // 执行器刚揭开并打标的节点（不依赖文案/颜色硬匹配）
  const revealedEls = collectRevealedActions(root, excludeSelectors);
  // 打开中的日期/时间面板格子（年/月/日），优先收录
  const pickerCellEls = filterVisible(
    collectPickerPanelCells(root, excludeSelectors),
    excludeSelectors,
  );
  // 短文案操作：常是 span/div + 颜色/pointer
  const textActionEls = filterVisible(
    collectTextActions(root, excludeSelectors),
    excludeSelectors,
  );

  // 表单输入提前收录，避免大页正文占满 maxNodes 后丢 textarea
  const formFieldEls = actionEls.filter(isFormFieldElement);
  const otherActionEls = actionEls.filter((el) => !isFormFieldElement(el));

  // 优先：结构 → 表单输入 → 揭开/短操作 → 条件操作 → 正文 → 其它可点
  const ordered: Array<{
    el: HTMLElement;
    prefer?: A11yCategory;
    hiddenUntilHover?: boolean;
  }> = [
    ...structureEls.map((el) => ({ el, prefer: 'structure' as const })),
    ...formFieldEls.map((el) => ({ el, prefer: 'action' as const })),
    ...pickerCellEls.map((el) => ({ el, prefer: 'action' as const })),
    ...revealedEls.map((el) => ({ el, prefer: 'action' as const })),
    ...textActionEls.map((el) => ({ el, prefer: 'action' as const })),
    ...hoverActionEls.map((el) => ({
      el,
      prefer: 'action' as const,
      hiddenUntilHover: true,
    })),
    ...semanticContentEls.map((el) => ({ el, prefer: 'content' as const })),
    ...spaTextEls.map((el) => ({ el, prefer: 'content' as const })),
    ...otherActionEls.map((el) => ({ el, prefer: 'action' as const })),
  ];

  const tree: A11yNode[] = [];
  const seenEl = new Set<HTMLElement>();
  const seenText = new Set<string>();
  const actionNameCount = new Map<string, number>();
  let truncated = false;
  let suppressedActions = 0;

  for (const { el, prefer, hiddenUntilHover } of ordered) {
    if (seenEl.has(el)) continue;
    if (isExcluded(el, excludeSelectors)) continue;
    // hover 隐藏项：不要求当前可见
    if (!hiddenUntilHover && !isVisible(el)) continue;
    if (hiddenUntilHover && !isPresentInDom(el)) continue;

    // hover 隐藏的下载按钮：uid 留在自身；其它 SPA 文案可提升到父级菜单
    const click = hiddenUntilHover
      ? {
          target: el,
          clickable: true,
          roleHint: 'button' as A11yRole,
        }
      : resolveClickTarget(el);
    const target = click.target;
    if (seenEl.has(target) && target !== el) continue;

    let role = resolveRole(target);
    if (click.clickable && click.roleHint) {
      role = click.roleHint;
    }
    let category = resolveCategory(role, target);
    // SPA 文本块默认 content；若可点则升级为 action
    if (prefer === 'content' && !isInteractiveRole(role) && !click.clickable) {
      category = 'content';
    }
    if (click.clickable && !isInteractiveRole(role)) {
      category = 'action';
      role = click.roleHint || 'link';
    }
    if (hiddenUntilHover) {
      category = 'action';
      role = 'button';
    }

    const nameSource = category === 'action' ? el : target;
    let name =
      resolveName(
        nameSource,
        category === 'action' ? 'content' : category,
      ).trim() || resolveName(target, category).trim();
    const interactive = category === 'action';

    // 纯图标按钮：无可见文案时用图标形态推断，并附区块标题
    if (interactive && !name) {
      name =
        resolveIconActionName(nameSource) ||
        resolveIconActionName(target) ||
        '';
    } else if (interactive && name && name.length <= 6) {
      name = withSectionContext(target, name);
    }

    if (!interactive && !name) continue;
    if (interactive && !name && !hasValue(target)) continue;

    if (category === 'content' || category === 'structure') {
      const key = normalizeKey(name);
      if (key.length < 2) continue;
      if (seenText.has(key)) continue;
      if (isNestedRedundant(el, tree)) continue;
      if (category === 'structure' && role === 'region' && !name) continue;
      seenText.add(key);
    }

    if (category === 'action') {
      const key = normalizeKey(name || fallbackName(target, role));
      const count = actionNameCount.get(key) ?? 0;
      if (count >= MAX_SAME_ACTION) {
        suppressedActions += 1;
        continue;
      }
      actionNameCount.set(key, count + 1);
    }

    if (tree.length >= maxNodes) {
      truncated = true;
      break;
    }

    seenEl.add(el);
    seenEl.add(target);
    const uid = ensureUid(target);
    const node: A11yNode = {
      uid,
      role:
        category === 'content' && (role === 'generic' || role === 'text')
          ? 'text'
          : role,
      name: enrichActionName(
        target,
        name || fallbackName(target, role),
        category,
      ),
      depth: depthFrom(target, root),
      category,
    };
    if (click.clickable || category === 'action') {
      node.clickable = true;
    }
    if (hiddenUntilHover) {
      node.hiddenUntilHover = true;
      node.clickable = true;
    }

    const level = headingLevel(target, node.role);
    if (level) node.level = level;

    const value = readValue(target);
    if (value !== undefined) node.value = value;

    const states = readStates(target);
    if (states.length > 0) node.states = states;

    const stableId = target.getAttribute(STABLE_ATTR);
    if (stableId) node.stableId = stableId;

    tree.push(node);
  }

  if (suppressedActions > 0) {
    truncated = true;
  }

  tree.sort((a, b) => compareByDomOrder(a.uid, b.uid, a.depth, b.depth));

  const textOutline = buildTextOutline(tree, suppressedActions);
  const focusUid = resolveFocusUid();
  const route = options.route
    ? normalizeRoute(options.route)
    : resolveCurrentRoute(options.getRoute);

  return {
    route,
    title: document.title || undefined,
    focusUid,
    fingerprint: fingerprintOf(route, tree),
    tree,
    textOutline: textOutline.length ? textOutline : undefined,
    truncated: truncated || undefined,
  };
}

/**
 * 收集「仅 hover 父级才显示」的操作入口。
 * 典型：.row:hover .show{display:block} 内的 button——平时 display:none 但仍在 DOM。
 */
function collectHoverOnlyActions(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  function push(el: HTMLElement) {
    if (seen.has(el) || isExcluded(el, excludeSelectors)) return;
    if (!isPresentInDom(el)) return;
    if (isVisible(el)) return;
    seen.add(el);
    out.push(el);
  }

  // 1) 直接可点但当前不可见（含 display:none 祖先下的 button）
  const interactives = root.querySelectorAll<HTMLElement>(
    'button, a, [role="button"], [role="link"], [role="menuitem"]',
  );
  for (const el of Array.from(interactives)) {
    push(el);
    if (out.length >= 40) return out;
  }

  // 2) display:none 槽位里的短文案
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('*'))) {
    if (out.length >= 40) break;
    try {
      if (window.getComputedStyle(el).display !== 'none') continue;
    } catch {
      continue;
    }
    for (const child of Array.from(
      el.querySelectorAll<HTMLElement>('button, a, [role="button"], span, div'),
    )) {
      if (looksLikeLatentAction(child) || child.matches('button, a')) {
        push(child);
        if (out.length >= 40) return out;
      }
    }
  }

  // 3) 其它结构候选
  const candidates = root.querySelectorAll<HTMLElement>(
    '[class*="action"], [class*="operate"], [title], [aria-label], span, i',
  );
  for (const el of Array.from(candidates)) {
    if (out.length >= 40) break;
    if (!looksLikeLatentAction(el)) continue;
    push(el);
  }
  return out;
}

/** 执行器 hover 揭开后打标的节点，优先进入快照供 agent 决策 */
function collectRevealedActions(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const out: HTMLElement[] = [];
  const nodes = root.querySelectorAll<HTMLElement>('[data-agent-revealed="1"]');
  for (const el of Array.from(nodes)) {
    if (isExcluded(el, excludeSelectors)) continue;
    if (!isPresentInDom(el)) continue;
    // 优先短文案/可点叶子，避免把整行容器当按钮
    const text = (ownLeafText(el) || el.getAttribute('aria-label') || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text.length > 24) continue;
    if (
      text.length === 0 &&
      !el.matches('button, a, [role="button"], [role="link"]')
    ) {
      continue;
    }
    out.push(el);
    if (out.length >= 40) break;
  }
  return out;
}

/** 可能是 hover 才显现的操作入口（无业务词表） */
function looksLikeLatentAction(el: HTMLElement): boolean {
  if (
    el.matches('button, a, [role="button"], [role="link"], [role="menuitem"]')
  ) {
    return true;
  }
  const cls = el.className?.toString?.() || '';
  if (/action|operate|toolbar|ops|btn|hover|mask|icon|tool/i.test(cls)) {
    return true;
  }
  if (el.getAttribute('aria-label') || el.getAttribute('title')) return true;
  const name = (ownLeafText(el) || el.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (name.length >= 1 && name.length <= 12 && el.children.length <= 2) {
    return true;
  }
  try {
    return window.getComputedStyle(el).cursor === 'pointer';
  } catch {
    return false;
  }
}

/**
 * DOM 仍在且可被揭开（允许 display:none / 零尺寸，只要有父级占位）。
 */
function isPresentInDom(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  // 允许 display:none：enrich / forceVisible 可揭开
  const rect = el.getBoundingClientRect();
  if (rect.width >= 1 || rect.height >= 1) return true;
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 5 && cur; i += 1) {
    const pr = cur.getBoundingClientRect();
    if (pr.width >= 8 && pr.height >= 8) return true;
    cur = cur.parentElement;
  }
  return false;
}

/**
 * 解析真实可点目标：文案在子节点、点击在父级菜单/Tab 上很常见。
 */
function resolveClickTarget(el: HTMLElement): {
  target: HTMLElement;
  clickable: boolean;
  roleHint?: A11yRole;
} {
  if (el.matches(INTERACTIVE_SELECTOR) || looksClickable(el)) {
    return {
      target: el,
      clickable: true,
      roleHint: inferClickRole(el),
    };
  }
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 5 && cur; i += 1) {
    if (cur.matches(INTERACTIVE_SELECTOR) || looksClickable(cur)) {
      return {
        target: cur,
        clickable: true,
        roleHint: inferClickRole(cur),
      };
    }
    cur = cur.parentElement;
  }
  return { target: el, clickable: false };
}

function looksClickable(el: HTMLElement): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (
    role === 'button' ||
    role === 'link' ||
    role === 'tab' ||
    role === 'menuitem' ||
    role === 'menuitemradio' ||
    role === 'menuitemcheckbox' ||
    role === 'option' ||
    role === 'spinbutton' ||
    role === 'gridcell' ||
    role === 'cell'
  ) {
    return true;
  }
  if (el.tagName === 'A' && el.hasAttribute('href')) return true;
  if (el.tagName === 'BUTTON') return true;
  if (el.hasAttribute('onclick')) return true;
  const tabIndex = el.getAttribute('tabindex');
  if (tabIndex !== null && tabIndex !== '-1') return true;

  // 日历网格里的日单元格（td / 短数字），即使没有 role=gridcell
  if (isLikelyPickerCell(el)) return true;

  // 结构启发：导航/列表容器内的短文案可点项（不绑组件库 class）
  if (isLikelyNavOrMenuItem(el)) return true;

  try {
    const style = window.getComputedStyle(el);
    const text = (ownLeafText(el) || visibleText(el)).trim();
    if (text.length > 0 && text.length <= 24) {
      if (style.cursor === 'pointer') return true;
      // 短文案 + 非灰强调色（链接/危险色等），具体含义交给 agent
      if (text.length <= 10 && isEmphaticColor(style.color)) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/** 在 tablist / menu / navigation 内的短文案叶子 → 可当操作项 */
function isLikelyNavOrMenuItem(el: HTMLElement): boolean {
  const landmark = el.closest(
    '[role="tablist"], [role="menu"], [role="menubar"], [role="listbox"], nav, [role="navigation"]',
  );
  if (!(landmark instanceof HTMLElement)) return false;
  const text = (ownLeafText(el) || visibleText(el)).replace(/\s+/g, ' ').trim();
  if (text.length < 1 || text.length > 24) return false;
  if (el.children.length > 3) return false;
  try {
    const style = window.getComputedStyle(el);
    if (style.pointerEvents === 'none') return false;
    if (style.cursor === 'pointer') return true;
    const tabIndex = el.getAttribute('tabindex');
    if (tabIndex !== null) return true;
    // 导航里短文案叶子，哪怕 cursor 默认也常可点
    return text.length <= 16;
  } catch {
    return true;
  }
}

/** 脱离文档流的浮层（fixed，或 absolute 且挂在 body）——对齐执行器，不绑组件库 class */
function isDetachedOverlay(el: HTMLElement): boolean {
  try {
    let cur: HTMLElement | null = el;
    for (let i = 0; i < 10 && cur; i += 1) {
      const style = window.getComputedStyle(cur);
      if (style.position === 'fixed') return true;
      if (
        style.position === 'absolute' &&
        (cur.parentElement === document.body ||
          cur.parentElement === document.documentElement)
      ) {
        return true;
      }
      cur = cur.parentElement;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** 是否在「浮起的」选择面板内（grid/listbox/dialog），不靠组件库 class */
function isInsidePickerPanel(el: HTMLElement): boolean {
  const panel = el.closest(
    '[role="dialog"], [aria-modal="true"], [role="listbox"], [role="menu"], [role="grid"], [role="tree"], [popover]',
  );
  if (panel instanceof HTMLElement) {
    return (
      isDetachedOverlay(panel) ||
      Boolean(panel.closest('[role="dialog"], [aria-modal="true"]'))
    );
  }
  // 无 ARIA 的传送门：祖先本身是脱离文档流、且像日期面板
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 12 && cur; i += 1) {
    if (looksLikePickerOverlay(cur)) return true;
    cur = cur.parentElement;
  }
  return false;
}

/** 通用启发：表格/网格中的年/月/日或带 aria-selected 的格子 → 可选日期单元 */
function isLikelyPickerCell(el: HTMLElement): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'gridcell' || role === 'option' || role === 'cell') return true;
  if (el.getAttribute('aria-selected') != null && isInsidePickerPanel(el)) {
    return true;
  }
  if (!isInsidePickerPanel(el)) return false;

  const text = (ownLeafText(el) || visibleText(el)).replace(/\s+/g, ' ').trim();
  if (!isPickerCellLabel(text)) return false;

  const tag = el.tagName.toLowerCase();
  if (tag === 'td' || tag === 'th' || tag === 'a' || tag === 'button') {
    try {
      const style = window.getComputedStyle(el);
      if (style.pointerEvents === 'none' && tag === 'td') {
        // 部分组件把事件挂在内部 a/button，td 可能 pointer-events 特殊；仍算格子
        return Boolean(
          el.querySelector('a, button, [role="button"], div, span'),
        );
      }
      if (style.pointerEvents === 'none') return false;
      return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** 年(2024) / 月(8月|八月) / 日(1-31) */
function isPickerCellLabel(text: string): boolean {
  if (!text || text.length > 12) return false;
  if (/^\d{1,2}$/.test(text)) return true;
  if (/^\d{4}$/.test(text)) return true;
  if (/^\d{1,2}\s*月$/.test(text)) return true;
  if (/^[一二三四五六七八九十]+月$/.test(text)) return true;
  if (/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*$/i.test(text)) {
    return true;
  }
  return false;
}

function isAgentScanChrome(el: HTMLElement): boolean {
  return Boolean(
    el.closest(
      '[data-agent-cursor], [data-agent-shadow-root], [data-agent-uid-root], .agent-widget',
    ) || el.hasAttribute('data-agent-shadow-root'),
  );
}

/** 无 ARIA 的传送门候选：body 直系及其下一层 */
function collectStructuralOverlayCandidates(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const roots = [document.body, document.documentElement];
  for (const root of roots) {
    if (!root) continue;
    for (const child of Array.from(root.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (isAgentScanChrome(child)) continue;
      out.push(child);
      for (const nested of Array.from(child.children)) {
        if (nested instanceof HTMLElement && !isAgentScanChrome(nested)) {
          out.push(nested);
        }
      }
    }
  }
  return out;
}

/** 像日期/时间选择面板：脱离文档流 + 足够多的年/月/日格子 */
function looksLikePickerOverlay(el: HTMLElement): boolean {
  if (!isVisible(el)) return false;
  if (!isDetachedOverlay(el)) return false;
  try {
    const rect = el.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) return false;
  } catch {
    return false;
  }
  const candidates = el.querySelectorAll<HTMLElement>(
    '[role="gridcell"], [role="option"], [role="cell"], td, th',
  );
  let labeled = 0;
  for (const cell of Array.from(candidates)) {
    const text = (ownLeafText(cell) || visibleText(cell))
      .replace(/\s+/g, ' ')
      .trim();
    if (isPickerCellLabel(text) || cell.getAttribute('aria-selected') != null) {
      labeled += 1;
      if (labeled >= 3) return true;
    }
  }
  return false;
}

function resolveScanDocument(root: ParentNode): Document {
  if (root instanceof Document) return root;
  if (root instanceof Element) return root.ownerDocument;
  return document;
}

/** 打开中的选择面板根：ARIA 浮层 + 无 ARIA 传送门结构（含挂到 body 的传送门） */
function collectPickerPanelRoots(root: ParentNode): HTMLElement[] {
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const doc = resolveScanDocument(root);
  // 日期面板常 teleport 到 body，不能只在业务 root 子树里找
  const searchRoot: ParentNode = doc.body ?? root;

  function push(el: HTMLElement | null) {
    if (!el || seen.has(el) || !isVisible(el)) return;
    seen.add(el);
    out.push(el);
  }

  const ariaNodes = searchRoot.querySelectorAll<HTMLElement>(
    [
      '[role="dialog"]',
      '[role="alertdialog"]',
      '[aria-modal="true"]',
      '[popover]',
      '[role="listbox"]',
      '[role="menu"]',
      '[role="tree"]',
      '[role="grid"]',
    ].join(','),
  );

  for (const el of Array.from(ariaNodes)) {
    if (el.hasAttribute('popover')) {
      try {
        if (!el.matches(':popover-open')) continue;
      } catch {
        continue;
      }
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (
      role === 'grid' ||
      role === 'listbox' ||
      role === 'menu' ||
      role === 'tree'
    ) {
      if (
        !isDetachedOverlay(el) &&
        !el.closest('[role="dialog"], [aria-modal="true"]')
      ) {
        continue;
      }
    }
    push(el);
  }

  for (const el of collectStructuralOverlayCandidates()) {
    if (looksLikePickerOverlay(el)) push(el);
  }

  return out;
}

/** 从打开的日期/时间面板收集可选格子，保证年/月/日进 action 快照 */
function collectPickerPanelCells(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const out: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  function push(el: HTMLElement | null) {
    if (!el || seen.has(el) || isExcluded(el, excludeSelectors)) return;
    if (!isVisible(el)) return;
    seen.add(el);
    out.push(el);
  }

  for (const panel of collectPickerPanelRoots(root)) {
    const cells = panel.querySelectorAll<HTMLElement>(
      '[role="gridcell"], [role="option"], [role="cell"], td, th',
    );
    for (const cell of Array.from(cells)) {
      if (cell.getAttribute('aria-disabled') === 'true') continue;
      if (cell.hasAttribute('disabled')) continue;
      const text = (ownLeafText(cell) || visibleText(cell))
        .replace(/\s+/g, ' ')
        .trim();
      if (
        !isPickerCellLabel(text) &&
        cell.getAttribute('aria-selected') == null
      ) {
        continue;
      }
      // 优先内部可点叶子，便于命中把监听挂在 a/button 上的组件
      const leaf = cell.matches(
        'a, button, [role="button"], [role="gridcell"], [role="option"]',
      )
        ? cell
        : cell.querySelector<HTMLElement>(
            'a, button, [role="button"], [role="gridcell"], [role="option"]',
          ) || cell;
      push(leaf);
      if (out.length >= 80) return out;
    }
  }
  return out;
}

/**
 * 收集可见的短文案候选操作（结构启发式，无业务词表）。
 * 是否真正推进目标由服务端 agent 决策。
 */
function collectTextActions(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const out: HTMLElement[] = [];
  const candidates = root.querySelectorAll<HTMLElement>(
    'span, div, a, p, label, em, strong, i, b, button',
  );
  for (const el of Array.from(candidates)) {
    if (isExcluded(el, excludeSelectors)) continue;
    if (!isVisible(el)) continue;
    const text = (ownLeafText(el) || '').replace(/\s+/g, ' ').trim();
    if (text.length < 1 || text.length > 10) continue;
    if (el.children.length > 2) continue;

    if (!looksClickable(el) && !looksClickable(el.parentElement || el)) {
      continue;
    }
    const target = looksClickable(el) ? el : el.parentElement || el;
    if (out.includes(target)) continue;
    out.push(target);
    if (out.length >= 60) break;
  }
  return out;
}

function isEmphaticColor(color: string): boolean {
  const m = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return false;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  // 饱和度够高的非灰文本色（蓝链、红警告等都算）
  return max - min >= 40 && max >= 120;
}

function inferClickRole(el: HTMLElement): A11yRole {
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'tab') return 'tab';
  if (
    role === 'menuitem' ||
    role === 'menuitemradio' ||
    role === 'menuitemcheckbox'
  ) {
    return 'menuitem';
  }
  if (role === 'button') return 'button';
  if (role === 'link') return 'link';
  if (role === 'gridcell' || role === 'option' || role === 'spinbutton') {
    return 'button';
  }
  if (isLikelyPickerCell(el)) return 'button';
  // 结构：落在 tablist / menu 内时推断角色，不绑 class
  if (el.closest('[role="tablist"]')) return 'tab';
  if (el.closest('[role="menu"], [role="menubar"]')) return 'menuitem';
  if (el.tagName === 'BUTTON') return 'button';
  if (el.tagName === 'A') return 'link';
  return 'link';
}

/**
 * SPA 常见：标题/描述在 div、span 上，没有 p/h/li。
 * 取「叶子文本容器」——自身有可读文本，且子元素不再含大段独立文本块。
 */
function collectSpaTextBlocks(
  root: ParentNode,
  excludeSelectors: string[],
): HTMLElement[] {
  const out: HTMLElement[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const el = node as HTMLElement;
      if (isExcluded(el, excludeSelectors)) return NodeFilter.FILTER_REJECT;
      const tag = el.tagName.toLowerCase();
      if (
        tag === 'script' ||
        tag === 'style' ||
        tag === 'svg' ||
        tag === 'path' ||
        tag === 'noscript'
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      // 跳过交互控件本体（另通道收集）
      if (el.matches(INTERACTIVE_SELECTOR)) return NodeFilter.FILTER_SKIP;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const candidates: HTMLElement[] = [];
  let current = walker.nextNode() as HTMLElement | null;
  while (current) {
    candidates.push(current);
    current = walker.nextNode() as HTMLElement | null;
  }

  for (const el of candidates) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    // 只从常见文本载体取，避免每个 wrapper 都进树
    if (
      ![
        'div',
        'span',
        'p',
        'label',
        'strong',
        'em',
        'b',
        'i',
        'small',
        'em',
        'td',
        'th',
        'li',
        'h1',
        'h2',
        'h3',
        'h4',
        'h5',
        'h6',
      ].includes(tag)
    ) {
      continue;
    }

    const text = ownLeafText(el);
    if (!isUsefulContentText(text)) continue;

    // 叶子倾向：子级没有同样合格的文本块，或子级文本几乎等于自身
    if (!isPreferableTextLeaf(el)) continue;

    out.push(el);
    if (out.length >= 120) break;
  }

  return out;
}

function ownLeafText(el: HTMLElement): string {
  // 直接文本 + 浅层内联，去掉按钮/输入
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], script, style, svg, .agent-widget',
    )
    .forEach((n) => n.remove());
  // 若仍有块级子节点，只取「本节点直接文本 + 内联」更干净
  const blockKids = clone.querySelectorAll(
    'div, p, li, section, article, ul, ol, table, tr',
  );
  if (blockKids.length > 0 && el.children.length > 0) {
    let direct = '';
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        direct += child.textContent || '';
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const childEl = child as HTMLElement;
        const ct = childEl.tagName.toLowerCase();
        if (
          ['span', 'strong', 'em', 'b', 'i', 'small', 'label', 'a'].includes(
            ct,
          ) &&
          !childEl.matches(INTERACTIVE_SELECTOR)
        ) {
          direct += childEl.innerText || childEl.textContent || '';
        }
      }
    }
    return direct.replace(/\s+/g, ' ').trim();
  }
  return (clone.innerText || clone.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isUsefulContentText(text: string): boolean {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length < 2 || t.length > 120) return false;
  // 纯符号 / 纯数字过短
  if (/^[\d\s./:-]+$/.test(t) && t.length < 4) return false;
  // 过滤无意义 UI 碎片
  if (/^(更多|收起|展开|加载中|请选择|搜索|确定|取消|关闭|×|✓)$/i.test(t)) {
    return false;
  }
  return /[\u4e00-\u9fffA-Za-z]/.test(t);
}

function isPreferableTextLeaf(el: HTMLElement): boolean {
  const selfText = ownLeafText(el);
  if (!isUsefulContentText(selfText)) return false;

  // 子元素里若已有合格文本块且文本不同，则当前更像容器，跳过
  for (const child of Array.from(el.children) as HTMLElement[]) {
    if (!(child instanceof HTMLElement)) continue;
    if (child.matches(INTERACTIVE_SELECTOR)) continue;
    const childText = ownLeafText(child);
    if (
      isUsefulContentText(childText) &&
      normalizeKey(childText) !== normalizeKey(selfText) &&
      selfText.length > childText.length + 8
    ) {
      return false;
    }
  }
  return true;
}

/** 给操作按钮补上父级卡片上下文，避免只剩「已结束」；短名优先用区块标题格式 */
function enrichActionName(
  el: HTMLElement,
  name: string,
  category: A11yCategory,
): string {
  const base = clip(name);
  if (category !== 'action') return base;
  if (base.length <= 6 || /（.+）$/.test(base)) {
    return withSectionContext(el, base);
  }
  if (base.length >= 8) return base;

  const ctx = nearbyCardContext(el);
  if (!ctx) return base;
  if (normalizeKey(ctx).includes(normalizeKey(base))) {
    return clip(ctx);
  }
  return clip(`${base}｜${ctx}`);
}

function nearbyCardContext(el: HTMLElement): string {
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 6 && cur; i += 1) {
    const text = ownLeafText(cur);
    // 卡片容器通常更长
    const full = (cur.innerText || '').replace(/\s+/g, ' ').trim();
    const candidate =
      full.length >= 6 && full.length <= 80
        ? full
        : text.length >= 6 && text.length <= 80
          ? text
          : '';
    if (
      candidate &&
      !normalizeKey(candidate).startsWith(normalizeKey(el.innerText || ''))
    ) {
      // 去掉按钮自身文案后的上下文
      const without = candidate
        .split(el.innerText || '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (without.length >= 4) return without;
    }
    // class 暗示卡片/行
    const cls = cur.className?.toString?.() || '';
    if (
      /card|item|row|cell|list/i.test(cls) &&
      full.length >= 4 &&
      full.length <= 100
    ) {
      return full;
    }
    cur = cur.parentElement;
  }
  return '';
}

function filterVisible(
  els: HTMLElement[],
  excludeSelectors: string[],
): HTMLElement[] {
  return els.filter(
    (el) =>
      !isExcluded(el, excludeSelectors) &&
      isVisible(el) &&
      !isComposerGhostControl(el),
  );
}

/** 聊天/表单测高用的隐藏只读 textarea 等，不进快照 */
function isComposerGhostControl(el: HTMLElement): boolean {
  if (
    !(el instanceof HTMLTextAreaElement) &&
    !(el instanceof HTMLInputElement)
  ) {
    return false;
  }
  if (el.tabIndex < 0 && (el.readOnly || el.hasAttribute('readonly'))) {
    return true;
  }
  const style = window.getComputedStyle(el);
  if (style.pointerEvents === 'none' && style.position === 'absolute') {
    return true;
  }
  return false;
}

function isFormFieldElement(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return ![
      'button',
      'submit',
      'reset',
      'image',
      'checkbox',
      'radio',
      'file',
      'hidden',
    ].includes(type);
  }
  if (el.isContentEditable) return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  return role === 'textbox' || role === 'searchbox' || role === 'combobox';
}

function isExcluded(el: HTMLElement, selectors: string[]): boolean {
  return selectors.some((sel) => {
    try {
      return el.closest(sel) != null;
    } catch {
      return false;
    }
  });
}

function isVisible(el: HTMLElement): boolean {
  if (el.getAttribute('aria-hidden') === 'true') return false;
  if (el.hidden) return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (Number(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 && rect.height < 1) return false;
  return true;
}

function resolveRole(el: HTMLElement): A11yRole {
  const explicit = (el.getAttribute('role') || '').toLowerCase();
  const roleMap: Record<string, A11yRole> = {
    button: 'button',
    link: 'link',
    textbox: 'textbox',
    searchbox: 'textbox',
    checkbox: 'checkbox',
    combobox: 'combobox',
    heading: 'heading',
    dialog: 'dialog',
    alertdialog: 'dialog',
    tab: 'tab',
    menuitem: 'menuitem',
    switch: 'switch',
    radio: 'radio',
    listitem: 'listitem',
    cell: 'cell',
    gridcell: 'cell',
    columnheader: 'cell',
    rowheader: 'cell',
    img: 'img',
    navigation: 'navigation',
    main: 'main',
    complementary: 'region',
    region: 'region',
    form: 'region',
    status: 'status',
    alert: 'alert',
  };
  if (explicit && roleMap[explicit]) return roleMap[explicit];

  const tag = el.tagName.toLowerCase();
  if (tag === 'button') return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'select') return 'combobox';
  if (tag === 'textarea') return 'textbox';
  if (/^h[1-6]$/.test(tag)) return 'heading';
  if (tag === 'nav') return 'navigation';
  if (tag === 'main') return 'main';
  if (
    tag === 'aside' ||
    tag === 'section' ||
    tag === 'article' ||
    tag === 'form' ||
    tag === 'header' ||
    tag === 'footer'
  ) {
    return 'region';
  }
  if (tag === 'li') return 'listitem';
  if (tag === 'td' || tag === 'th') return 'cell';
  if (tag === 'label' || tag === 'legend') return 'label';
  if (tag === 'img') return 'img';
  if (tag === 'input') {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'submit' || type === 'button' || type === 'reset')
      return 'button';
    return 'textbox';
  }
  if (el.isContentEditable) return 'textbox';
  if (el.getAttribute('aria-modal') === 'true') return 'dialog';
  return 'generic';
}

function resolveCategory(role: A11yRole, el: HTMLElement): A11yCategory {
  if (isInteractiveRole(role)) return 'action';
  if (
    role === 'heading' ||
    role === 'dialog' ||
    role === 'navigation' ||
    role === 'main' ||
    role === 'region'
  ) {
    return 'structure';
  }
  if (el.tagName === 'FORM') return 'structure';
  return 'content';
}

function isInteractiveRole(role: A11yRole): boolean {
  return (
    role === 'button' ||
    role === 'link' ||
    role === 'textbox' ||
    role === 'checkbox' ||
    role === 'combobox' ||
    role === 'tab' ||
    role === 'menuitem' ||
    role === 'switch' ||
    role === 'radio'
  );
}

function resolveName(el: HTMLElement, category: A11yCategory): string {
  const ariaLabel = el.getAttribute('aria-label');
  if (ariaLabel) return clip(ariaLabel);

  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean);
    if (parts.length) return clip(parts.join(' '));
  }

  if (el instanceof HTMLImageElement) {
    return clip(el.alt || el.title || '');
  }

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    if (el.id) {
      const label = document.querySelector(`label[for="${cssEscape(el.id)}"]`);
      if (label?.textContent) return clip(label.textContent);
    }
    const wrap = el.closest('label');
    if (wrap?.textContent) {
      const clone = wrap.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll('input, textarea, select')
        .forEach((n) => n.remove());
      const text = clone.textContent?.trim();
      if (text) return clip(text);
    }
    if (el.placeholder) return clip(el.placeholder);
    if (el.getAttribute('title')) return clip(el.getAttribute('title') || '');
    if (el.name) return clip(el.name);
  }

  if (category === 'structure') {
    const title = el.getAttribute('title');
    if (title) return clip(title);
    if (/^h[1-6]$/i.test(el.tagName) || el.getAttribute('role') === 'heading') {
      return clip(visibleText(el));
    }
    const short = firstHeadingText(el);
    if (short) return clip(short);
    return clip(el.getAttribute('aria-label') || '');
  }

  if (category === 'content') {
    const leaf = ownLeafText(el);
    if (leaf) return clip(leaf);
    return clip(contentText(el));
  }

  const title = el.getAttribute('title');
  if (title) return clip(title);
  const text = visibleText(el);
  if (text) return text;

  if (el instanceof HTMLInputElement) {
    if (el.value && (el.type === 'submit' || el.type === 'button')) {
      return clip(el.value);
    }
  }
  return '';
}

function contentText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll(
      'button, a[href], input, select, textarea, [role="button"], script, style, svg, .agent-widget',
    )
    .forEach((n) => n.remove());
  return (clone.innerText || clone.textContent || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function firstHeadingText(el: HTMLElement): string {
  const h = el.querySelector('h1, h2, h3, h4, h5, h6, [role="heading"]');
  if (!h) return '';
  return (h.textContent || '').replace(/\s+/g, ' ').trim();
}

function visibleText(el: HTMLElement): string {
  return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
}

function clip(text: string): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length > MAX_NAME_LEN) return `${t.slice(0, MAX_NAME_LEN)}…`;
  return t;
}

function fallbackName(el: HTMLElement, role: A11yRole): string {
  if (el instanceof HTMLInputElement && el.type) return `${role}:${el.type}`;
  return role;
}

function hasValue(el: HTMLElement): boolean {
  const v = readValue(el);
  return v !== undefined && v !== '';
}

function isSensitiveControl(el: HTMLElement): boolean {
  if (el instanceof HTMLInputElement) {
    const type = (el.type || '').toLowerCase();
    if (type === 'password' || type === 'hidden') return true;
    if (
      type === 'tel' &&
      /otp|code|验证码/i.test(`${el.name || ''}${el.id || ''}`)
    ) {
      return true;
    }
    const ac = (el.autocomplete || '').toLowerCase();
    if (
      ac.includes('password') ||
      ac.includes('one-time-code') ||
      ac === 'cc-number' ||
      ac === 'cc-csc' ||
      ac === 'cc-exp' ||
      ac === 'cc-exp-month' ||
      ac === 'cc-exp-year'
    ) {
      return true;
    }
  }
  const blob = [
    el.getAttribute('name') || '',
    el.id || '',
    el.getAttribute('aria-label') || '',
    el.getAttribute('placeholder') || '',
    el.getAttribute('autocomplete') || '',
  ]
    .join(' ')
    .toLowerCase();
  return /password|passwd|口令|验证码|otp|one[-_ ]?time|cvv|cvc|security.?code|card.?number|信用卡/.test(
    blob,
  );
}

function readValue(el: HTMLElement): string | undefined {
  if (isSensitiveControl(el)) {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      return el.value ? '***' : undefined;
    }
    return undefined;
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.value;
  }
  if (el instanceof HTMLSelectElement) return el.value;
  if (el.isContentEditable) return (el.textContent || '').trim();
  return undefined;
}

function readStates(el: HTMLElement): NonNullable<A11yNode['states']> {
  const states: NonNullable<A11yNode['states']> = [];
  if (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    (el instanceof HTMLInputElement && el.disabled)
  ) {
    states.push('disabled');
  }
  if (
    el.getAttribute('aria-checked') === 'true' ||
    (el instanceof HTMLInputElement && el.checked)
  ) {
    states.push('checked');
  }
  if (el.getAttribute('aria-expanded') === 'true') states.push('expanded');
  if (el.getAttribute('aria-selected') === 'true') states.push('selected');
  if (
    el.hasAttribute('required') ||
    el.getAttribute('aria-required') === 'true'
  ) {
    states.push('required');
  }
  if (
    el.hasAttribute('readonly') ||
    el.getAttribute('aria-readonly') === 'true' ||
    (el instanceof HTMLInputElement && el.readOnly) ||
    (el instanceof HTMLTextAreaElement && el.readOnly)
  ) {
    states.push('readonly');
  }
  return states;
}

function headingLevel(el: HTMLElement, role: A11yRole): number | undefined {
  if (role !== 'heading') return undefined;
  const m = el.tagName.toLowerCase().match(/^h([1-6])$/);
  if (m) return Number(m[1]);
  const aria = Number(el.getAttribute('aria-level'));
  if (aria >= 1 && aria <= 6) return aria;
  return undefined;
}

function ensureUid(el: HTMLElement): string {
  const existing = el.getAttribute(UID_ATTR);
  if (existing) return existing;
  const uid = `u${Math.random().toString(36).slice(2, 9)}`;
  el.setAttribute(UID_ATTR, uid);
  return uid;
}

function resolveFocusUid(): string | undefined {
  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    const uid = active.getAttribute(UID_ATTR);
    if (uid) return uid;
  }
  return undefined;
}

function depthFrom(el: HTMLElement, root: ParentNode): number {
  let depth = 0;
  let cur: HTMLElement | null = el;
  while (cur && cur !== root && cur.parentElement) {
    depth += 1;
    cur = cur.parentElement;
    if (depth > 40) break;
  }
  return depth;
}

function normalizeKey(name: string): string {
  return name.replace(/\s+/g, ' ').trim().toLowerCase();
}

function isNestedRedundant(el: HTMLElement, tree: A11yNode[]): boolean {
  const myText = normalizeKey(ownLeafText(el) || contentText(el));
  if (myText.length < 4) return false;
  for (const node of tree) {
    if (node.category !== 'content' && node.category !== 'structure') continue;
    const ancestor = document.querySelector(
      `[${UID_ATTR}="${cssEscape(node.uid)}"]`,
    );
    if (!(ancestor instanceof HTMLElement)) continue;
    if (!ancestor.contains(el) || ancestor === el) continue;
    const parentText = normalizeKey(node.name);
    if (!parentText) continue;
    if (parentText === myText) return true;
    if (
      parentText.includes(myText) &&
      myText.length / parentText.length > 0.6
    ) {
      return true;
    }
  }
  return false;
}

function compareByDomOrder(
  uidA: string,
  uidB: string,
  depthA?: number,
  depthB?: number,
): number {
  const ea = document.querySelector(`[${UID_ATTR}="${cssEscape(uidA)}"]`);
  const eb = document.querySelector(`[${UID_ATTR}="${cssEscape(uidB)}"]`);
  if (!ea || !eb) return (depthA ?? 0) - (depthB ?? 0);
  const pos = ea.compareDocumentPosition(eb);
  if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
  if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

function buildTextOutline(
  tree: A11yNode[],
  suppressedActions: number,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of tree) {
    if (n.category === 'action') continue;
    const line =
      n.role === 'heading' ? `${'#'.repeat(n.level ?? 2)} ${n.name}` : n.name;
    const key = normalizeKey(line);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= MAX_TEXT_OUTLINE) break;
  }
  if (suppressedActions > 0) {
    out.push(`（另有 ${suppressedActions} 个重复操作按钮已折叠）`);
  }
  return out;
}

function fingerprintOf(route: string, tree: A11yNode[]): string {
  // 必须含 uid：同结构重扫会换 uid，若指纹不变会误走 snapshotReuse / 投影缓存，导致「uid 不在 snapshot」
  const raw = `${route}|${tree
    .map((n) => `${n.uid}:${n.role}:${n.name}`)
    .join(';')}`;
  return simpleHash(raw);
}

function simpleHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function cssEscape(value: string) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}
