/**
 * 纯图标按钮：结构语义名 + 区块标题上下文。
 * 仅识别通用 UI 图标形态（plus/edit/…），不做业务同义词表。
 */

/** class / data-icon / use[href] 上的图标形态 → 短中文名 */
const ICON_SHAPE_LABELS: Array<{ re: RegExp; label: string }> = [
  {
    re: /(^|[-_\s.])(plus|add|create|xinzen|xinzeng|el-icon-plus|anticon-plus|icon-plus|icon-add)([-_\s.]|$)/i,
    label: '添加',
  },
  {
    re: /(^|[-_\s.])(edit|pencil|modify|el-icon-edit|anticon-edit|icon-edit)([-_\s.]|$)/i,
    label: '编辑',
  },
  {
    re: /(^|[-_\s.])(delete|remove|trash|el-icon-delete|anticon-delete|icon-delete|icon-del)([-_\s.]|$)/i,
    label: '删除',
  },
  {
    re: /(^|[-_\s.])(search|el-icon-search|anticon-search|icon-search)([-_\s.]|$)/i,
    label: '搜索',
  },
  {
    re: /(^|[-_\s.])(download|el-icon-download|anticon-download|icon-download)([-_\s.]|$)/i,
    label: '下载',
  },
  {
    re: /(^|[-_\s.])(upload|el-icon-upload|anticon-upload|icon-upload)([-_\s.]|$)/i,
    label: '上传',
  },
  {
    re: /(^|[-_\s.])(more|ellipsis|el-icon-more|anticon-more|icon-more)([-_\s.]|$)/i,
    label: '更多',
  },
  {
    re: /(^|[-_\s.])(close|el-icon-close|anticon-close|icon-close)([-_\s.]|$)/i,
    label: '关闭',
  },
  {
    re: /(^|[-_\s.])(setting|settings|el-icon-setting|anticon-setting|icon-setting)([-_\s.]|$)/i,
    label: '设置',
  },
  {
    re: /(^|[-_\s.])(send|submit|paper[-_]?plane|el-icon-s-promotion|anticon-send|icon-send|icon-submit)([-_\s.]|$)/i,
    label: '发送',
  },
  {
    re: /(^|[-_\s.])(calendar|datepicker|date[-_]?picker|timepicker|el-icon-date|el-icon-time|anticon-calendar|anticon-clock|icon-calendar|icon-date|icon-time)([-_\s.]|$)/i,
    label: '日期',
  },
];

/** 从元素及其图标子节点推断操作名；无则 null */
export function inferIconActionLabel(el: HTMLElement): string | null {
  const aria = (el.getAttribute('aria-label') || '').trim();
  if (aria) return clipName(aria, 24);

  const titled = (el.getAttribute('title') || '').trim();
  if (titled) return clipName(titled, 24);

  const svgTitle = findSvgTitle(el);
  if (svgTitle) return clipName(svgTitle, 24);

  const blob = iconDescriptorBlob(el);
  for (const { re, label } of ICON_SHAPE_LABELS) {
    if (re.test(blob)) return label;
  }

  const raw = (el.textContent || '').replace(/\s+/g, '');
  if (raw === '+' || raw === '＋') return '添加';

  // 作曲区（含 textarea）旁的纯图标按钮 → 发送
  const composerSend = inferComposerSendLabel(el);
  if (composerSend) return composerSend;

  return null;
}

/**
 * 通用结构启发：同容器内已有可编辑文本框、本钮几乎无字只有图标 →「发送」。
 * 不绑具体业务文案。
 */
function inferComposerSendLabel(el: HTMLElement): string | null {
  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute('role') || '').toLowerCase();
  if (tag !== 'button' && role !== 'button') return null;

  const visibleText = (el.textContent || '').replace(/\s+/g, '');
  if (visibleText.length > 0) return null;
  if (!el.querySelector('svg, img, i, [class*="icon"], [class*="Icon"]')) {
    return null;
  }

  const scope =
    el.closest(
      'form, [class*="chat"], [class*="Chat"], [class*="composer"], [class*="Composer"], [class*="input"], [class*="Input"], [class*="editor"], [class*="Editor"], [class*="qchat"]',
    ) || el.parentElement;
  if (!scope) return null;

  const fields = Array.from(
    scope.querySelectorAll<HTMLElement>(
      'textarea, input:not([type="hidden"]):not([type="file"]):not([type="button"]):not([type="submit"]), [contenteditable="true"]',
    ),
  ).filter((f) => {
    if (f === el || el.contains(f)) return false;
    if (f instanceof HTMLTextAreaElement || f instanceof HTMLInputElement) {
      if (f.readOnly || f.disabled || f.tabIndex < 0) return false;
    }
    const style = window.getComputedStyle(f);
    return style.visibility !== 'hidden' && style.display !== 'none';
  });
  if (!fields.length) return null;
  return '发送';
}

/**
 * 短操作名附上附近区块标题：`添加` + `语言/技能` → `添加（语言/技能）`
 */
export function withSectionContext(
  el: HTMLElement,
  actionName: string,
): string {
  const base = clipName(actionName, 48);
  if (!base) return base;
  const section = nearbySectionTitle(el);
  if (!section) return base;
  if (includesNormalized(base, section) || includesNormalized(section, base)) {
    return base;
  }
  if (base.length <= 6) {
    return clipName(`${base}（${section}）`, 48);
  }
  return clipName(`${base}｜${section}`, 48);
}

/** 空名可点控件：推断图标名并补区块上下文 */
export function resolveIconActionName(el: HTMLElement): string | null {
  const inferred = inferIconActionLabel(el);
  if (!inferred) return null;
  return withSectionContext(el, inferred);
}

function iconDescriptorBlob(el: HTMLElement): string {
  const parts: string[] = [
    el.className?.toString?.() || '',
    el.getAttribute('data-icon') || '',
    el.getAttribute('data-name') || '',
    el.getAttribute('data-type') || '',
  ];
  for (const node of Array.from(
    el.querySelectorAll<HTMLElement>(
      'svg, i, use, [class*="icon"], [class*="Icon"]',
    ),
  ).slice(0, 12)) {
    parts.push(node.className?.toString?.() || '');
    parts.push(node.getAttribute('data-icon') || '');
    parts.push(node.getAttribute('href') || '');
    parts.push(node.getAttribute('xlink:href') || '');
  }
  return parts.filter(Boolean).join(' ');
}

function findSvgTitle(el: HTMLElement): string {
  const titles = el.querySelectorAll('svg title, title');
  for (const t of Array.from(titles)) {
    const text = (t.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 1 && text.length <= 24) return text;
  }
  return '';
}

/** 找同卡片/区块的短标题（heading 或 title/header class） */
function nearbySectionTitle(el: HTMLElement): string | null {
  let cur: HTMLElement | null = el.parentElement;
  for (let depth = 0; depth < 8 && cur; depth += 1) {
    if (cur === document.body || cur === document.documentElement) break;

    const heads = cur.querySelectorAll<HTMLElement>(
      'h1,h2,h3,h4,h5,h6,[role="heading"],[class*="title"],[class*="Title"],[class*="header"],[class*="Header"],[class*="label"],[class*="Label"]',
    );
    for (const h of Array.from(heads)) {
      if (h === el || h.contains(el)) continue;
      if (el.contains(h)) continue;
      const text = cleanTitle(h);
      if (text) return text;
    }

    // 同级靠前的短标题节点
    const kids = Array.from(cur.children) as HTMLElement[];
    for (const kid of kids) {
      if (kid === el || kid.contains(el)) continue;
      if (
        !/(title|header|label|name|heading)/i.test(
          kid.className?.toString?.() || '',
        ) &&
        !/^H[1-6]$/.test(kid.tagName)
      ) {
        continue;
      }
      const text = cleanTitle(kid);
      if (text) return text;
    }

    cur = cur.parentElement;
  }
  return null;
}

function cleanTitle(el: HTMLElement): string | null {
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll(
      'button, a, input, svg, i, [role="button"], [class*="icon"], [class*="Icon"]',
    )
    .forEach((n) => n.remove());
  const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > 24) return null;
  // 排除纯符号
  if (/^[+\-×x✖︎…·•]+$/i.test(text)) return null;
  return text;
}

function includesNormalized(a: string, b: string): boolean {
  const na = a.replace(/\s+/g, '').toLowerCase();
  const nb = b.replace(/\s+/g, '').toLowerCase();
  return na.includes(nb) || nb.includes(na);
}

function clipName(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max)}…`;
}
