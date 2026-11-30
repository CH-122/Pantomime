import { marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import markdownLang from 'highlight.js/lib/languages/markdown';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('css', css);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('markdown', markdownLang);
hljs.registerLanguage('md', markdownLang);

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

marked.setOptions({ gfm: true, breaks: true });
marked.use({
  renderer: {
    code({ text, lang }: { text: string; lang?: string }) {
      const language = (lang || '').trim().toLowerCase();
      if (language === 'mermaid') {
        return `<div class="agent-widget__mermaid" data-aw-mermaid="${escapeHtml(text)}"><pre><code>${escapeHtml(text)}</code></pre></div>`;
      }
      if (language && hljs.getLanguage(language)) {
        try {
          const highlighted = hljs.highlight(text, { language }).value;
          return `<pre class="agent-widget__code"><code class="hljs language-${escapeHtml(language)}">${highlighted}</code></pre>`;
        } catch {
          /* fall through */
        }
      }
      return `<pre class="agent-widget__code"><code class="hljs">${escapeHtml(text)}</code></pre>`;
    },
  },
});

/** Markdown → 消毒后的 HTML（mermaid 块保留 data 属性，稍后懒渲染） */
export function renderMarkdown(source: string): string {
  const raw = marked.parse(source, { async: false }) as string;
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['data-aw-mermaid'],
  });
}

interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void;
  render: (
    id: string,
    text: string,
  ) => Promise<{ svg: string }>;
}

interface MermaidModule {
  default: MermaidApi;
}

/** CDN 懒加载，避免把 mermaid 打进宿主单文件（数 MB） */
const MERMAID_ESM =
  'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/+esm';

let mermaidReady: Promise<MermaidApi> | null = null;

function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidReady) {
    mermaidReady = import(
      /* @vite-ignore */
      MERMAID_ESM
    ).then((mod: MermaidModule) => mod.default);
  }
  return mermaidReady;
}

/** 在已挂载的消息根节点内把 mermaid 占位换成 SVG */
export async function enhanceMermaidDiagrams(
  root: ParentNode,
): Promise<void> {
  const nodes = root.querySelectorAll<HTMLElement>('[data-aw-mermaid]');
  if (!nodes.length) return;

  let api: MermaidApi;
  try {
    api = await loadMermaid();
  } catch (err) {
    for (const el of nodes) {
      const source = el.getAttribute('data-aw-mermaid') || '';
      el.classList.add('agent-widget__mermaid--error');
      el.innerHTML = `<pre class="agent-widget__code"><code>${escapeHtml(source)}</code></pre><div class="agent-widget__mermaid-err">图表库加载失败：${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
      el.setAttribute('data-aw-mermaid-done', '1');
      el.removeAttribute('data-aw-mermaid');
    }
    return;
  }

  api.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'neutral',
    fontFamily: 'Segoe UI, PingFang SC, Microsoft YaHei, sans-serif',
  });

  let index = 0;
  for (const el of nodes) {
    const source = el.getAttribute('data-aw-mermaid');
    if (!source?.trim()) continue;
    if (el.getAttribute('data-aw-mermaid-done') === '1') continue;
    const id = `aw-mermaid-${Date.now()}-${index++}`;
    try {
      const { svg } = await api.render(id, source);
      el.innerHTML = svg;
      el.setAttribute('data-aw-mermaid-done', '1');
      el.removeAttribute('data-aw-mermaid');
    } catch (err) {
      el.classList.add('agent-widget__mermaid--error');
      el.innerHTML = `<pre class="agent-widget__code"><code>${escapeHtml(source)}</code></pre><div class="agent-widget__mermaid-err">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`;
      el.setAttribute('data-aw-mermaid-done', '1');
    }
  }
}

export function statusLabelFromPhase(
  phase: string | undefined,
  message: string | undefined,
): string {
  if (message?.trim()) return message.trim();
  switch (phase) {
    case 'connecting':
      return '正在连接助手…';
    case 'connected':
      return '已连接，等待响应…';
    case 'intent':
    case 'recognizing':
      return '正在识别意图…';
    case 'planning':
      return '正在规划…';
    case 'acting':
    case 'executing':
      return '正在执行…';
    case 'scanning':
      return '正在扫描页面…';
    default:
      return phase ? `处理中（${phase}）…` : '处理中…';
  }
}
