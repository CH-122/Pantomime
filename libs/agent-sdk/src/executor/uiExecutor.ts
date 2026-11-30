import type { AgentAct, ManifestStep } from '@pantomime/agent-protocol';
import { CursorOverlay } from '../cursor/CursorOverlay';

export interface UiExecutorOptions {
  routerPush?: (route: string) => void | Promise<void>;
  hostActions?: Record<
    string,
    (args: Record<string, unknown>) => Promise<unknown> | unknown
  >;
  /** 单步超时（毫秒） */
  stepTimeoutMs?: number;
}

interface StylePatch {
  el: HTMLElement;
  props: Array<{ name: string; value: string; priority: string }>;
}

/** 驱动宿主 DOM / 路由 / hostActions：支持 v2 单步 act 与 v1 整段 steps */
export class UiExecutor {
  private cursor: CursorOverlay;
  private readonly stepTimeoutMs: number;
  private cursorAlive = true;
  /** 为绕过 CSS :hover 而临时写入的样式，需在后续动作前清理 */
  private hoverStylePatches: StylePatch[] = [];
  private hoverClassTargets: HTMLElement[] = [];
  /** 本次揭开并打标的节点，供扫描收录（不依赖文案硬匹配） */
  private revealedEls: HTMLElement[] = [];
  private hoverStyleEl: HTMLStyleElement | null = null;
  /** 最近一次强制 hover 的作用域，清场时补 leave */
  private lastHoverScope: HTMLElement | null = null;

  constructor(private readonly options: UiExecutorOptions = {}) {
    this.cursor = new CursorOverlay();
    this.stepTimeoutMs = options.stepTimeoutMs ?? 8000;
  }

  async runSteps(
    steps: ManifestStep[],
    args: Record<string, unknown>,
  ): Promise<void> {
    this.beginCursor();
    try {
      for (const step of steps) {
        await withTimeout(
          this.runManifestStep(step, args),
          this.stepTimeoutMs,
          `步骤超时：${step.stepId} (${step.action})`,
        );
      }
    } finally {
      await this.endCursor();
    }
  }

  /** 执行单步 act（闭环中调用；光标由 begin/end 管理） */
  async runAct(act: AgentAct, args: Record<string, unknown> = {}): Promise<void> {
    await withTimeout(
      this.runAgentAct(act, { ...args, ...(act.args ?? {}) }),
      this.stepTimeoutMs,
      `动作超时：${act.action}`,
    );
  }

  beginCursor() {
    if (!this.cursorAlive) {
      this.cursor = new CursorOverlay();
      this.cursorAlive = true;
    }
    this.cursor.show();
  }

  async endCursor() {
    this.dismissPageChrome({ hard: true });
    if (!this.cursorAlive) return;
    await this.cursor.hide();
    this.cursor.destroy();
    this.cursorAlive = false;
  }

  destroy() {
    this.dismissPageChrome({ hard: true });
    if (!this.cursorAlive) return;
    this.cursor.destroy();
    this.cursorAlive = false;
  }

  private async runManifestStep(
    step: ManifestStep,
    args: Record<string, unknown>,
  ): Promise<void> {
    const act: AgentAct = {
      action: step.action,
      uid: undefined,
      text: step.paramBinding ? String(args[step.paramBinding] ?? '') : undefined,
      route: step.route,
      hostAction: step.hostAction,
      description: step.description,
      sensitivity: step.sensitivity,
    };
    // v1：用 data-agent-id 作定位
    if (step.anchor) {
      await this.runByStableId(step, args);
      return;
    }
    await this.runAgentAct(act, args);
  }

  private async runByStableId(
    step: ManifestStep,
    args: Record<string, unknown>,
  ): Promise<void> {
    switch (step.action) {
      case 'navigate':
        await this.navigate(step.route ?? '/');
        return;
      case 'click': {
        const el = await this.requireStable(step.anchor);
        await this.cursor.moveTo(el);
        await this.cursor.playClick();
        el.click();
        return;
      }
      case 'fill': {
        const el = await this.requireStable(step.anchor);
        const key = step.paramBinding;
        if (!key) throw new Error(`fill 步骤缺少 paramBinding：${step.stepId}`);
        const value = args[key];
        if (value === undefined || value === null) {
          throw new Error(`缺少参数：${key}`);
        }
        await this.cursor.moveTo(el);
        await this.cursor.playClick();
        this.fillElement(el, String(value));
        return;
      }
      case 'waitFor': {
        const el = await this.requireStable(step.anchor);
        await this.cursor.moveTo(el);
        return;
      }
      case 'hostInvoke': {
        const name = step.hostAction;
        if (!name) throw new Error(`hostInvoke 缺少 hostAction：${step.stepId}`);
        const fn = this.options.hostActions?.[name];
        if (!fn) throw new Error(`未注册 hostAction：${name}`);
        await fn(args);
        return;
      }
      default:
        throw new Error(`未知步骤动作：${(step as ManifestStep).action}`);
    }
  }

  private async runAgentAct(
    act: AgentAct,
    args: Record<string, unknown>,
  ): Promise<void> {
    switch (act.action) {
      case 'navigate': {
        const before = capturePageMarker();
        await this.navigate(act.route ?? '/');
        // 跳转后只软清理，避免 Escape 打断路由
        this.dismissPageChrome({ hard: false });
        await settleAfterAct(before);
        return;
      }
      case 'hover': {
        const el = await this.requireUid(act.uid);
        await ensureInViewport(el);
        const target = resolveClickable(el);
        await this.simulateHover(target);
        return;
      }
      case 'click': {
        const el = await this.requireUid(act.uid);
        await ensureInViewport(el);
        // 若有 parentUid（regions 深扫），先强制揭开父卡片
        const parentUid =
          typeof act.args?.parentUid === 'string'
            ? act.args.parentUid
            : undefined;
        if (parentUid) {
          try {
            const parent = await this.requireUid(parentUid);
            await ensureInViewport(parent);
            await this.simulateHover(parent);
          } catch {
            /* 父节点找不到则退回自身揭开 */
          }
        }
        // CSS :hover 不会被虚拟事件触发 → 强制揭开后再点
        await this.ensureRevealed(el);
        const target = resolveClickable(el);
        forceVisible(target, this.hoverStylePatches);
        await this.cursor.moveTo(target);
        await this.cursor.playClick();
        const before = capturePageMarker();
        target.click();
        // 菜单项点击后禁止立刻 Escape/空白点击，否则会取消跳转
        this.dismissPageChrome({ hard: false });
        await settleAfterAct(before);
        return;
      }
      case 'fill': {
        const el = await this.requireUid(act.uid);
        await ensureInViewport(el);
        const value = act.text ?? '';
        await this.cursor.moveTo(el);
        await this.cursor.playClick();
        this.fillElement(el, value);
        this.dismissPageChrome({ hard: false });
        return;
      }
      case 'waitFor': {
        const el = await this.requireUid(act.uid);
        await ensureInViewport(el);
        await this.cursor.moveTo(el);
        return;
      }
      case 'hostInvoke': {
        const name = act.hostAction;
        if (!name) throw new Error('hostInvoke 缺少 hostAction');
        const fn = this.options.hostActions?.[name];
        if (!fn) throw new Error(`未注册 hostAction：${name}`);
        await fn({ ...args, ...(act.args ?? {}) });
        return;
      }
      default:
        throw new Error(`未知动作：${(act as AgentAct).action}`);
    }
  }

  /**
   * 页面内无法注入「真实鼠标」：CSS :hover / 部分监听 isTrusted 的逻辑不会被
   * dispatchEvent 触发。因此采用：
   * 1) 虚拟光标演示
   * 2) 派发 pointer/mouse 合成事件（兼容部分 JS 监听）
   * 3) 强制揭开卡片内隐藏操作（绕过纯 CSS :hover）
   */
  private async simulateHover(el: HTMLElement): Promise<void> {
    // 换目标前软收起上一轮强制揭开（不用 Escape，避免关掉刚要操作的菜单）
    this.dismissPageChrome({ hard: false });
    await ensureInViewport(el);
    const scope = resolveHoverScope(el);
    this.lastHoverScope = scope;
    await this.cursor.moveTo(scope);
    dispatchSyntheticHover(scope);
    dispatchSyntheticHover(el);
    this.ensureHoverStylesheet();
    // 整行揭开隐藏操作，并 data-agent-revealed 供下一轮扫描收录
    forceRowHoverReveal(
      scope,
      this.hoverStylePatches,
      this.hoverClassTargets,
      this.revealedEls,
    );
    await wait(480);
  }

  /**
   * 收起强制揭开态。
   * - soft（默认）：leave + 清 CSS，不打断刚触发的菜单跳转
   * - hard：额外 Escape + 角落 click，仅在整轮结束时用
   */
  dismissPageChrome(options: { hard?: boolean } = {}) {
    const hard = options.hard === true;
    if (this.lastHoverScope?.isConnected) {
      dispatchSyntheticLeave(this.lastHoverScope);
    }
    for (const el of [...this.hoverClassTargets]) {
      if (el.isConnected) dispatchSyntheticLeave(el);
    }
    this.clearForcedHover();
    this.lastHoverScope = null;
    if (!hard) return;
    try {
      const keyOpts: KeyboardEventInit = {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      };
      document.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
      document.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
      const opts: MouseEventInit = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: 2,
        clientY: 2,
        button: 0,
      };
      const target = document.documentElement;
      target.dispatchEvent(new MouseEvent('mousedown', opts));
      target.dispatchEvent(new MouseEvent('mouseup', opts));
      target.dispatchEvent(new MouseEvent('click', opts));
    } catch {
      /* ignore */
    }
  }

  /** 通用兜底：只针对已打标节点，不绑定业务 class 名 */
  private ensureHoverStylesheet() {
    if (this.hoverStyleEl?.isConnected) return;
    const style = document.createElement('style');
    style.setAttribute('data-agent-hover-css', '1');
    style.textContent = `
[data-agent-revealed="1"] {
  opacity: 1 !important;
  visibility: visible !important;
  pointer-events: auto !important;
  clip: auto !important;
  clip-path: none !important;
}
`;
    document.documentElement.appendChild(style);
    this.hoverStyleEl = style;
  }

  /** 若目标当前不可见，先对祖先行/卡片做强制揭开 */
  private async ensureRevealed(el: HTMLElement): Promise<void> {
    if (isEffectivelyVisible(el)) {
      forceVisible(el, this.hoverStylePatches);
      // 仍揭开所在行，避免点删除前又被藏住
      const scope = resolveHoverScope(el);
      if (scope !== el) {
        this.ensureHoverStylesheet();
        forceRowHoverReveal(
          scope,
          this.hoverStylePatches,
          this.hoverClassTargets,
          this.revealedEls,
        );
      }
      return;
    }
    const scope = resolveHoverScope(el);
    await this.simulateHover(scope);
    forceVisible(el, this.hoverStylePatches);
  }

  private clearForcedHover() {
    for (const patch of this.hoverStylePatches) {
      for (const prop of patch.props) {
        patch.el.style.setProperty(prop.name, prop.value, prop.priority);
      }
    }
    this.hoverStylePatches = [];
    for (const el of this.hoverClassTargets) {
      el.classList.remove(
        'is-hover',
        'hover',
        'is-hovered',
        'hovering',
        'agent-forced-hover',
      );
      el.removeAttribute('data-agent-forced-hover');
    }
    this.hoverClassTargets = [];
    for (const el of this.revealedEls) {
      el.removeAttribute('data-agent-revealed');
    }
    this.revealedEls = [];
    if (this.hoverStyleEl) {
      this.hoverStyleEl.remove();
      this.hoverStyleEl = null;
    }
  }

  private async navigate(route: string) {
    if (this.options.routerPush) {
      await this.options.routerPush(route);
      return;
    }
    const url = new URL(route, window.location.origin);
    window.history.pushState({}, '', url.pathname + url.search + url.hash);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }

  private async requireUid(uid?: string): Promise<HTMLElement> {
    if (!uid) throw new Error('动作缺少 uid');
    const selector = `[data-agent-uid="${cssEscape(uid)}"]`;
    const deadline = Date.now() + Math.min(this.stepTimeoutMs, 5000);
    while (Date.now() < deadline) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) return el;
      await wait(80);
    }
    throw new Error(`未找到节点：${selector}`);
  }

  private async requireStable(anchor?: string): Promise<HTMLElement> {
    if (!anchor) throw new Error('步骤缺少 anchor');
    const selector = `[data-agent-id="${cssEscape(anchor)}"]`;
    const deadline = Date.now() + Math.min(this.stepTimeoutMs, 5000);
    while (Date.now() < deadline) {
      const el = document.querySelector<HTMLElement>(selector);
      if (el) return el;
      await wait(80);
    }
    throw new Error(`未找到锚点：${selector}`);
  }

  private fillElement(el: HTMLElement, value: string) {
    const control =
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
        ? el
        : el.querySelector<
            HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
          >('input, textarea, select');

    if (control) {
      control.focus();
      control.value = value;
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
      control.dispatchEvent(
        new InputEvent('input', { bubbles: true, data: value }),
      );
      return;
    }
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    throw new Error('目标不是可填写控件');
  }
}

/** 文案节点不可点时，向上找可点祖先（菜单/Tab） */
function resolveClickable(el: HTMLElement): HTMLElement {
  if (isLikelyClickable(el)) return el;
  let cur: HTMLElement | null = el.parentElement;
  for (let i = 0; i < 5 && cur; i += 1) {
    if (isLikelyClickable(cur)) return cur;
    cur = cur.parentElement;
  }
  return el;
}

function isLikelyClickable(el: HTMLElement): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === 'button' || tag === 'a') return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (
    role === 'button' ||
    role === 'link' ||
    role === 'tab' ||
    role === 'menuitem'
  ) {
    return true;
  }
  if (el.hasAttribute('onclick')) return true;
  const cls = el.className?.toString?.() || '';
  if (/el-menu-item|el-tabs__item|menu-item|nav-item|tab-item|ant-menu-item|ant-tabs-tab/i.test(cls)) {
    return true;
  }
  try {
    return window.getComputedStyle(el).cursor === 'pointer';
  } catch {
    return false;
  }
}

function isEffectivelyVisible(el: HTMLElement): boolean {
  if (el.hidden) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  if (Number(style.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width >= 1 && rect.height >= 1;
}

function dispatchSyntheticHover(el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  const clientX = rect.left + Math.max(rect.width / 2, 1);
  const clientY = rect.top + Math.max(rect.height / 2, 1);
  const opts: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX,
    clientY,
    buttons: 0,
  };
  // 注意：合成事件 isTrusted=false，不会激活 CSS :hover
  el.dispatchEvent(new PointerEvent('pointerenter', { ...opts, pointerId: 1, pointerType: 'mouse' }));
  el.dispatchEvent(new PointerEvent('pointerover', { ...opts, pointerId: 1, pointerType: 'mouse' }));
  el.dispatchEvent(new MouseEvent('mouseenter', opts));
  el.dispatchEvent(new MouseEvent('mouseover', opts));
  el.dispatchEvent(new MouseEvent('mousemove', opts));
}

function dispatchSyntheticLeave(el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  const clientX = rect.left + Math.max(rect.width / 2, 1);
  const clientY = rect.top + Math.max(rect.height / 2, 1);
  const opts: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX,
    clientY,
    buttons: 0,
  };
  el.dispatchEvent(
    new PointerEvent('pointerout', { ...opts, pointerId: 1, pointerType: 'mouse' }),
  );
  el.dispatchEvent(
    new PointerEvent('pointerleave', { ...opts, pointerId: 1, pointerType: 'mouse' }),
  );
  el.dispatchEvent(new MouseEvent('mouseout', opts));
  el.dispatchEvent(new MouseEvent('mouseleave', opts));
}

interface PageMarker {
  href: string;
  fingerprint: string;
}

function capturePageMarker(): PageMarker {
  return { href: location.href, fingerprint: domFingerprint() };
}

function domFingerprint(): string {
  const main =
    document.querySelector('main') ||
    document.querySelector('#app') ||
    document.querySelector('#root') ||
    document.body;
  const textLen = (main?.textContent || '').replace(/\s+/g, ' ').trim().length;
  return [
    location.pathname + location.search,
    document.title,
    String(main?.childElementCount ?? 0),
    String(textLen),
  ].join('|');
}

/**
 * click/navigate 后等待页面变化稳定。
 * 有变化：短等后返回；约 900ms 无变化：视为页内操作；上限 3.5s（慢 SPA）。
 */
async function settleAfterAct(before: PageMarker): Promise<void> {
  const start = Date.now();
  const maxMs = 3500;
  const noChangeReturnMs = 900;
  while (Date.now() - start < maxMs) {
    const href = location.href;
    const fp = domFingerprint();
    if (href !== before.href || fp !== before.fingerprint) {
      await wait(200);
      const stableHref = location.href;
      const stableFp = domFingerprint();
      const mid = Date.now();
      while (Date.now() - mid < 600) {
        await wait(80);
        if (location.href === stableHref && domFingerprint() === stableFp) {
          return;
        }
      }
      return;
    }
    if (Date.now() - start >= noChangeReturnMs) return;
    await wait(80);
  }
}

/**
 * 通用：找到应揭开的作用域。
 * 规则：操作区经常不在标题叶子下，而在「同一列表行」的隐藏兄弟子树中。
 * → 选最近的、已包含隐藏可点/短操作子树的祖先；否则退回外层行形态容器。
 */
function resolveHoverScope(el: HTMLElement): HTMLElement {
  const chain: HTMLElement[] = [];
  let cur: HTMLElement | null = el;
  for (let i = 0; i < 10 && cur; i += 1) {
    if (cur === document.body || cur === document.documentElement) break;
    chain.push(cur);
    cur = cur.parentElement;
  }

  // 1) 祖先中「子树里已有隐藏操作」的最近节点（覆盖兄弟隐藏槽）
  for (const node of chain) {
    if (hasLatentOperationArea(node)) return node;
  }

  // 2) 行/块形态：取尽量外层，避免停在仅含标题的内层
  let fallback: HTMLElement | null = null;
  for (const node of chain) {
    if (looksLikeRowContainer(node)) fallback = node;
  }
  return fallback ?? el;
}

function looksLikeRowContainer(el: HTMLElement): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  const tag = el.tagName.toLowerCase();
  const rect = el.getBoundingClientRect();
  if (tag === 'li' || role === 'listitem' || role === 'row' || role === 'article') {
    return true;
  }
  // 几何启发式：横向列表行（不依赖业务 class）
  return rect.width >= 160 && rect.height >= 36 && rect.height <= 240;
}

/**
 * 通用：子树是否含「当前不可见、但像可操作入口」的节点。
 * 只看 display/可见性 + button/短文案结构，不绑业务 class / 文案词表。
 */
function hasLatentOperationArea(el: HTMLElement): boolean {
  for (const node of Array.from(el.querySelectorAll<HTMLElement>('*'))) {
    if (isEffectivelyVisible(node)) continue;

    if (
      node.matches('button, a, [role="button"], [role="link"], [role="menuitem"]')
    ) {
      return true;
    }

    // 隐藏容器内挂了可点子节点
    if (
      isDisplayNone(node) &&
      node.querySelector('button, a, [role="button"], [role="link"]')
    ) {
      return true;
    }

    // 隐藏的短文案叶子（具体点哪个由 agent 判断）
    if ((isDisplayNone(node) || !isEffectivelyVisible(node)) && isShortLeafLabel(node)) {
      return true;
    }
  }
  return false;
}

function isDisplayNone(el: HTMLElement | null): boolean {
  if (!el) return false;
  try {
    return window.getComputedStyle(el).display === 'none';
  } catch {
    return false;
  }
}

/**
 * 绕过 CSS :hover：在整行内把「当前不可见」的子节点全部揭开并打标。
 * 列表行体量小，不依赖文案词表；下一轮扫描靠 data-agent-revealed 收录，agent 再决策。
 */
function forceRowHoverReveal(
  scope: HTMLElement,
  patches: StylePatch[],
  classTargets: HTMLElement[],
  revealedEls: HTMLElement[],
) {
  markHoverClass(scope, classTargets);
  forceVisible(scope, patches);
  markRevealed(scope, revealedEls);
  if (scope.parentElement) {
    markHoverClass(scope.parentElement, classTargets);
  }

  const candidates = Array.from(scope.querySelectorAll<HTMLElement>('*'));
  for (const node of candidates) {
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'br') continue;

    const hidden = !isEffectivelyVisible(node);
    const shortLeaf = isShortLeafLabel(node);

    // 行内隐藏节点一律揭开；短文案叶子即使已在布局里也打标，方便快照收录
    if (!hidden && !shortLeaf) continue;

    if (hidden) {
      forceVisible(node, patches);
      let cur: HTMLElement | null = node.parentElement;
      for (let i = 0; i < 5 && cur && cur !== scope; i += 1) {
        if (!isEffectivelyVisible(cur)) {
          forceVisible(cur, patches);
          markRevealed(cur, revealedEls);
        }
        cur = cur.parentElement;
      }
    }
    markRevealed(node, revealedEls);
  }
}

function isShortLeafLabel(el: HTMLElement): boolean {
  if (el.children.length > 2) return false;
  const own = Array.from(el.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim())
    .join('');
  const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
  const text = own || aria;
  return text.length >= 1 && text.length <= 12;
}

function markRevealed(el: HTMLElement, revealedEls: HTMLElement[]) {
  if (el.getAttribute('data-agent-revealed') === '1') return;
  el.setAttribute('data-agent-revealed', '1');
  revealedEls.push(el);
}

/** 不在视口内则滚入中央，再交互 */
async function ensureInViewport(el: HTMLElement): Promise<void> {
  const margin = 72;
  const rect = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const fullyVisible =
    rect.width >= 1 &&
    rect.height >= 1 &&
    rect.top >= margin &&
    rect.bottom <= vh - margin &&
    rect.left >= 0 &&
    rect.right <= vw;
  if (fullyVisible) return;

  try {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
  } catch {
    el.scrollIntoView(true);
  }
  await wait(220);
}

function markHoverClass(el: HTMLElement, classTargets: HTMLElement[]) {
  el.classList.add('is-hover', 'hover', 'is-hovered', 'agent-forced-hover');
  el.setAttribute('data-agent-forced-hover', 'true');
  classTargets.push(el);
}

function forceVisible(el: HTMLElement, patches: StylePatch[]) {
  const style = window.getComputedStyle(el);
  const props: StylePatch['props'] = [];

  function set(name: string, value: string) {
    props.push({
      name,
      value: el.style.getPropertyValue(name),
      priority: el.style.getPropertyPriority(name),
    });
    el.style.setProperty(name, value, 'important');
  }

  // display:none：多可点子节点时用 flex，否则 block（通用，不绑 class 名）
  if (style.display === 'none') {
    const clickableKids = el.querySelectorAll(
      'button, a, [role="button"], [role="link"]',
    ).length;
    set('display', clickableKids >= 2 ? 'flex' : 'block');
  }
  if (style.visibility === 'hidden') set('visibility', 'visible');
  if (Number(style.opacity) === 0) set('opacity', '1');
  if (style.pointerEvents === 'none') set('pointer-events', 'auto');
  // 有些用 transform/height/clip/字号藏按钮
  if (style.height === '0px') set('height', 'auto');
  if (style.maxHeight === '0px') set('max-height', '200px');
  if (style.width === '0px') set('width', 'auto');
  if (style.fontSize === '0px') set('font-size', '13px');
  if (style.overflow === 'hidden' && (style.height === '0px' || style.maxHeight === '0px')) {
    set('overflow', 'visible');
  }
  if (style.clipPath && style.clipPath !== 'none') set('clip-path', 'none');
  if (style.transform && style.transform !== 'none' && /scale\s*\(\s*0/.test(style.transform)) {
    set('transform', 'none');
  }
  const rect = el.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) {
    set('min-width', '12px');
    set('min-height', '12px');
  }

  if (props.length) {
    patches.push({ el, props });
  }
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}


function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function cssEscape(value: string) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}
