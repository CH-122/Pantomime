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
        // 先等路由落地，再 hard 收起，避免 Escape 抢在跳转前
        await settleAfterAct(before);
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
        const before = capturePageMarker();

        // 面板内的年/月/日格子：只点格子本身，禁止再走「打开选择器」逻辑
        // （否则 closest(date-picker) 会命中面板容器，变成 focus 输入框）
        if (isInsidePickerPanel(target) || isPickerCellElement(target)) {
          const cell = resolvePickerCellTarget(target);
          await this.cursor.moveTo(cell);
          await this.cursor.playClick();
          pointerClick(cell, { focus: false });
          this.dismissPageChrome({ hard: false });
          await settleAfterAct(before);
          await wait(220);
          return;
        }

        const trigger = resolvePickerTrigger(target);
        await this.cursor.moveTo(trigger);
        await this.cursor.playClick();
        const preserveOverlay = shouldPreserveOverlayAfterClick(trigger);
        // 日期等选择器：合成 click 不会 focus，必须显式 focus input 才能弹出面板
        activateInteractiveTarget(trigger);
        // 先软清强制样式；日期/下拉等浮层打开后禁止 Escape/点空白硬关
        this.dismissPageChrome({ hard: false });
        await settleAfterAct(before);
        if (
          preserveOverlay ||
          hasVisibleTransientOverlay() ||
          hasVisibleDateTimePicker()
        ) {
          await wait(280);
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
  }

  /**
   * 收起强制揭开态与宿主下拉。
   * - soft：leave + 清 CSS
   * - hard：祖先链 leave + 常见打开态清理 + Escape + 点页面中部空白（顶栏 hover 菜单常无视角落 click）
   */
  dismissPageChrome(options: { hard?: boolean } = {}) {
    const hard = options.hard === true;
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
    if (!hard) return;
    // 日期/时间面板已开时：只清顶栏菜单态，禁止 Escape / 点空白（否则面板瞬间消失）
    const pickerOpen = hasVisibleDateTimePicker();
    try {
      closeHostNavMenus();
      if (pickerOpen) return;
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
      // 点视口中下部空白，避开顶栏；比 (2,2) 更能关掉 hover 下拉
      const point = pickOutsideClickPoint();
      dispatchClickAt(point.x, point.y);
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

/** 点击后是否应保留浮层（日期/时间/下拉），避免 Escape 立刻关掉 */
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
      '[role="combobox"], [aria-haspopup], [aria-expanded="true"], [role="spinbutton"], [class*="date"], [class*="picker"], [class*="calendar"], [class*="time-editor"]',
    )
  ) {
    return true;
  }
  const hasPopup = (target.getAttribute('aria-haspopup') || '').toLowerCase();
  if (hasPopup && hasPopup !== 'false') return true;
  return false;
}

/** 页面上是否已出现可见的对话框 / 列表 / 日期时间面板 */
function hasVisibleTransientOverlay(): boolean {
  const nodes = document.querySelectorAll<HTMLElement>(
    [
      '[role="dialog"]',
      '[aria-modal="true"]',
      '[role="listbox"]',
      '[role="grid"]',
      '[role="tree"]',
      '[role="menu"]',
      // Element / Ant 等常见选择器浮层（无 ARIA role 时也要识别）
      '.el-picker__popper',
      '.el-date-picker',
      '.el-picker-panel',
      '.ant-picker-dropdown',
      '[class*="picker__popper"]',
      '[class*="datepicker"]',
      '[class*="date-picker"]',
      '[class*="picker-panel"]',
      '[class*="picker-dropdown"]',
    ].join(','),
  );
  for (const el of nodes) {
    if (isEffectivelyVisibleOverlay(el)) return true;
  }
  // 兜底：可见的通用 popper，但排除纯 tooltip
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>('.el-popper, [class*="popper"]'),
  )) {
    if (!isEffectivelyVisibleOverlay(el)) continue;
    const cls = el.className?.toString?.() || '';
    if (/tooltip|popover-message|message/i.test(cls)) continue;
    if (
      el.querySelector(
        'table, [role="grid"], [class*="date"], [class*="picker"], [class*="calendar"], [role="listbox"]',
      )
    ) {
      return true;
    }
  }
  return false;
}

function isEffectivelyVisibleOverlay(el: HTMLElement): boolean {
  try {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.hasAttribute('hidden')) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width >= 24 && rect.height >= 24;
  } catch {
    return false;
  }
}

/** 打开中的日期/时间面板（不含触发用的 input 外壳） */
function isInsidePickerPanel(el: HTMLElement): boolean {
  return Boolean(
    el.closest(
      [
        '.el-picker__popper',
        '.el-picker-panel',
        '.el-date-picker',
        '.el-date-range-picker',
        '.ant-picker-dropdown',
        '[class*="picker__popper"]',
        '[class*="picker-panel"]',
        '[class*="picker-dropdown"]',
        '[class*="year-table"]',
        '[class*="month-table"]',
        '[class*="date-table"]',
        '[class*="time-panel"]',
        '[class*="time-spinner"]',
      ].join(','),
    ),
  );
}

function isPickerCellElement(el: HTMLElement): boolean {
  const cls = el.className?.toString?.() || '';
  if (
    /(?:^|[\s_-])(?:cell|available|current|today|in-range|ant-picker-cell)(?:$|[\s_-])/i.test(
      cls,
    )
  ) {
    return true;
  }
  if (el.closest('[class*="year-table"], [class*="month-table"], [class*="date-table"]')) {
    const tag = el.tagName.toLowerCase();
    if (tag === 'td' || tag === 'th' || tag === 'a' || tag === 'button') {
      return true;
    }
  }
  return false;
}

/** 格子优先点内部可点叶子（Element 的 a.cell / Ant 的 .ant-picker-cell-inner） */
function resolvePickerCellTarget(el: HTMLElement): HTMLElement {
  if (
    el.matches(
      'a, button, [role="gridcell"], [role="option"], .cell, [class*="cell-inner"], [class*="picker-cell"]',
    )
  ) {
    return el;
  }
  const inner = el.querySelector<HTMLElement>(
    'a.cell, a, button, [class*="cell-inner"], .cell, div, span',
  );
  if (inner && isEffectivelyVisible(inner)) return inner;
  return el;
}

/**
 * 优先点日期/时间选择器外壳（比只点内部 input 更稳）。
 * 注意：面板内的格子不要走这里。
 */
function resolvePickerTrigger(el: HTMLElement): HTMLElement {
  if (isInsidePickerPanel(el)) return el;
  const wrap = el.closest(
    '[class*="date-editor"], [class*="datepicker"], [class*="picker-input"], [class*="time-picker"], [class*="time-editor"], [aria-haspopup="dialog"], [aria-haspopup="listbox"], [aria-haspopup="true"]',
  );
  // 输入外壳；勿把已打开的面板容器当成触发器
  if (wrap instanceof HTMLElement && !isInsidePickerPanel(wrap)) {
    return wrap;
  }
  const antOrElInput = el.closest(
    '.el-date-editor, .ant-picker, [class*="ant-picker"]',
  );
  if (
    antOrElInput instanceof HTMLElement &&
    !isInsidePickerPanel(antOrElInput) &&
    !/dropdown|panel|popper/i.test(antOrElInput.className?.toString?.() || '')
  ) {
    return antOrElInput;
  }
  const scope = el.parentElement ?? el;
  const icon = scope.querySelector<HTMLElement>(
    '[class*="suffix"], [class*="prefix"], [class*="picker-icon"], [class*="calendar"], [class*="icon-date"], [class*="icon-time"]',
  );
  if (icon && isEffectivelyVisible(icon)) return icon;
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
      '[class*="date-editor"], [class*="datepicker"], [class*="date-picker"], [class*="picker-input"], [class*="ant-picker"], [class*="time-picker"], [class*="time-editor"], [class*="picker"]',
    ) as HTMLElement | null) || el;
  const inputs = Array.from(
    scope.querySelectorAll<HTMLInputElement>('input:not([type="hidden"])'),
  );
  const usable = inputs.find((c) => !isNonEditableGhostControl(c));
  if (usable) return usable;
  // Element 日期框常是 readonly；ghost 判定偏严时仍要拿它来 focus
  const readonlyInput = inputs.find(
    (c) =>
      !c.disabled &&
      (c.readOnly || c.hasAttribute('readonly')) &&
      c.tabIndex >= 0,
  );
  return readonlyInput ?? null;
}

function looksLikeDateTimePicker(el: HTMLElement): boolean {
  if (findDatePickerInput(el)) {
    const input = findDatePickerInput(el)!;
    if (
      /^(date|time|datetime-local|month|week)$/i.test(input.type || '') ||
      input.readOnly ||
      input.hasAttribute('readonly')
    ) {
      if (
        input.closest(
          '[class*="date"], [class*="picker"], [class*="calendar"], [class*="time"]',
        )
      ) {
        return true;
      }
    }
  }
  return Boolean(
    el.closest(
      '[class*="date-editor"], [class*="datepicker"], [class*="date-picker"], [class*="ant-picker"], [class*="time-picker"], [class*="time-editor"], [class*="picker__popper"]',
    ),
  );
}

/**
 * 激活可交互目标：普通控件 pointerClick；日期/时间选择器额外保证 input focus。
 * Element Plus 等组件靠 focus 打开面板，仅靠合成 click 无效。
 * 逐步尝试，避免连点导致 toggle 又关掉。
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
      '[class*="date-editor"], [class*="datepicker"], [class*="date-picker"], [class*="ant-picker"], [class*="time-picker"], [class*="picker"]',
    ) as HTMLElement | null) || trigger;

  // 1) Element Plus：mousedown + focus input
  if (input) {
    pointerClick(input);
    if (hasVisibleDateTimePicker()) return;
  }

  // 2) Ant Design 等：点外壳（勿再对已打开面板 toggle）
  if (wrap && wrap !== input) {
    pointerClick(wrap, { focus: false });
    if (input) tryFocusElement(input);
    if (hasVisibleDateTimePicker()) return;
  }

  // 3) 点日历图标
  const icon = wrap.querySelector<HTMLElement>(
    '[class*="suffix"], [class*="prefix"], [class*="picker-icon"], [class*="calendar"], [class*="icon-date"], [class*="icon-time"]',
  );
  if (icon && isEffectivelyVisible(icon)) {
    pointerClick(icon, { focus: false });
    if (input) tryFocusElement(input);
  }
}

/** native date/month/week 尽量写成规范值，提高 set value 成功率 */
function normalizeDateLikeValue(
  raw: string,
  type: string,
): string {
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    if (type === 'month') return t.slice(0, 7);
    if (type === 'week') return t;
    return t.slice(0, 10);
  }
  const m = t.match(
    /^(\d{4})[./年-](\d{1,2})(?:[./月-](\d{1,2}))?/,
  );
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
    relatedTarget: document.body,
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

/** 从节点一路 leave 到 header/nav，覆盖「优加就业」这类顶栏 hover 菜单 */
function dispatchLeaveChain(el: HTMLElement) {
  let cur: HTMLElement | null = el;
  for (let i = 0; i < 12 && cur; i += 1) {
    if (cur === document.body || cur === document.documentElement) break;
    dispatchSyntheticLeave(cur);
    stripOpenMenuClasses(cur);
    if (/^(HEADER|NAV)$/i.test(cur.tagName)) break;
    if (
      /header|navbar|nav-bar|el-menu|ant-menu|top-nav|topbar/i.test(
        cur.className?.toString?.() || '',
      )
    ) {
      break;
    }
    cur = cur.parentElement;
  }
}

function stripOpenMenuClasses(el: HTMLElement) {
  el.classList.remove(
    'is-opened',
    'is-open',
    'open',
    'opened',
    'active',
    'is-active',
    'hover',
    'is-hover',
    'is-hovered',
    'hovering',
    'el-hover',
    'ant-menu-submenu-open',
    'ant-dropdown-open',
  );
  if (el.getAttribute('aria-expanded') === 'true') {
    el.setAttribute('aria-expanded', 'false');
  }
}

/** 清理顶栏里常见「打开中」的子菜单触发器 */
function closeHostNavMenus() {
  const roots = document.querySelectorAll<HTMLElement>(
    'header, nav, .el-menu--horizontal, .ant-menu-horizontal, [class*="navbar"], [class*="header-nav"], [class*="top-nav"], [class*="topbar"]',
  );
  const scopes =
    roots.length > 0
      ? Array.from(roots)
      : [document.body];
  for (const root of scopes) {
    dispatchSyntheticLeave(root);
    const nodes = root.querySelectorAll<HTMLElement>(
      '.is-opened, .is-open, .open, .el-sub-menu.is-opened, .el-submenu.is-opened, .ant-menu-submenu-open, [aria-expanded="true"]',
    );
    for (const node of Array.from(nodes)) {
      dispatchLeaveChain(node);
      stripOpenMenuClasses(node);
    }
  }
  // teleport 到 body 的菜单浮层：leave + Escape。
  // 切勿对日期/时间 picker 发 Escape（.el-picker__popper 也带 .el-popper，会把刚打开的面板关掉）
  for (const pop of Array.from(
    document.querySelectorAll<HTMLElement>(
      '.el-dropdown__popper, .ant-dropdown, .el-popper, [class*="dropdown"]',
    ),
  )) {
    if (!isEffectivelyVisible(pop)) continue;
    if (isDateTimePickerOverlay(pop)) continue;
    dispatchSyntheticLeave(pop);
    pop.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  }
}

/** 日期/时间选择面板（Element/Ant 等），hard dismiss 必须跳过 */
function isDateTimePickerOverlay(el: HTMLElement): boolean {
  const cls = el.className?.toString?.() || '';
  if (
    /picker__popper|datepicker|date-picker|date-editor|picker-panel|picker-dropdown|time-picker|time-panel|calendar/i.test(
      cls,
    )
  ) {
    return true;
  }
  if (
    el.matches(
      '.el-picker__popper, .el-date-picker, .el-picker-panel, .ant-picker-dropdown',
    )
  ) {
    return true;
  }
  return Boolean(
    el.querySelector(
      '[class*="date-table"], [class*="month-table"], [class*="year-table"], [class*="picker-panel"], [class*="calendar"], [class*="time-spinner"]',
    ),
  );
}

function hasVisibleDateTimePicker(): boolean {
  const nodes = document.querySelectorAll<HTMLElement>(
    [
      '.el-picker__popper',
      '.el-date-picker',
      '.el-picker-panel',
      '.ant-picker-dropdown',
      '[class*="picker__popper"]',
      '[class*="datepicker"]',
      '[class*="date-picker"]',
      '[class*="picker-panel"]',
      '[class*="picker-dropdown"]',
    ].join(','),
  );
  for (const el of nodes) {
    if (isEffectivelyVisibleOverlay(el)) return true;
  }
  for (const el of Array.from(
    document.querySelectorAll<HTMLElement>('.el-popper, [class*="popper"]'),
  )) {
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
      Math.max(140, rect.top + Math.min(220, Math.max(rect.height * 0.35, 160))),
    ),
  );
  return { x, y };
}

function dispatchClickAt(clientX: number, clientY: number) {
  let target = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
  // 若点到助手 / 光标 / 仍开着的下拉，下移再取点
  for (let i = 0; i < 4; i += 1) {
    if (
      !target ||
      target.closest?.('[data-agent-cursor], [data-agent-shadow-root], .agent-widget, .el-popper, .ant-dropdown')
    ) {
      clientY = Math.min(window.innerHeight - 40, clientY + 80);
      target = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
      continue;
    }
    break;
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
