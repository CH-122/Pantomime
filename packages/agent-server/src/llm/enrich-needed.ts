import type {
  ChatRequest,
  ChatResponse,
  PageSnapshot,
  RuntimeDecision,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

const MAX_ENRICH = 2;

/**
 * 页面结构信息是否不够用 → 需要 SDK 补充扫描 regions。
 * 判定保持通用：截断 / 探索无进展 / 存在悬停线索但操作仍推进不了。
 * 不用业务同义词表。`reason` 仅内部日志；`reply` 给人看。
 */
export function evaluateEnrichNeed(
  request: ChatRequest,
  intent: RouteIntent,
): EnrichNeed {
  const empty: EnrichNeed = {
    needed: false,
    reason: '',
    reply: '',
    focus: [],
  };
  if (intent !== 'operate' && intent !== 'navigate') return empty;

  const snap = request.context?.snapshot;
  if (!snap) return empty;

  const enrichCount = request.context?.loop?.enrichCount ?? 0;
  if (enrichCount >= MAX_ENRICH) return empty;
  if (enrichCount >= 1) return empty;
  if (snap.regions && snap.regions.length > 0) return empty;

  const focus = extractFocus(request.message);
  const tree = snap.tree ?? [];
  const visibleActions = tree.filter(
    (n) =>
      (n.clickable || n.category === 'action') &&
      !n.hiddenUntilHover &&
      !n.states?.includes('disabled'),
  );
  const hasHoverHidden = tree.some((n) => n.hiddenUntilHover);
  const history = request.context?.loop?.history ?? [];
  const exploreCount = history.filter((h) =>
    ['hover', 'click', 'waitFor'].includes(h.act.action),
  ).length;

  // 「第 N 个 …」页内点选：扁平树常缺有序卡片/幻灯项，先深扫 regions（结构信号，非业务词）
  if (ORDINAL_IN_PAGE_RE.test(request.message || '')) {
    return {
      needed: true,
      reason: 'ordinal_in_page_need_regions',
      reply: '要找的是第几项，我先补充查看页面上的卡片和分区，再继续。',
      focus,
    };
  }

  // 已有足够可见操作入口时，交给 LLM / 通用探索，不必补扫
  if (visibleActions.length >= 3 && !snap.truncated) {
    return empty;
  }

  // 几乎没有可点短操作，且疑似有悬停层 → 升级
  if (visibleActions.length === 0 && hasHoverHidden) {
    return {
      needed: true,
      reason: 'visible_actions_low_hover_hints',
      reply: '页面上还有未展开的操作，我先补充查看卡片和悬停区域，再继续。',
      focus,
    };
  }

  if (exploreCount >= 2 && visibleActions.length <= 1) {
    return {
      needed: true,
      reason: 'explore_stuck_few_actions',
      reply: '可操作入口还不清楚，我先补充查看页面结构，再继续。',
      focus,
    };
  }

  if (snap.truncated && visibleActions.length <= 2) {
    return {
      needed: true,
      reason: 'snapshot_truncated_few_actions',
      reply: '当前页面信息还不完整，我先补充查看页面结构，再继续。',
      focus,
    };
  }

  return empty;
}

export interface EnrichNeed {
  needed: boolean;
  /** 内部诊断码 / 日志用，不对用户展示 */
  reason: string;
  /** 用户可见说明 */
  reply: string;
  focus: string[];
}

export function buildEnrichResponse(need: EnrichNeed): ChatResponse {
  const decision: RuntimeDecision = {
    type: 'enrich',
    reason: need.reply || '补充查看页面结构',
    focus: need.focus.length ? need.focus : undefined,
  };
  return {
    decision,
    reply:
      need.reply ||
      '当前页面信息还不完整，我先补充查看页面结构，再继续。',
  };
}

export function maybeUpgradeGiveUpToEnrich(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  const type = response.decision.type;
  if (type === 'act' || type === 'enrich') {
    return response;
  }

  const enrichCount = request.context?.loop?.enrichCount ?? 0;
  const askOrGiveUpText = `${response.reply || ''} ${
    type === 'ask' ? response.decision.question || '' : ''
  }`;

  // 已点过入口却说「没有输入框/弹窗」：优先补扫弹层，而不是直接 ask 结束
  if (
    (type === 'ask' || type === 'done') &&
    enrichCount < 1 &&
    looksLikeMissingOverlay(askOrGiveUpText)
  ) {
    const history = request.context?.loop?.history ?? [];
    const clickedOk = history.some(
      (h) => h.ok && (h.act.action === 'click' || h.act.action === 'hover'),
    );
    if (clickedOk) {
      return buildEnrichResponse({
        needed: true,
        reason: 'missing_overlay_after_click',
        reply: '点击后还没看到表单或对话框，我先补充查看弹层和卡片区域，再继续。',
        focus: extractFocus(request.message),
      });
    }
  }

  if (type === 'ask') return response;
  if (type === 'done' && !looksLikeGiveUp(response.reply)) return response;

  const need = evaluateEnrichNeed(request, intent);
  if (!need.needed) return response;
  return buildEnrichResponse(need);
}

function looksLikeMissingOverlay(text: string): boolean {
  return /未显示|没有.*输入|未见.*控件|没有.*窗口|没有.*弹|未出现|班级码|弹窗|对话框|表单/.test(
    text || '',
  );
}

/** 带序数的页内点选（如「第 6 个 …」）；仅结构信号 */
const ORDINAL_IN_PAGE_RE = /第\s*\d+\s*个/;

export function extractFocus(goal: string): string[] {
  const raw = (goal || '').toLowerCase();
  const out: string[] = [];
  const stop = new Set([
    '帮我',
    '打开',
    '进入',
    '点击',
    '一下',
    '进行',
    '操作',
    '页面',
  ]);
  const push = (t: string) => {
    const s = t.trim();
    if (s.length < 2 || stop.has(s) || out.includes(s)) return;
    out.push(s);
  };

  // 中文无空格：优先抽出「第N个…」结构片段，避免整句当一个 focus（无业务词表）
  const ordinal = raw.match(/第\s*\d+\s*个\s*[\u4e00-\u9fff\w]{0,8}/);
  if (ordinal) push(ordinal[0].replace(/\s+/g, ''));
  const ordinalBare = raw.match(/第\s*\d+\s*个/);
  if (ordinalBare) push(ordinalBare[0].replace(/\s+/g, ''));
  for (const part of raw.split(/[\s,，。、:：/\\|()（）【】\[\]{}"'“”]+/)) {
    push(part);
  }
  return out.slice(0, 8);
}

function looksLikeGiveUp(reply: string): boolean {
  return /无法|没有|不能|找不到|做不到|无法继续|无法执行|未见|不存在/.test(
    reply || '',
  );
}

export function snapshotHasActionHint(
  snap: PageSnapshot | undefined,
): boolean {
  if (!snap) return false;
  return (snap.tree ?? []).some(
    (n) => n.clickable || n.category === 'action' || n.hiddenUntilHover,
  );
}
