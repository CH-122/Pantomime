/**
 * 全视口彩色渐变描边 + 宿主交互锁：
 * - 边框装饰：pointer-events none
 * - 透明拦截层：挡住用户点击/滚动；Widget（更高 z-index）仍可操作
 * - agent 合成事件直接打到 DOM 节点，不受拦截层影响
 */

import { Z_FOCUS_FRAME } from './zLayers';

const STYLE_ATTR = 'data-agent-focus-frame-style';
const LOCK_ATTR = 'data-agent-page-lock';

const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

export class AgentFocusFrame {
  private readonly root: HTMLElement;
  private readonly el: HTMLDivElement;
  private destroyed = false;
  private visible = false;
  private locked = false;
  private readonly onWheel: (ev: Event) => void;
  private readonly onTouchMove: (ev: Event) => void;
  private readonly onKeyDown: (ev: KeyboardEvent) => void;

  constructor(mount: HTMLElement = document.body) {
    ensureStyles();
    this.root = mount;
    this.el = document.createElement('div');
    this.el.setAttribute('data-agent-focus-frame', 'true');
    this.el.setAttribute(LOCK_ATTR, '1');
    this.el.setAttribute('aria-hidden', 'true');
    this.el.className = 'agent-focus-frame';
    this.el.innerHTML = `
      <div class="agent-focus-frame__shield" aria-hidden="true"></div>
      <div class="agent-focus-frame__glow"></div>
      <div class="agent-focus-frame__edge agent-focus-frame__edge--t"></div>
      <div class="agent-focus-frame__edge agent-focus-frame__edge--r"></div>
      <div class="agent-focus-frame__edge agent-focus-frame__edge--b"></div>
      <div class="agent-focus-frame__edge agent-focus-frame__edge--l"></div>
      <div class="agent-focus-frame__badge">助手操作中 · 页面已锁定</div>
    `;
    this.root.appendChild(this.el);

    this.onWheel = (ev) => {
      if (!this.locked) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    this.onTouchMove = (ev) => {
      if (!this.locked) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    this.onKeyDown = (ev) => {
      if (!this.locked) return;
      if (!SCROLL_KEYS.has(ev.key)) return;
      if (isEventFromAgentWidget(ev.target)) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
  }

  show() {
    if (this.destroyed) return;
    this.visible = true;
    this.el.classList.add('agent-focus-frame--on');
    this.lockPage();
  }

  hide() {
    if (this.destroyed) return;
    this.visible = false;
    this.el.classList.remove('agent-focus-frame--on');
    this.unlockPage();
  }

  isVisible() {
    return this.visible;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unlockPage();
    this.el.remove();
  }

  private lockPage() {
    if (this.locked) return;
    this.locked = true;
    // 不用 html/body overflow:hidden：会打乱宿主 fixed/弹层/日期面板布局
    document.documentElement.setAttribute(LOCK_ATTR, '1');
    window.addEventListener('wheel', this.onWheel, {
      capture: true,
      passive: false,
    });
    window.addEventListener('touchmove', this.onTouchMove, {
      capture: true,
      passive: false,
    });
    window.addEventListener('keydown', this.onKeyDown, true);
  }

  private unlockPage() {
    if (!this.locked) return;
    this.locked = false;
    document.documentElement.removeAttribute(LOCK_ATTR);
    window.removeEventListener('wheel', this.onWheel, true);
    window.removeEventListener('touchmove', this.onTouchMove, true);
    window.removeEventListener('keydown', this.onKeyDown, true);
  }
}

function isEventFromAgentWidget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      '[data-agent-shadow-root], [data-agent-focus-frame], .agent-widget',
    ),
  );
}

function ensureStyles() {
  if (document.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = document.createElement('style');
  style.setAttribute(STYLE_ATTR, 'true');
  style.textContent = `
.agent-focus-frame {
  position: fixed;
  inset: 0;
  z-index: ${Z_FOCUS_FRAME};
  pointer-events: none;
  opacity: 0;
  transition: opacity 220ms ease;
  --aff-a: #38bdf8;
  --aff-b: #2563eb;
  --aff-c: #7c3aed;
  --aff-d: #ec4899;
  --aff-e: #22d3ee;
}
.agent-focus-frame--on {
  opacity: 1;
}
.agent-focus-frame--on .agent-focus-frame__shield {
  pointer-events: auto;
}
.agent-focus-frame__shield {
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: rgba(15, 23, 42, 0.04);
  cursor: not-allowed;
}
.agent-focus-frame__glow {
  position: absolute;
  inset: 0;
  pointer-events: none;
  box-shadow:
    inset 0 0 40px rgba(37, 99, 235, 0.12),
    inset 0 0 80px rgba(124, 58, 237, 0.08);
  opacity: 0.9;
}
.agent-focus-frame__edge {
  position: absolute;
  pointer-events: none;
  background: linear-gradient(
    90deg,
    var(--aff-a),
    var(--aff-b),
    var(--aff-c),
    var(--aff-d),
    var(--aff-e),
    var(--aff-a)
  );
  background-size: 300% 300%;
  animation: agent-focus-flow 3.2s linear infinite;
  border-radius: 2px;
  box-shadow: 0 0 12px rgba(56, 189, 248, 0.45), 0 0 24px rgba(124, 58, 237, 0.25);
}
.agent-focus-frame__edge--t {
  top: 0; left: 0; right: 0;
  height: 3px;
}
.agent-focus-frame__edge--b {
  bottom: 0; left: 0; right: 0;
  height: 3px;
  animation-direction: reverse;
}
.agent-focus-frame__edge--l {
  top: 0; bottom: 0; left: 0;
  width: 3px;
  background: linear-gradient(
    180deg,
    var(--aff-a),
    var(--aff-b),
    var(--aff-c),
    var(--aff-d),
    var(--aff-e),
    var(--aff-a)
  );
  background-size: 300% 300%;
}
.agent-focus-frame__edge--r {
  top: 0; bottom: 0; right: 0;
  width: 3px;
  background: linear-gradient(
    180deg,
    var(--aff-e),
    var(--aff-d),
    var(--aff-c),
    var(--aff-b),
    var(--aff-a),
    var(--aff-e)
  );
  background-size: 300% 300%;
  animation-direction: reverse;
}
.agent-focus-frame__badge {
  position: absolute;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  pointer-events: none;
  padding: 6px 14px;
  border-radius: 999px;
  font: 600 12px/1.2 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: 0.04em;
  color: #fff;
  background:
    linear-gradient(135deg, rgba(37, 99, 235, 0.92), rgba(124, 58, 237, 0.92));
  border: 1px solid rgba(255, 255, 255, 0.35);
  box-shadow: 0 4px 18px rgba(37, 99, 235, 0.35);
  white-space: nowrap;
}
@keyframes agent-focus-flow {
  0% { background-position: 0% 50%; }
  100% { background-position: 100% 50%; }
}
@media (prefers-reduced-motion: reduce) {
  .agent-focus-frame__edge {
    animation: none;
  }
}
`;
  document.documentElement.appendChild(style);
}
