import type { ChatResponse, PageSnapshot } from '@pantomime/agent-protocol';

/** 基于 a11y 快照回答「当前页有什么」——含正文，不只按钮 */
export function describePageFromSnapshot(
  snapshot: PageSnapshot,
): ChatResponse {
  const title = snapshot.title || '未命名页面';
  const route = snapshot.route || '(未知路由)';

  const headings = uniqueNames(
    snapshot.tree
      .filter((n) => n.role === 'heading')
      .map((n) => (n.level ? `H${n.level} ${n.name}` : n.name)),
  );
  const regions = uniqueNames(
    snapshot.tree
      .filter(
        (n) =>
          n.category === 'structure' &&
          (n.role === 'navigation' ||
            n.role === 'main' ||
            n.role === 'region' ||
            n.role === 'dialog'),
      )
      .map((n) => n.name)
      .filter((n) => n && n !== 'region' && n !== 'navigation' && n !== 'main'),
  );
  const content = uniqueNames(
    (snapshot.textOutline && snapshot.textOutline.length
      ? snapshot.textOutline
      : snapshot.tree
          .filter((n) => n.category === 'content')
          .map((n) => n.name)
    ).filter((n) => n && !n.startsWith('#')),
  );
  const buttons = uniqueNames(
    snapshot.tree
      .filter((n) => n.role === 'button' || n.role === 'link')
      .filter((n) => !n.states?.includes('disabled'))
      .map((n) => n.name),
  );
  const inputs = snapshot.tree
    .filter((n) => n.role === 'textbox' || n.role === 'combobox')
    .map((n) => {
      const val = n.value ? `（已填：${truncate(n.value, 24)}）` : '（空）';
      return `${n.name || n.role}${val}`;
    });

  const lines: string[] = [`当前页：${title}`, `路由：${route}`];
  if (regions.length) lines.push(`区域：${regions.slice(0, 8).join('、')}`);
  if (headings.length) {
    lines.push(`标题：${headings.slice(0, 10).join('；')}`);
  }
  if (content.length) {
    lines.push(
      `正文要点：\n- ${content.slice(0, 15).join('\n- ')}${
        content.length > 15 ? '\n- …' : ''
      }`,
    );
  }
  if (inputs.length) {
    lines.push(
      `可输入：${inputs.slice(0, 8).join('；')}${inputs.length > 8 ? '…' : ''}`,
    );
  }
  if (buttons.length) {
    lines.push(
      `可点击：${buttons.slice(0, 12).join('、')}${
        buttons.length > 12 ? '…' : ''
      }`,
    );
  }
  if (
    !buttons.length &&
    !inputs.length &&
    !headings.length &&
    !content.length
  ) {
    lines.push('未扫描到明显页面内容（可能被隐藏或尚未渲染）。');
  }
  if (snapshot.truncated) {
    lines.push('（内容较多，列表已截断）');
  }

  const reply = lines.join('\n');
  return {
    decision: {
      type: 'answer',
      markdown: reply,
    },
    reply,
  };
}

function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const n = raw.trim();
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
