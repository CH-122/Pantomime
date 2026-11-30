/** 换页后等待可交互控件出现，避免空快照导致 ask 并标 idle */

const INTERACTIVE =
  'a[href], button, [role="button"], [role="link"], input, select, textarea, [contenteditable="true"]';

export function countInteractiveControls(root: ParentNode = document): number {
  try {
    return root.querySelectorAll(INTERACTIVE).length;
  } catch {
    return 0;
  }
}

export function isSnapshotThin(treeLength: number): boolean {
  return treeLength < 6;
}

/**
 * 轮询直到可点控件足够多且短暂稳定，或超时。
 * @returns 是否达到就绪阈值
 */
export async function waitForPageReady(options?: {
  timeoutMs?: number;
  minControls?: number;
  stableMs?: number;
  onTick?: (count: number) => void;
}): Promise<boolean> {
  const timeoutMs = options?.timeoutMs ?? 5500;
  const minControls = options?.minControls ?? 4;
  const stableMs = options?.stableMs ?? 280;
  const start = Date.now();
  let best = 0;

  while (Date.now() - start < timeoutMs) {
    const count = countInteractiveControls(document);
    best = Math.max(best, count);
    options?.onTick?.(count);
    if (count >= minControls) {
      await wait(stableMs);
      const again = countInteractiveControls(document);
      best = Math.max(best, again);
      if (again >= minControls) return true;
    }
    await wait(160);
  }
  return best >= Math.max(1, Math.floor(minControls / 2));
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}
