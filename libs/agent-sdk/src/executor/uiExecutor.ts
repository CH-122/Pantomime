import type { AgentAct } from '@pantomime/agent-protocol';
import { CursorOverlay } from '../cursor/CursorOverlay';
import {
  extractSpaHashRoute,
  isSpaHashRoutingLocation,
  normalizeRoute,
  resolveCurrentRoute,
} from '../route/routeUtils';

export interface UiExecutorOptions {
  routerPush?: (route: string) => void | Promise<void>;
  getRoute?: () => string;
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

/** 驱动宿主 DOM / 路由 / hostActions：单步 act */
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

  /** 执行单步 act（闭环中调用；光标由 begin/end 管理） */
  async runAct(
    act: AgentAct,
    args: Record<string, unknown> = {},
  ): Promise<void> {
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
    // 不在此处 show：避免尚未 moveTo 时出现在默认停靠点（观感像「飞到角落」）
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

  private async runAgentAct(
    act: AgentAct,
    args: Record<string, unknown>,
  ): Promise<void> {
    switch (act.action) {
      case 'navigate': {
        // SPA：有 uid 时点入口链接（步骤语义是导航）；无 uid 再走路由推送
        if (act.uid) {
          await this.runAgentAct({ ...act, action: 'click' }, args);
          return;
        }
        const before = capturePageMarker(this.options.getRoute);
        await this.navigate(act.route ?? '/');
        // 先等路由落地，再 hard 收起，避免 Escape 抢在跳转前
        await settleAfterAct(before, this.options.getRoute);
        this.dismissPageChrome({ hard: true });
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
        const before = capturePageMarker(this.options.getRoute);

        // 面板内的年/月/日格子：只点格子本身，禁止再走「打开选择器」逻辑
        // （否则 closest(date-picker) 会命中面板容器，变成 focus 输入框）
        if (isInsidePickerPanel(target) || isPickerCellElement(target)) {
          const cell = resolvePickerCellTarget(target);
          await this.cursor.moveTo(cell);
          await this.cursor.playClick();
          pointerClick(cell, { focus: false });
          this.dismissPageChrome({ hard: false });
          await settleAfterAct(before, this.options.getRoute);
          await wait(220);
          return;
        }

        const trigger = resolvePickerTrigger(target);
        const clickedInNav = isInsideHostNav(trigger);
        await this.cursor.moveTo(trigger);
        await this.cursor.playClick();
        const preserveOverlay = shouldPreserveOverlayAfterClick(trigger);
        // 日期等选择器：合成 click 不会 focus，必须显式 focus input 才能弹出面板
        activateInteractiveTarget(trigger);
        // 先软清强制样式；日期/下拉/对话框等浮层打开后禁止 Escape/点空白硬关
        this.dismissPageChrome({ hard: false });
        await settleAfterAct(before, this.options.getRoute);
        // 顶栏点击后必须收导航菜单（勿被「可见 menu」误判成业务浮层而跳过）
        if (clickedInNav) {
          closeHostNavMenus();
          await wait(120);
          closeHostNavMenus();
          return;
        }
        // 对话框常带动画：settle 后短等再判，避免误 hard 关掉「加入课程」等弹窗
        await wait(320);
        if (
          preserveOverlay ||
          hasVisibleTransientOverlay() ||
          hasVisibleDateTimePicker()
        ) {
          return;
        }
        // 再给慢弹层一次机会
        await wait(280);
        if (hasVisibleTransientOverlay() || hasVisibleDateTimePicker()) {
          return;
        }
        this.dismissPageChrome({ hard: true });
        return;
      }
      case 'fill': {
        const el = await this.requireUid(act.uid);
        await ensureInViewport(el);
        const value = act.text ?? '';
        const trigger = resolvePickerTrigger(el);
        await this.cursor.moveTo(trigger);
        await this.cursor.playClick();
        const openedPicker = this.fillElement(el, value);
        // 填写后不要 hard dismiss；只读日期字段可能只是点开了选择器
        this.dismissPageChrome({ hard: false });
        if (openedPicker || hasVisibleDateTimePicker()) {
          // 打开成功算本步完成，下一轮扫面板再点日期；勿 throw 以免被当成失败重试乱点
          await wait(320);
          return;
        }
        return;
      }
      case 'waitFor': {
        // 无 uid：短暂等待页面稳定；有 uid：滚到目标表示「等到可见」
        if (!act.uid) {
          await new Promise((r) => setTimeout(r, 450));
          return;
        }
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
    // 页内揭开时若误带出顶栏下拉，立刻收掉
    if (!isInsideHostNav(el)) {
      closeHostNavMenus();
    }
  }

  /**
   * 收起强制揭开态与宿主下拉。
   * - soft：leave + 清 CSS
   * - hard：祖先链 leave + 常见打开态清理 + Escape + 点页面中部空白（顶栏 hover 菜单常无视角落 click）
   */
  dismissPageChrome(options: { hard?: boolean } = {}) {
    const hard = options.hard === true;
    const hadSdkReveal =
      Boolean(this.lastHoverScope?.isConnected) ||
      this.hoverClassTargets.some((el) => el.isConnected) ||
      this.revealedEls.some((el) => el.isConnected) ||
      this.hoverStylePatches.length > 0;
    const leaveRoots: HTMLElement[] = [];
    if (this.lastHoverScope?.isConnected) leaveRoots.push(this.lastHoverScope);
    for (const el of this.hoverClassTargets) {
      if (el.isConnected) leaveRoots.push(el);
    }
    for (const el of leaveRoots) {
      dispatchLeaveChain(el);
    }
    this.clearForcedHover();
    this.lastHoverScope = null;
    // 软/硬都先清顶栏误开下拉（不碰业务 dialog）
    closeHostNavMenus();
    if (!hard) return;
    // 日期面板 / 对话框已开：禁止 Escape / 点空白
    // （否则「加入课程」等弹窗会被瞬间关掉，下一轮快照里找不到班级码输入）
    const overlayOpen =
      hasVisibleDateTimePicker() || hasVisibleTransientOverlay();
    try {
      if (overlayOpen) return;
      // Escape：关掉宿主菜单；空白点击仅在 SDK 揭开过浮层且落点安全时执行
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
      if (hadSdkReveal) {
        const point = pickOutsideClickPoint();
        dispatchClickAt(point.x, point.y, { skipInteractive: true });
      }
      // 再 leave 一次顶栏，清掉仍挂着的 :hover / mouseenter 菜单
      closeHostNavMenus();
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
    // 顶栏/导航：禁止扩大揭开范围，否则会把兄弟 hover 菜单一并强制显示且难收起
    if (isInsideHostNav(el)) {
      if (!isEffectivelyVisible(el)) {
        forceVisible(el, this.hoverStylePatches);
      }
      return;
    }
    if (isEffectivelyVisible(el)) {
      forceVisible(el, this.hoverStylePatches);
      // 仍揭开所在行，避免点删除前又被藏住
      const scope = resolveHoverScope(el);
      if (
        scope !== el &&
        !isInsideHostNav(scope) &&
        !isHostNavRoot(scope) &&
        !isPageShell(scope) &&
        !containsHostNav(scope)
      ) {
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
      el.removeAttribute('data-agent-nav-closed');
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
    const raw = (route || '/').trim() || '/';
    const directHash = extractSpaHashRoute(raw);
    const currentHash = window.location.hash || '';
    if (directHash !== null || isSpaHashRoutingLocation(window.location)) {
      const targetPath = directHash !== null ? directHash : normalizeRoute(raw);
      const prefix =
        currentHash.startsWith('#!/') || raw.startsWith('#!/') ? '#!' : '#';
      const nextHash = `${prefix}${
        targetPath.startsWith('/') ? targetPath : `/${targetPath}`
      }`;
      if (window.location.hash !== nextHash) {
        window.location.hash = nextHash;
      } else {
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      }
      return;
    }
    const url = new URL(raw, window.location.origin);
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

  /**
   * @returns true 表示未写入值、仅打开了选择器（只读等），调用方应提示下一步点格子
   */
  private fillElement(el: HTMLElement, value: string): boolean {
    const control = resolveFillableControl(el);

    if (control) {
      control.focus();
      if (control instanceof HTMLSelectElement) {
        control.value = value;
      } else if (
        control instanceof HTMLInputElement ||
        control instanceof HTMLTextAreaElement
      ) {
        // 只读 / 强制选择器：无法可靠 set value，改为点开面板
        if (control.readOnly || control.getAttribute('readonly') !== null) {
          activateInteractiveTarget(resolvePickerTrigger(control));
          return true;
        }
        // 原生 date/time 也优先走选择器交互（部分浏览器/封装组件忽略程序赋值）
        if (
          control instanceof HTMLInputElement &&
          /^(date|time|datetime-local|month|week)$/i.test(control.type || '')
        ) {
          const beforeOpen =
            hasVisibleTransientOverlay() || hasVisibleDateTimePicker();
          activateInteractiveTarget(resolvePickerTrigger(control));
          // 若弹出了面板，交给后续 click 格子；否则再尝试直接赋值
          if (
            !beforeOpen &&
            (hasVisibleTransientOverlay() || hasVisibleDateTimePicker())
          ) {
            return true;
          }
        }
        const typed =
          control instanceof HTMLInputElement
            ? (control.getAttribute('type') || 'text').toLowerCase()
            : 'text';
        const normalized =
          typed === 'date' || typed === 'month' || typed === 'week'
            ? normalizeDateLikeValue(value, typed)
            : value;
        setNativeInputValue(control, normalized);
      } else {
        setNativeInputValue(control, value);
      }
      control.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: value,
          inputType: 'insertText',
        }),
      );
      control.dispatchEvent(new Event('input', { bubbles: true }));
      control.dispatchEvent(new Event('change', { bubbles: true }));
      return false;
    }
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: value,
          inputType: 'insertText',
        }),
      );
      return false;
    }
    throw new Error('目标不是可填写控件');
  }
}

/** 点击后是否应保留浮层：可编辑控件 / 会弹出层的 ARIA 触发器 */
function shouldPreserveOverlayAfterClick(target: HTMLElement): boolean {
  if (
    target instanceof HTMLInputElement &&
    /^(date|time|datetime-local|month|week)$/i.test(target.type || '')
  ) {
    return true;
  }
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return true;
  }
  if (target.isContentEditable) return true;
  if (
    target.closest(
      '[role="combobox"], [aria-haspopup], [aria-expanded="true"], [role="spinbutton"]',
    )
  ) {
    return true;
  }
  const hasPopup = (target.getAttribute('aria-haspopup') || '').toLowerCase();
  return Boolean(hasPopup && hasPopup !== 'false');
}

/**
 * 是否存在应保留的可见浮层（对话框 / 下拉 / 选择面板）。
 * 只依赖 ARIA + 布局（fixed/absolute 传送门），不绑定组件库 class。
 */
function hasVisibleTransientOverlay(): boolean {
  const ariaNodes = document.querySelectorAll<HTMLElement>(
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
    if (!isEffectivelyVisibleOverlay(el)) continue;
    const role = (el.getAttribute('role') || '').toLowerCase();
    // 页面内静态 grid/table 不当浮层；须脱离文档流或挂在模态上
    if (
      role === 'grid' ||
      role === 'listbox' ||
      role === 'menu' ||
      role === 'tree'
    ) {
      // 顶栏下拉不当作「业务浮层」保留，否则会跳过 hard dismiss
      if (isInsideHostNav(el) || isNavDropdownNearTop(el)) continue;
      if (
        !isDetachedOverlay(el) &&
        !el.closest('[role="dialog"], [aria-modal="true"]')
      ) {
        continue;
      }
    }
    return true;
  }

  // 无 ARIA 的传送门：body 直系 / 固定定位遮罩，且内含可交互表单或列表
  for (const el of collectStructuralOverlayCandidates()) {
    if (looksLikeBlockingOverlay(el)) return true;
  }
  return false;
}

function collectStructuralOverlayCandidates(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const roots = [document.body, document.documentElement];
  for (const root of roots) {
    if (!root) continue;
    for (const child of Array.from(root.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (isAgentChrome(child)) continue;
      out.push(child);
      // 常见：mask 下一层 panel
      for (const nested of Array.from(child.children)) {
        if (nested instanceof HTMLElement && !isAgentChrome(nested)) {
          out.push(nested);
        }
      }
    }
  }
  return out;
}

function isAgentChrome(el: HTMLElement): boolean {
  return Boolean(
    el.closest(
      '[data-agent-cursor], [data-agent-shadow-root], [data-agent-uid-root], .agent-widget',
    ) || el.hasAttribute('data-agent-shadow-root'),
  );
}

/** 脱离文档流的浮层（fixed，或 absolute 且祖先 fixed / 挂在 body） */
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

function looksLikeBlockingOverlay(el: HTMLElement): boolean {
  if (!isEffectivelyVisibleOverlay(el)) return false;
  if (!isDetachedOverlay(el)) return false;
  const rect = el.getBoundingClientRect();
  const covers =
    rect.width >= Math.min(window.innerWidth * 0.35, 280) &&
    rect.height >= Math.min(window.innerHeight * 0.25, 160);
  if (!covers) return false;
  // 排除纯装饰/toast：需要可交互内容
  return Boolean(
    el.querySelector(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="listbox"], [role="menu"], [role="grid"], [role="tree"], button, [role="button"]',
    ),
  );
}

function isEffectivelyVisibleOverlay(el: HTMLElement): boolean {
  try {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.hasAttribute('hidden')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    // 打开动画中 opacity 可能短暂偏低，仍视为已打开
    if (Number(style.opacity) < 0.05) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 24 && rect.height >= 24;
  } catch {
    return false;
  }
}

/** 是否在「浮起的」选择面板内（grid/listbox/dialog），不靠组件库 class */
function isInsidePickerPanel(el: HTMLElement): boolean {
  const panel = el.closest(
    '[role="dialog"], [aria-modal="true"], [role="listbox"], [role="menu"], [role="grid"], [role="tree"], [popover]',
  );
  if (!(panel instanceof HTMLElement)) return false;
  return (
    isDetachedOverlay(panel) ||
    Boolean(panel.closest('[role="dialog"], [aria-modal="true"]'))
  );
}

function isPickerCellElement(el: HTMLElement): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (role === 'gridcell' || role === 'option' || role === 'cell') return true;
  if (!isInsidePickerPanel(el)) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'td' || tag === 'th' || tag === 'a' || tag === 'button';
}

/** 格子优先点内部可点叶子 */
function resolvePickerCellTarget(el: HTMLElement): HTMLElement {
  if (
    el.matches('a, button, [role="gridcell"], [role="option"], [role="cell"]')
  ) {
    return el;
  }
  const inner = el.querySelector<HTMLElement>(
    'a, button, [role="gridcell"], [role="option"], [role="button"]',
  );
  if (inner && isEffectivelyVisible(inner)) return inner;
  return el;
}

/**
 * 弹出层触发器：ARIA haspopup / combobox / 原生日期控件外壳。
 * 面板内的格子不要走这里。
 */
function resolvePickerTrigger(el: HTMLElement): HTMLElement {
  if (isInsidePickerPanel(el)) return el;
  const wrap = el.closest(
    '[role="combobox"], [aria-haspopup]:not([aria-haspopup="false"]), input[type="date"], input[type="time"], input[type="datetime-local"], input[type="month"], input[type="week"]',
  );
  if (wrap instanceof HTMLElement && !isInsidePickerPanel(wrap)) {
    return wrap;
  }
  return el;
}

/**
 * 对已知目标派发完整指针序列。
 * 注意：合成事件不会转移焦点，需要 focus 的控件请走 activateInteractiveTarget。
 * 不要用 elementFromPoint（那是「点空白关闭」用的，容易点偏）。
 */
function pointerClick(el: HTMLElement, options: { focus?: boolean } = {}) {
  const rect = el.getBoundingClientRect();
  const x = rect.left + Math.max(rect.width / 2, 1);
  const y = rect.top + Math.max(rect.height / 2, 1);
  const mouseOpts: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX: x,
    clientY: y,
    button: 0,
    buttons: 1,
  };
  const pointerOpts: PointerEventInit = {
    ...mouseOpts,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
  };
  try {
    el.dispatchEvent(new PointerEvent('pointerdown', pointerOpts));
    el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    if (options.focus !== false) {
      tryFocusElement(el);
    }
    el.dispatchEvent(
      new PointerEvent('pointerup', { ...pointerOpts, buttons: 0 }),
    );
    el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('click', { ...mouseOpts, buttons: 0 }));
  } catch {
    try {
      el.click();
    } catch {
      /* ignore */
    }
  }
}

function tryFocusElement(el: HTMLElement) {
  const target = findDatePickerInput(el) || el;
  try {
    target.focus({ preventScroll: true });
  } catch {
    try {
      target.focus();
    } catch {
      /* ignore */
    }
  }
  try {
    target.dispatchEvent(new FocusEvent('focus', { bubbles: false }));
    target.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  } catch {
    /* ignore */
  }
}

function findDatePickerInput(el: HTMLElement): HTMLInputElement | null {
  if (el instanceof HTMLInputElement && !isNonEditableGhostControl(el)) {
    return el;
  }
  const scope =
    (el.closest(
      '[role="combobox"], [aria-haspopup]:not([aria-haspopup="false"])',
    ) as HTMLElement | null) || el;
  const inputs = Array.from(
    scope.querySelectorAll<HTMLInputElement>('input:not([type="hidden"])'),
  );
  const native = inputs.find((c) =>
    /^(date|time|datetime-local|month|week)$/i.test(c.type || ''),
  );
  if (native && !native.disabled) return native;
  const usable = inputs.find((c) => !isNonEditableGhostControl(c));
  if (usable) return usable;
  // 只读输入框常靠 focus 打开自定义面板
  const readonlyInput = inputs.find(
    (c) =>
      !c.disabled &&
      (c.readOnly || c.hasAttribute('readonly')) &&
      c.tabIndex >= 0,
  );
  return readonlyInput ?? null;
}

function looksLikeDateTimePicker(el: HTMLElement): boolean {
  const input = findDatePickerInput(el);
  if (!input) {
    return Boolean(
      el.closest(
        '[role="combobox"], [aria-haspopup="dialog"], [aria-haspopup="listbox"], [aria-haspopup="true"]',
      ),
    );
  }
  if (/^(date|time|datetime-local|month|week)$/i.test(input.type || '')) {
    return true;
  }
  // 只读 + 会弹层 → 多半是自定义日期/选择器
  if (
    (input.readOnly || input.hasAttribute('readonly')) &&
    input.closest(
      '[role="combobox"], [aria-haspopup]:not([aria-haspopup="false"])',
    )
  ) {
    return true;
  }
  return false;
}

/**
 * 激活可交互目标：普通控件 pointerClick；需弹层的控件额外保证 input focus。
 * 许多自定义选择器只响应 focus，合成 click 不够。逐步尝试，避免连点 toggle 关掉。
 */
function activateInteractiveTarget(el: HTMLElement) {
  const trigger = resolvePickerTrigger(el);
  if (!looksLikeDateTimePicker(trigger) && !looksLikeDateTimePicker(el)) {
    pointerClick(trigger);
    return;
  }

  const input = findDatePickerInput(trigger) || findDatePickerInput(el);
  const wrap =
    (input?.closest(
      '[role="combobox"], [aria-haspopup]:not([aria-haspopup="false"])',
    ) as HTMLElement | null) || trigger;

  if (input) {
    pointerClick(input);
    if (hasVisibleDateTimePicker() || hasVisibleTransientOverlay()) return;
  }

  if (wrap && wrap !== input) {
    pointerClick(wrap, { focus: false });
    if (input) tryFocusElement(input);
    if (hasVisibleDateTimePicker() || hasVisibleTransientOverlay()) return;
  }

  // 同作用域内带 button/img 的装饰触发器（不靠 class 名）
  const icon = wrap.querySelector<HTMLElement>(
    'button, [role="button"], img, svg',
  );
  if (icon && isEffectivelyVisible(icon) && icon !== input) {
    pointerClick(icon, { focus: false });
    if (input) tryFocusElement(input);
  }
}

/** native date/month/week 尽量写成规范值，提高 set value 成功率 */
function normalizeDateLikeValue(raw: string, type: string): string {
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    if (type === 'month') return t.slice(0, 7);
    if (type === 'week') return t;
    return t.slice(0, 10);
  }
  const m = t.match(/^(\d{4})[./年-](\d{1,2})(?:[./月-](\d{1,2}))?/);
  if (!m) return t;
  const y = m[1];
  const mo = m[2].padStart(2, '0');
  const d = (m[3] || '1').padStart(2, '0');
  if (type === 'month') return `${y}-${mo}`;
  return `${y}-${mo}-${d}`;
}

/** 优先可编辑、可见的 input/textarea；跳过测高用只读幽灵框 */
function resolveFillableControl(
  el: HTMLElement,
): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null {
  if (
    (el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement) &&
    !isNonEditableGhostControl(el)
  ) {
    return el;
  }

  const scopes: HTMLElement[] = [el];
  if (el.parentElement) scopes.push(el.parentElement);
  if (el.parentElement?.parentElement) {
    scopes.push(el.parentElement.parentElement);
  }

  for (const scope of scopes) {
    const candidates = Array.from(
      scope.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >('input:not([type="hidden"]), textarea, select'),
    );
    const editable = candidates.filter((c) => !isNonEditableGhostControl(c));
    const visible = editable.find((c) => {
      const style = window.getComputedStyle(c);
      return (
        style.visibility !== 'hidden' &&
        style.display !== 'none' &&
        style.pointerEvents !== 'none'
      );
    });
    if (visible) return visible;
    if (editable[0]) return editable[0];
  }
  return null;
}

function isNonEditableGhostControl(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
): boolean {
  if (el instanceof HTMLSelectElement) return el.disabled;
  if (el.disabled) return true;
  if (el.readOnly || el.hasAttribute('readonly')) {
    // 测高/镜像：只读 + 不可聚焦/不可点
    if (el.tabIndex < 0) return true;
    const style = window.getComputedStyle(el);
    if (style.visibility === 'hidden' || style.pointerEvents === 'none') {
      return true;
    }
  }
  return false;
}

/** React 受控组件：走原生 value setter，避免赋值后被框架回滚 */
function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc?.set) {
    desc.set.call(el, value);
  } else {
    el.value = value;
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
  if (el.getAttribute('tabindex') === '0') return true;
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
  el.dispatchEvent(
    new PointerEvent('pointerenter', {
      ...opts,
      pointerId: 1,
      pointerType: 'mouse',
    }),
  );
  el.dispatchEvent(
    new PointerEvent('pointerover', {
      ...opts,
      pointerId: 1,
      pointerType: 'mouse',
    }),
  );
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
    relatedTarget: document.body,
  };
  el.dispatchEvent(
    new PointerEvent('pointerout', {
      ...opts,
      pointerId: 1,
      pointerType: 'mouse',
    }),
  );
  el.dispatchEvent(
    new PointerEvent('pointerleave', {
      ...opts,
      pointerId: 1,
      pointerType: 'mouse',
    }),
  );
  el.dispatchEvent(new MouseEvent('mouseout', opts));
  el.dispatchEvent(new MouseEvent('mouseleave', opts));
}

/** 从节点一路 leave 到 header/nav / landmark */
function dispatchLeaveChain(el: HTMLElement) {
  let cur: HTMLElement | null = el;
  for (let i = 0; i < 12 && cur; i += 1) {
    if (cur === document.body || cur === document.documentElement) break;
    dispatchSyntheticLeave(cur);
    collapseExpanded(cur);
    if (/^(HEADER|NAV)$/i.test(cur.tagName)) break;
    const role = (cur.getAttribute('role') || '').toLowerCase();
    if (role === 'banner' || role === 'navigation') break;
    cur = cur.parentElement;
  }
}

function collapseExpanded(el: HTMLElement) {
  if (el.getAttribute('aria-expanded') === 'true') {
    el.setAttribute('aria-expanded', 'false');
  }
}

/** 清理顶栏 / 导航里展开的菜单（landmark + 几何顶栏，不绑业务文案） */
function closeHostNavMenus() {
  const landmarkRoots = document.querySelectorAll<HTMLElement>(
    'header, nav, [role="banner"], [role="navigation"]',
  );
  const scopes: HTMLElement[] = Array.from(landmarkRoots);
  // 无 landmark 时用几何顶栏条
  if (scopes.length === 0) {
    for (const el of Array.from(
      document.querySelectorAll<HTMLElement>('body *'),
    )) {
      if (looksLikeTopChromeBar(el)) {
        scopes.push(el);
        if (scopes.length >= 4) break;
      }
    }
  }
  if (scopes.length === 0) scopes.push(document.body);

  for (const root of scopes) {
    dispatchSyntheticLeave(root);
    clearNavOpenState(root);
    const nodes = root.querySelectorAll<HTMLElement>(
      '[aria-expanded="true"], [class*="hover"], [class*="open"], [class*="expand"], [data-agent-forced-hover]',
    );
    for (const node of Array.from(nodes)) {
      dispatchLeaveChain(node);
      clearNavOpenState(node);
    }
  }
  // 脱离文档流的菜单浮层：leave，但跳过对话框 / 选择面板（勿 Escape 误关）
  for (const pop of Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="menu"], [role="listbox"], [role="tree"]',
    ),
  )) {
    if (!isEffectivelyVisible(pop)) continue;
    if (!isDetachedOverlay(pop)) continue;
    if (isDateTimePickerOverlay(pop)) continue;
    if (pop.closest('[role="dialog"], [aria-modal="true"]')) continue;
    dispatchSyntheticLeave(pop);
    if (isInsideHostNav(pop) || isNavDropdownNearTop(pop)) {
      clearNavOpenState(pop);
      forceHideTopDropdown(pop);
      const trigger = pop.parentElement;
      if (trigger) clearNavOpenState(trigger);
    }
  }
  // 无 ARIA 的顶栏下拉：按几何收起
  for (const pop of collectGeometricTopDropdowns()) {
    dispatchSyntheticLeave(pop);
    clearNavOpenState(pop);
    forceHideTopDropdown(pop);
    let cur: HTMLElement | null = pop.parentElement;
    for (let i = 0; i < 4 && cur; i += 1) {
      dispatchSyntheticLeave(cur);
      clearNavOpenState(cur);
      cur = cur.parentElement;
    }
  }
}

function collectGeometricTopDropdowns(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>('body *'),
  )) {
    if (out.length >= 8) break;
    if (!isEffectivelyVisible(el)) continue;
    if (el.closest('[role="dialog"], [aria-modal="true"]')) continue;
    if (isDateTimePickerOverlay(el)) continue;
    try {
      const rect = el.getBoundingClientRect();
      if (rect.top < 36 || rect.top > 110) continue;
      if (rect.height < 140 || rect.height > vh * 0.85) continue;
      if (rect.width < 180 || rect.width > Math.min(640, vw * 0.55)) continue;
      const style = window.getComputedStyle(el);
      const detached =
        style.position === 'absolute' ||
        style.position === 'fixed' ||
        isDetachedOverlay(el);
      if (!detached) continue;
      const items = el.querySelectorAll('a, [role="menuitem"], li, button');
      if (items.length < 4) continue;
      out.push(el);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/** 强制藏起误开的顶栏下拉（agent 标记，可被 clearForcedHover 清掉） */
function forceHideTopDropdown(el: HTMLElement) {
  if (el.getAttribute('data-agent-nav-closed') === '1') return;
  el.setAttribute('data-agent-nav-closed', '1');
  el.style.setProperty('display', 'none', 'important');
  el.style.setProperty('visibility', 'hidden', 'important');
  el.style.setProperty('pointer-events', 'none', 'important');
}

/** 通用导航打开态 class（结构态；不碰 active，以免清掉当前页高亮） */
function clearNavOpenState(el: HTMLElement) {
  el.classList.remove(
    'is-hover',
    'hover',
    'is-hovered',
    'hovering',
    'is-open',
    'open',
    'opened',
    'show',
    'expanded',
    'is-expanded',
    'agent-forced-hover',
  );
  el.removeAttribute('data-agent-forced-hover');
  el.removeAttribute('data-agent-revealed');
  collapseExpanded(el);
}

function isNavDropdownNearTop(el: HTMLElement): boolean {
  try {
    const rect = el.getBoundingClientRect();
    return rect.top >= 0 && rect.top <= 120 && rect.height >= 80;
  } catch {
    return false;
  }
}

/** 浮起的日期/时间类选择面板（含 gridcell 的脱离文档流层） */
function isDateTimePickerOverlay(el: HTMLElement): boolean {
  if (
    !isDetachedOverlay(el) &&
    !el.closest('[role="dialog"], [aria-modal="true"]')
  ) {
    return false;
  }
  if (el.getAttribute('role') === 'grid') return true;
  if (
    el.querySelector('[role="grid"], [role="gridcell"], [role="spinbutton"]')
  ) {
    return true;
  }
  // 原生 date 弹出层无法可靠探测；有只读/date input 的 dialog 也算
  return Boolean(
    el.querySelector(
      'input[type="date"], input[type="time"], input[type="datetime-local"], input[type="month"], input[type="week"]',
    ),
  );
}

function hasVisibleDateTimePicker(): boolean {
  const nodes = document.querySelectorAll<HTMLElement>(
    '[role="grid"], [role="dialog"], [aria-modal="true"], [popover]',
  );
  for (const el of Array.from(nodes)) {
    if (!isEffectivelyVisibleOverlay(el)) continue;
    if (isDateTimePickerOverlay(el)) return true;
  }
  for (const el of collectStructuralOverlayCandidates()) {
    if (!isEffectivelyVisibleOverlay(el)) continue;
    if (isDateTimePickerOverlay(el)) return true;
  }
  return false;
}

function pickOutsideClickPoint(): { x: number; y: number } {
  const main =
    document.querySelector('main') ||
    document.querySelector('#app') ||
    document.querySelector('#root') ||
    document.body;
  const rect = (main as HTMLElement).getBoundingClientRect();
  const x = Math.round(
    Math.min(
      window.innerWidth - 48,
      Math.max(48, rect.left + Math.max(rect.width / 2, 80)),
    ),
  );
  // 避开顶栏高度，点在内容区中部
  const y = Math.round(
    Math.min(
      window.innerHeight - 48,
      Math.max(
        140,
        rect.top + Math.min(220, Math.max(rect.height * 0.35, 160)),
      ),
    ),
  );
  return { x, y };
}

function isInteractiveOutsideTarget(el: Element | null): boolean {
  if (!el || el === document.body || el === document.documentElement) {
    return false;
  }
  return Boolean(
    el.closest(
      'a,button,input,textarea,select,summary,label,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="checkbox"],[role="radio"],[onclick]',
    ),
  );
}

function dispatchClickAt(
  clientX: number,
  clientY: number,
  options: { skipInteractive?: boolean } = {},
) {
  let target = document.elementFromPoint(
    clientX,
    clientY,
  ) as HTMLElement | null;
  // 若点到助手 / 光标 / 仍开着的下拉，下移再取点
  for (let i = 0; i < 4; i += 1) {
    if (
      !target ||
      target.closest?.(
        '[data-agent-cursor], [data-agent-shadow-root], .agent-widget',
      ) ||
      (options.skipInteractive && isInteractiveOutsideTarget(target)) ||
      (target.closest?.('[role="dialog"], [aria-modal="true"]') &&
        options.skipInteractive)
    ) {
      clientY = Math.min(window.innerHeight - 40, clientY + 80);
      target = document.elementFromPoint(
        clientX,
        clientY,
      ) as HTMLElement | null;
      continue;
    }
    break;
  }
  if (options.skipInteractive && isInteractiveOutsideTarget(target)) {
    // 落点仍是可交互控件：宁可留着浮层，也不误触业务按钮
    return;
  }
  if (
    options.skipInteractive &&
    target?.closest?.('[role="dialog"], [aria-modal="true"]')
  ) {
    return;
  }
  const el = target || document.body;
  const opts: MouseEventInit = {
    bubbles: true,
    cancelable: true,
    view: window,
    clientX,
    clientY,
    button: 0,
    buttons: 1,
  };
  // 先把“真实”悬停移走
  document.body.dispatchEvent(
    new MouseEvent('mousemove', { ...opts, buttons: 0 }),
  );
  el.dispatchEvent(new MouseEvent('mousemove', { ...opts, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('mousedown', opts));
  el.dispatchEvent(new MouseEvent('mouseup', { ...opts, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('click', { ...opts, buttons: 0 }));
}

interface PageMarker {
  href: string;
  route: string;
  fingerprint: string;
}

function capturePageMarker(getRoute?: () => string): PageMarker {
  const route = resolveCurrentRoute(getRoute);
  return {
    href: location.href,
    route,
    fingerprint: domFingerprint(route),
  };
}

function domFingerprint(route = resolveCurrentRoute()): string {
  const main =
    document.querySelector('main') ||
    document.querySelector('#app') ||
    document.querySelector('#root') ||
    document.body;
  const textLen = (main?.textContent || '').replace(/\s+/g, ' ').trim().length;
  return [
    route,
    document.title,
    String(main?.childElementCount ?? 0),
    String(textLen),
  ].join('|');
}

/**
 * click/navigate 后等待页面变化稳定。
 * 有变化：短等后返回；约 900ms 无变化：视为页内操作；上限 3.5s（慢 SPA）。
 */
async function settleAfterAct(
  before: PageMarker,
  getRoute?: () => string,
): Promise<void> {
  const start = Date.now();
  const maxMs = 3500;
  const noChangeReturnMs = 900;
  while (Date.now() - start < maxMs) {
    const href = location.href;
    const route = resolveCurrentRoute(getRoute);
    const fp = domFingerprint(route);
    if (
      href !== before.href ||
      route !== before.route ||
      fp !== before.fingerprint
    ) {
      await wait(200);
      const stableHref = location.href;
      const stableRoute = resolveCurrentRoute(getRoute);
      const stableFp = domFingerprint(stableRoute);
      const mid = Date.now();
      while (Date.now() - mid < 600) {
        await wait(80);
        const curRoute = resolveCurrentRoute(getRoute);
        if (
          location.href === stableHref &&
          curRoute === stableRoute &&
          domFingerprint(curRoute) === stableFp
        ) {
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
    // 爬到顶栏/导航即停：其下常有大量兄弟隐藏菜单，不能当揭开作用域
    if (isHostNavRoot(cur)) break;
    chain.push(cur);
    if (isInsideHostNav(cur) && cur !== el) break;
    cur = cur.parentElement;
  }

  // 1) 祖先中「子树里已有隐藏操作」的最近节点（覆盖兄弟隐藏槽）
  for (const node of chain) {
    if (isHostNavRoot(node) || isPageShell(node)) continue;
    if (isInsideHostNav(node) && node !== el) continue;
    // 祖先若包住顶栏：其隐藏菜单会被误当成「行内 latent」，禁止当揭开作用域
    if (containsHostNav(node) && !isInsideHostNav(el)) continue;
    if (hasLatentOperationArea(node)) return node;
  }

  // 2) 行/块形态：取尽量外层，避免停在仅含标题的内层
  let fallback: HTMLElement | null = null;
  for (const node of chain) {
    if (isHostNavRoot(node) || isPageShell(node)) continue;
    if (containsHostNav(node) && !isInsideHostNav(el)) continue;
    if (looksLikeRowContainer(node)) fallback = node;
  }
  return fallback ?? el;
}

/** header/nav landmark 根 */
function isHostNavRoot(el: HTMLElement): boolean {
  if (/^(HEADER|NAV)$/i.test(el.tagName)) return true;
  const role = (el.getAttribute('role') || '').toLowerCase();
  return role === 'banner' || role === 'navigation';
}

/** 目标是否落在顶栏/导航内（landmark 或几何顶栏条） */
function isInsideHostNav(el: HTMLElement): boolean {
  if (el.closest('header, nav, [role="banner"], [role="navigation"]')) {
    return true;
  }
  return Boolean(findTopChromeAncestor(el));
}

/** 向上找贴顶宽条 / fixed|sticky 顶栏（很多站不用 header/nav 标签） */
function findTopChromeAncestor(el: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = el;
  for (let i = 0; i < 14 && cur && cur !== document.body; i += 1) {
    if (isHostNavRoot(cur) || looksLikeTopChromeBar(cur)) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function looksLikeTopChromeBar(el: HTMLElement): boolean {
  try {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const vw = window.innerWidth || 1200;
    if (rect.width < vw * 0.45) return false;
    if (rect.height < 32 || rect.height > 140) return false;
    if (rect.top > 16) return false;
    if (
      style.position === 'fixed' ||
      style.position === 'sticky' ||
      rect.top <= 4
    ) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/** 整页壳（#app 等）：一揭开就会误伤顶栏 */
function isPageShell(el: HTMLElement): boolean {
  try {
    const rect = el.getBoundingClientRect();
    const vh = window.innerHeight || 800;
    const vw = window.innerWidth || 1200;
    return rect.width >= vw * 0.85 && rect.height >= vh * 0.5;
  } catch {
    return false;
  }
}

/** 子树是否包含顶栏/导航（页壳祖先常命中） */
function containsHostNav(el: HTMLElement): boolean {
  if (isHostNavRoot(el) || isInsideHostNav(el) || isPageShell(el)) return true;
  if (el.querySelector('header, nav, [role="banner"], [role="navigation"]')) {
    return true;
  }
  // 几何：子树里有 fixed/sticky 顶栏
  const positioned = el.querySelectorAll<HTMLElement>('*');
  let seen = 0;
  for (const node of positioned) {
    if (seen >= 60) break;
    try {
      const pos = window.getComputedStyle(node).position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;
      seen += 1;
      if (looksLikeTopChromeBar(node)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function looksLikeRowContainer(el: HTMLElement): boolean {
  const role = (el.getAttribute('role') || '').toLowerCase();
  const tag = el.tagName.toLowerCase();
  const rect = el.getBoundingClientRect();
  if (
    tag === 'li' ||
    role === 'listitem' ||
    role === 'row' ||
    role === 'article'
  ) {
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
    // 顶栏隐藏菜单不算页内 latent（否则会揭开整站导航下拉）
    if (isInsideHostNav(node)) continue;
    if (isEffectivelyVisible(node)) continue;

    if (
      node.matches(
        'button, a, [role="button"], [role="link"], [role="menuitem"]',
      )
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
    if (
      (isDisplayNone(node) || !isEffectivelyVisible(node)) &&
      isShortLeafLabel(node)
    ) {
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
  // 作用域若包住顶栏：只处理非导航子树，禁止给壳层打 hover class（会扯开全部下拉）
  const scopeHasNav = containsHostNav(scope);
  if (!scopeHasNav && !isInsideHostNav(scope)) {
    markHoverClass(scope, classTargets);
    forceVisible(scope, patches);
    markRevealed(scope, revealedEls);
    const parent = scope.parentElement;
    if (parent && !containsHostNav(parent) && !isHostNavRoot(parent)) {
      markHoverClass(parent, classTargets);
    }
  }

  const candidates = Array.from(scope.querySelectorAll<HTMLElement>('*'));
  for (const node of candidates) {
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'br') continue;
    if (isInsideHostNav(node) || isHostNavRoot(node)) continue;

    const hidden = !isEffectivelyVisible(node);
    const shortLeaf = isShortLeafLabel(node);

    // 行内隐藏节点一律揭开；短文案叶子即使已在布局里也打标，方便快照收录
    if (!hidden && !shortLeaf) continue;

    if (hidden) {
      forceVisible(node, patches);
      let cur: HTMLElement | null = node.parentElement;
      for (let i = 0; i < 5 && cur && cur !== scope; i += 1) {
        if (isInsideHostNav(cur) || isHostNavRoot(cur)) break;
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
  const aria = (
    el.getAttribute('aria-label') ||
    el.getAttribute('title') ||
    ''
  ).trim();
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
  // 只用 agent 前缀：勿加 hover/is-hover/open（宿主顶栏常用这些 class 打开下拉）
  el.classList.add('agent-forced-hover');
  el.setAttribute('data-agent-forced-hover', 'true');
  classTargets.push(el);
}

function forceVisible(el: HTMLElement, patches: StylePatch[]) {
  if (el === document.body || el === document.documentElement) return;

  const style = window.getComputedStyle(el);
  const props: StylePatch['props'] = [];
  const childCount = el.children.length;
  // 大容器改 display/height 极易打乱宿主布局（顶栏撑开、弹层错位）
  const tooLargeToRewriteLayout =
    childCount > 24 ||
    el.getBoundingClientRect().height > window.innerHeight * 0.55;

  function set(name: string, value: string) {
    props.push({
      name,
      value: el.style.getPropertyValue(name),
      priority: el.style.getPropertyPriority(name),
    });
    el.style.setProperty(name, value, 'important');
  }

  // display:none：多可点子节点时用 flex，否则 block（通用，不绑 class 名）
  if (style.display === 'none' && !tooLargeToRewriteLayout) {
    const clickableKids = el.querySelectorAll(
      'button, a, [role="button"], [role="link"]',
    ).length;
    set('display', clickableKids >= 2 ? 'flex' : 'block');
  }
  if (style.visibility === 'hidden') set('visibility', 'visible');
  if (Number(style.opacity) === 0) set('opacity', '1');
  if (style.pointerEvents === 'none') set('pointer-events', 'auto');
  // 有些用 transform/height/clip/字号藏按钮
  if (!tooLargeToRewriteLayout) {
    if (style.height === '0px') set('height', 'auto');
    if (style.maxHeight === '0px') set('max-height', '200px');
    if (style.width === '0px') set('width', 'auto');
    if (
      style.overflow === 'hidden' &&
      (style.height === '0px' || style.maxHeight === '0px')
    ) {
      set('overflow', 'visible');
    }
  }
  if (style.fontSize === '0px') set('font-size', '13px');
  if (style.clipPath && style.clipPath !== 'none') set('clip-path', 'none');
  if (
    style.transform &&
    style.transform !== 'none' &&
    /scale\s*\(\s*0/.test(style.transform)
  ) {
    set('transform', 'none');
  }
  const rect = el.getBoundingClientRect();
  if (!tooLargeToRewriteLayout && (rect.width < 1 || rect.height < 1)) {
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
