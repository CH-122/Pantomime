/** 虚拟鼠标：移动到目标矩形并播放点击反馈 */
export class CursorOverlay {
  private readonly el: HTMLDivElement;
  private readonly ring: HTMLDivElement;
  private x = 24;
  private y = 24;
  private destroyed = false;

  constructor(private readonly root: HTMLElement = document.body) {
    this.el = document.createElement('div');
    this.el.setAttribute('data-agent-cursor', 'true');
    Object.assign(this.el.style, {
      position: 'fixed',
      left: '0',
      top: '0',
      width: '18px',
      height: '18px',
      borderRadius: '50%',
      background: '#0f6b5c',
      border: '2px solid #fff',
      boxShadow: '0 4px 14px rgba(15, 107, 92, 0.45)',
      zIndex: '2147483646',
      pointerEvents: 'none',
      opacity: '0',
      transform: `translate(${this.x}px, ${this.y}px)`,
      transition:
        'transform 420ms cubic-bezier(0.22, 1, 0.36, 1), opacity 200ms ease',
    } as CSSStyleDeclaration);

    this.ring = document.createElement('div');
    Object.assign(this.ring.style, {
      position: 'absolute',
      inset: '-6px',
      borderRadius: '50%',
      border: '2px solid rgba(15, 107, 92, 0.45)',
      opacity: '0',
      transform: 'scale(0.6)',
      transition: 'opacity 220ms ease, transform 220ms ease',
    } as CSSStyleDeclaration);
    this.el.appendChild(this.ring);
    this.root.appendChild(this.el);
  }

  show() {
    if (this.destroyed) return;
    this.el.style.opacity = '1';
  }

  async hide() {
    if (this.destroyed) return;
    this.el.style.opacity = '0';
    await wait(220);
  }

  /** 移动到元素或矩形中心 */
  async moveTo(target: DOMRect | HTMLElement): Promise<void> {
    this.show();
    const rect =
      target instanceof HTMLElement ? target.getBoundingClientRect() : target;
    this.x = rect.left + rect.width / 2 - 9;
    this.y = rect.top + rect.height / 2 - 9;
    this.el.style.transform = `translate(${this.x}px, ${this.y}px)`;
    await wait(450);
  }

  /** 点击波纹动画 */
  async playClick(): Promise<void> {
    this.show();
    this.ring.style.opacity = '1';
    this.ring.style.transform = 'scale(1.35)';
    await wait(180);
    this.ring.style.opacity = '0';
    this.ring.style.transform = 'scale(0.6)';
    await wait(120);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.el.remove();
  }
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}
