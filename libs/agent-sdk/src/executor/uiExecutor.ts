import type { ManifestStep } from '@athena/agent-protocol';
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

/** 按 Published Manifest 步骤驱动宿主 DOM / 路由 / hostActions */
export class UiExecutor {
  private readonly cursor: CursorOverlay;
  private readonly stepTimeoutMs: number;

  constructor(private readonly options: UiExecutorOptions = {}) {
    this.cursor = new CursorOverlay();
    this.stepTimeoutMs = options.stepTimeoutMs ?? 8000;
  }

  async runSteps(
    steps: ManifestStep[],
    args: Record<string, unknown>,
  ): Promise<void> {
    for (const step of steps) {
      await withTimeout(
        this.runStep(step, args),
        this.stepTimeoutMs,
        `步骤超时：${step.stepId} (${step.action})`,
      );
    }
  }

  destroy() {
    this.cursor.destroy();
  }

  private async runStep(
    step: ManifestStep,
    args: Record<string, unknown>,
  ): Promise<void> {
    switch (step.action) {
      case 'navigate':
        await this.navigate(step.route ?? '/');
        return;
      case 'click': {
        const el = this.requireAnchor(step.anchor);
        await this.cursor.moveTo(el);
        await this.cursor.playClick();
        el.click();
        return;
      }
      case 'fill': {
        const el = this.requireAnchor(step.anchor);
        const key = step.paramBinding;
        if (!key) {
          throw new Error(`fill 步骤缺少 paramBinding：${step.stepId}`);
        }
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
        const el = this.requireAnchor(step.anchor);
        await this.cursor.moveTo(el);
        return;
      }
      case 'hostInvoke': {
        const name = step.hostAction;
        if (!name) {
          throw new Error(`hostInvoke 缺少 hostAction：${step.stepId}`);
        }
        const fn = this.options.hostActions?.[name];
        if (!fn) {
          throw new Error(`未注册 hostAction：${name}`);
        }
        await fn(args);
        return;
      }
      default:
        throw new Error(`未知步骤动作：${(step as ManifestStep).action}`);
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

  private requireAnchor(anchor?: string): HTMLElement {
    if (!anchor) {
      throw new Error('步骤缺少 anchor');
    }
    const el = document.querySelector<HTMLElement>(
      `[data-agent-id="${cssEscape(anchor)}"]`,
    );
    if (!el) {
      throw new Error(`未找到锚点：[data-agent-id="${anchor}"]`);
    }
    return el;
  }

  private fillElement(el: HTMLElement, value: string) {
    if (
      el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement ||
      el instanceof HTMLSelectElement
    ) {
      el.focus();
      el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    throw new Error('锚点不是可填写控件');
  }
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
