/**
 * 彩色箭头虚拟光标（非圆点）：
 * tip 对准目标中心；移动带残影；点击有波纹。
 */

import { Z_CURSOR, Z_CURSOR_GHOST } from './zLayers';

const ACCENT = '#2563eb';
const ACCENT_LIGHT = '#38bdf8';
const ACCENT_DEEP = '#7c3aed';
const ACCENT_SHADOW = 'rgba(37, 99, 235, 0.4)';

/** 光标图形尺寸（箭头外接盒） */
const CURSOR_W = 28;
const CURSOR_H = 36;
/** 热点：箭头尖相对左上角 */
const HOTSPOT_X = 4;
const HOTSPOT_Y = 2;

const GHOST_SCALE = 0.72;
const EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';
const GHOST_INTERVAL_MS = 40;
const GHOST_FADE_MS = 320;
const MAX_GHOSTS_PER_MOVE = 12;

/** 跨次重建时记住上次尖端位置，避免每次从左上角冒出 */
let lastTipX: number | null = null;
let lastTipY: number | null = null;

function defaultParkPos(): { x: number; y: number } {
  const vw = window.innerWidth || 800;
  const vh = window.innerHeight || 600;
  // 默认停在视口右下内侧，绝不用 (0,0)/(24,24)
  return {
    x: Math.max(48, vw - CURSOR_W - 72),
    y: Math.max(48, vh - CURSOR_H - 96),
  };
}

/** 虚拟鼠标：平滑移向目标 + 路径残影 + 点击波纹 */
export class CursorOverlay {
  private readonly el: HTMLDivElement;
  private readonly ring: HTMLDivElement;
  private readonly ghosts: HTMLDivElement[] = [];
  private x: number;
  private y: number;
  private destroyed = false;
  private visible = false;
  private positioned = false;
  private moveToken = 0;
  private ghostTimer: number | null = null;

  constructor(private readonly root: HTMLElement = document.body) {
    const park =
      lastTipX !== null && lastTipY !== null
        ? { x: lastTipX - HOTSPOT_X, y: lastTipY - HOTSPOT_Y }
        : defaultParkPos();
    this.x = park.x;
    this.y = park.y;

    this.el = document.createElement('div');
    this.el.setAttribute('data-agent-cursor', 'true');
    Object.assign(this.el.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: `${CURSOR_W}px`,
      height: `${CURSOR_H}px`,
      zIndex: Z_CURSOR,
      pointerEvents: 'none',
      opacity: '0',
      transform: `translate(${this.x}px, ${this.y}px)`,
      transition: 'opacity 200ms ease',
      willChange: 'transform, opacity',
      filter: `drop-shadow(0 2px 4px ${ACCENT_SHADOW}) drop-shadow(0 6px 14px rgba(124, 58, 237, 0.28))`,
    } as CSSStyleDeclaration);

    this.el.innerHTML = pointerSvgMarkup();

    this.ring = document.createElement('div');
    Object.assign(this.ring.style, {
      position: 'absolute',
      left: `${HOTSPOT_X - 14}px`,
      top: `${HOTSPOT_Y - 14}px`,
      width: '28px',
      height: '28px',
      borderRadius: '50%',
      border: `2px solid ${ACCENT_LIGHT}`,
      boxShadow: `0 0 0 4px rgba(56, 189, 248, 0.2)`,
      opacity: '0',
      transform: 'scale(0.55)',
      transition: 'opacity 220ms ease, transform 220ms ease',
      pointerEvents: 'none',
    } as CSSStyleDeclaration);
    this.el.appendChild(this.ring);
    this.root.appendChild(this.el);
  }

  show() {
    if (this.destroyed) return;
    this.visible = true;
    this.el.style.opacity = '1';
  }

  async hide() {
    if (this.destroyed) return;
    this.stopGhosts();
    this.clearGhosts();
    this.visible = false;
    this.el.style.opacity = '0';
    await wait(220);
  }

  /** 移动到元素或矩形中心（尖端对准中心） */
  async moveTo(target: DOMRect | HTMLElement): Promise<void> {
    if (this.destroyed) return;
    const rect =
      target instanceof HTMLElement ? target.getBoundingClientRect() : target;

    // 无效几何（隐藏/未布局）时保持原地，避免飞向左上角
    if (!isValidTargetRect(rect)) {
      this.show();
      return;
    }

    const destX = rect.left + rect.width / 2 - HOTSPOT_X;
    const destY = rect.top + rect.height / 2 - HOTSPOT_Y;

    if (!this.positioned) {
      // 已有历史位置则从那里滑出；否则从目标旁进入，绝不从 (0,0) 闪现
      if (lastTipX === null || lastTipY === null) {
        const entry = entryPointNear(destX, destY);
        this.setPositionImmediate(entry.x, entry.y);
      }
      this.positioned = true;
      this.show();
      await nextFrame();
      await nextFrame();
    } else {
      this.show();
    }

    const dist = Math.hypot(destX - this.x, destY - this.y);
    if (dist < 1) {
      this.rememberTip(destX, destY);
      return;
    }

    const durationMs = clamp(280, 280 + dist * 0.35, 700);
    const token = ++this.moveToken;
    this.startGhosts(token);
    this.el.style.transition = `transform ${durationMs}ms ${EASING}, opacity 200ms ease`;
    void this.el.offsetWidth;
    this.rememberTip(destX, destY);
    this.el.style.transform = `translate(${this.x}px, ${this.y}px)`;

    await waitForTransformEnd(this.el, durationMs);
    if (token === this.moveToken) {
      this.stopGhosts();
    }
  }

  /** 点击波纹（绕箭头尖） */
  async playClick(): Promise<void> {
    if (this.destroyed) return;
    this.show();
    this.ring.style.opacity = '1';
    this.ring.style.transform = 'scale(1.45)';
    // 轻压一下箭头
    this.el.style.filter = `drop-shadow(0 1px 2px ${ACCENT_SHADOW}) brightness(1.08)`;
    await wait(180);
    this.ring.style.opacity = '0';
    this.ring.style.transform = 'scale(0.55)';
    this.el.style.filter = `drop-shadow(0 2px 4px ${ACCENT_SHADOW}) drop-shadow(0 6px 14px rgba(124, 58, 237, 0.28))`;
    await wait(120);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.moveToken += 1;
    this.stopGhosts();
    this.clearGhosts();
    this.el.remove();
  }

  private setPositionImmediate(x: number, y: number) {
    this.rememberTip(x, y);
    this.el.style.transition = 'opacity 200ms ease';
    this.el.style.transform = `translate(${this.x}px, ${this.y}px)`;
    this.positioned = true;
    void this.el.offsetWidth;
  }

  private rememberTip(x: number, y: number) {
    this.x = x;
    this.y = y;
    lastTipX = x + HOTSPOT_X;
    lastTipY = y + HOTSPOT_Y;
  }

  private startGhosts(token: number) {
    this.stopGhosts();
    let count = 0;
    this.ghostTimer = window.setInterval(() => {
      if (this.destroyed || token !== this.moveToken) {
        this.stopGhosts();
        return;
      }
      if (count >= MAX_GHOSTS_PER_MOVE) {
        this.stopGhosts();
        return;
      }
      this.spawnGhost(this.readTipPoint());
      count += 1;
    }, GHOST_INTERVAL_MS);
  }

  private stopGhosts() {
    if (this.ghostTimer !== null) {
      window.clearInterval(this.ghostTimer);
      this.ghostTimer = null;
    }
  }

  private readTipPoint(): { x: number; y: number } {
    const r = this.el.getBoundingClientRect();
    return {
      x: r.left + HOTSPOT_X,
      y: r.top + HOTSPOT_Y,
    };
  }

  private spawnGhost(tip: { x: number; y: number }) {
    const ghost = document.createElement('div');
    ghost.setAttribute('data-agent-cursor-ghost', 'true');
    const w = CURSOR_W * GHOST_SCALE;
    const h = CURSOR_H * GHOST_SCALE;
    Object.assign(ghost.style, {
      position: 'fixed',
      left: `${tip.x - HOTSPOT_X * GHOST_SCALE}px`,
      top: `${tip.y - HOTSPOT_Y * GHOST_SCALE}px`,
      width: `${w}px`,
      height: `${h}px`,
      opacity: '0.4',
      transform: 'scale(1)',
      transition: `opacity ${GHOST_FADE_MS}ms ease, transform ${GHOST_FADE_MS}ms ease`,
      zIndex: Z_CURSOR_GHOST,
      pointerEvents: 'none',
      filter: 'saturate(1.2)',
    } as CSSStyleDeclaration);
    ghost.innerHTML = pointerSvgMarkup(true);
    this.root.appendChild(ghost);
    this.ghosts.push(ghost);
    void ghost.offsetWidth;
    ghost.style.opacity = '0';
    ghost.style.transform = 'scale(0.65)';
    window.setTimeout(() => {
      ghost.remove();
      const idx = this.ghosts.indexOf(ghost);
      if (idx >= 0) this.ghosts.splice(idx, 1);
    }, GHOST_FADE_MS + 40);
  }

  private clearGhosts() {
    for (const g of this.ghosts) {
      g.remove();
    }
    this.ghosts.length = 0;
  }
}

/** 经典指针箭头 + 蓝→青→紫渐变填充 */
function pointerSvgMarkup(ghost = false): string {
  const gradId = ghost
    ? `agent-cursor-g-${Math.random().toString(16).slice(2, 8)}`
    : 'agent-cursor-grad';
  const opacity = ghost ? '0.85' : '1';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 28 36" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="${gradId}" x1="4" y1="2" x2="22" y2="30" gradientUnits="userSpaceOnUse">
      <stop stop-color="${ACCENT_LIGHT}"/>
      <stop offset="0.45" stop-color="${ACCENT}"/>
      <stop offset="1" stop-color="${ACCENT_DEEP}"/>
    </linearGradient>
  </defs>
  <path opacity="${opacity}" fill="url(#${gradId})" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"
    d="M4.2 2.4 L4.2 28.2 L10.1 22.8 L14.8 33.2 L18.6 31.6 L13.7 21.4 L21.6 21.4 Z"/>
</svg>`;
}

function isValidTargetRect(rect: DOMRect): boolean {
  if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return false;
  if (rect.width < 1 || rect.height < 1) return false;
  if (
    rect.left === 0 &&
    rect.top === 0 &&
    rect.right === 0 &&
    rect.bottom === 0
  ) {
    return false;
  }
  return true;
}

function entryPointNear(
  destX: number,
  destY: number,
): { x: number; y: number } {
  const margin = 48;
  const vw = window.innerWidth || 800;
  const vh = window.innerHeight || 600;
  return {
    x: clamp(margin, destX - 72, vw - CURSOR_W - margin),
    y: clamp(margin, destY - 56, vh - CURSOR_H - margin),
  };
}

function waitForTransformEnd(
  el: HTMLElement,
  durationMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      el.removeEventListener('transitionend', onEnd);
      window.clearTimeout(timer);
      resolve();
    };
    const onEnd = (ev: TransitionEvent) => {
      if (ev.target !== el) return;
      if (ev.propertyName !== 'transform') return;
      finish();
    };
    el.addEventListener('transitionend', onEnd);
    const timer = window.setTimeout(finish, durationMs + 32);
  });
}

function clamp(min: number, value: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function nextFrame() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}
