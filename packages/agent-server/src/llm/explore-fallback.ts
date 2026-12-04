import type {
  A11yNode,
  AgentAct,
  ChatRequest,
  ChatResponse,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';
import {
  buildEnrichResponse,
  extractFocus,
} from './enrich-needed';
import {
  inferMutationMode,
  mutationScoreDelta,
} from './mutation-mode';

const MIN_EXPLORE_BEFORE_GIVE_UP = 3;
const ORDINAL_IN_PAGE_RE = /第\s*\d+\s*个/;

/**
 * 操作类意图若过早放弃：用通用探索补一步。
 * 不靠业务同义词表；优先点「已可见的短操作」，再 hover 揭开，再点邻近内容。
 */
export function applyExploreFallback(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
  options?: { arrived?: boolean },
): ChatResponse {
  if (intent !== 'operate' && intent !== 'navigate') return response;

  const type = response.decision.type;
  if (type === 'act' || type === 'enrich') {
    return response;
  }

  const history = request.context?.loop?.history ?? [];
  const exploreCount = history.filter((h) =>
    isExploreAction(h.act.action),
  ).length;

  // 过早 ask（入口找不到/身份存疑）且尚未充分探索 → 改成继续探索
  if (type === 'ask') {
    // 结构化选项 / 已到达后的缺参追问：不得被探索顶掉
    if (
      (response.decision.choices?.length ?? 0) > 0 ||
      options?.arrived === true ||
      hasFormMissingParams(response.decision.missingParams)
    ) {
      return response;
    }
    if (
      !shouldOverridePrematureAsk(
        response.reply,
        response.decision.question,
        exploreCount,
      )
    ) {
      return response;
    }
  } else if (type === 'done') {
    if (!looksLikeGiveUp(response.reply)) return response;
  } else if (type === 'answer') {
    // operate/navigate 下的 answer 多半跑偏成说明页；不靠文案关键词，直接改回探索
  } else {
    // refuse 等：仅在像放弃且还可探索时介入
    if (!looksLikeGiveUp(response.reply || '')) return response;
  }

  if (exploreCount >= MIN_EXPLORE_BEFORE_GIVE_UP) return response;

  const tree = request.context?.snapshot?.tree ?? [];
  if (!tree.length) return response;

  // 序数点选：优先 enrich，禁止随机 hover/短链抢走目标
  const enrichCount = request.context?.loop?.enrichCount ?? 0;
  const hasRegions = (request.context?.snapshot?.regions?.length ?? 0) > 0;
  if (
    ORDINAL_IN_PAGE_RE.test(request.message || '') &&
    enrichCount < 1 &&
    !hasRegions
  ) {
    return buildEnrichResponse({
      needed: true,
      reason: 'ordinal_explore_upgrade_enrich',
      reply: '要找的是第几项，我先补充查看页面上的卡片和分区，再继续。',
      focus: extractFocus(request.message),
    });
  }

  const tried = new Set(
    history.map((h) => h.act.uid).filter((uid): uid is string => Boolean(uid)),
  );
  const goalTokens = tokenizeGoal(request.message);
  const mutationMode = inferMutationMode(request.message);
  const candidate = pickExploreCandidate(
    tree,
    tried,
    goalTokens,
    history,
    mutationMode,
  );
  if (!candidate) return response;

  const action = chooseExploreAction(candidate, history);
  const act: AgentAct = {
    action,
    uid: candidate.uid,
    description:
      action === 'hover'
        ? `揭开「${candidate.name}」`
        : `打开「${candidate.name}」`,
    sensitivity: 'none',
  };
  if (candidate.parentUid) {
    act.args = { parentUid: candidate.parentUid };
  }

  const label = (candidate.name || '').trim() || '相关入口';
  return {
    decision: {
      type: 'act',
      act,
      args: request.context?.args ?? {},
      confirmRequired: false,
    },
    reply:
      action === 'hover'
        ? `先展开「${label}」。`
        : `接下来点击「${label}」。`,
  };
}

function hasFormMissingParams(missingParams?: string[]): boolean {
  if (!missingParams?.length) return false;
  return missingParams.some((p) =>
    /form|field|名称|name|model|金额|amount|param/i.test(p),
  );
}

function isExploreAction(action: AgentAct['action']): boolean {
  return (
    action === 'hover' ||
    action === 'click' ||
    action === 'waitFor' ||
    action === 'fill'
  );
}

function looksLikeGiveUp(reply: string): boolean {
  return /无法|没有|不能|找不到|做不到|无法继续|无法执行|未见|不存在/.test(
    reply || '',
  );
}

/**
 * 探索不足时的 ask：若是「入口找不到 / 请确认是不是您的」→ 应继续探索；
 * 若是缺参数、改/删哪一条等必须用户回答的 → 保留 ask。
 */
function shouldOverridePrematureAsk(
  reply: string | undefined,
  question: string | undefined,
  exploreCount: number,
): boolean {
  if (exploreCount >= MIN_EXPLORE_BEFORE_GIVE_UP) return false;
  const text = `${reply || ''} ${question || ''}`;

  const needsUserParam =
    /请提供|还缺|缺少参数|填什么|改成什么|具体内容|具体数值/.test(text) ||
    /名称|模型|金额|充值|选项|告诉我/.test(text) ||
    /规划路径|协助操作|看操作路径/.test(text) ||
    /再新增|改为修改|还是.*修改|新增.*还是|用编辑代替/.test(text) ||
    (/改哪|删哪|哪一条|哪一项|哪一个/.test(text) &&
      !/入口|按钮|页面|找不到/.test(text));
  if (needsUserParam) return false;

  if (
    /未显示|找不到|无法确认|是否为您|是不是您|当前首页|当前页面|没有.*入口|无法进入|请指.*入口|请确认/.test(
      text,
    )
  ) {
    return true;
  }

  // 前两步就 ask 且不像缺参 → 偏向继续探索
  return exploreCount < 2;
}

/**
 * 可见可点 → 直接 click；仅 hiddenUntilHover / 纯正文才 hover。
 */
function chooseExploreAction(
  node: A11yNode,
  history: Array<{ act: AgentAct; ok: boolean }>,
): 'hover' | 'click' {
  const hovered = history.some(
    (h) => h.act.action === 'hover' && h.act.uid === node.uid && h.ok,
  );
  if (node.hiddenUntilHover && !hovered) return 'hover';

  if (
    (node.category === 'action' || node.clickable) &&
    !node.hiddenUntilHover
  ) {
    return 'click';
  }

  if (
    (node.category === 'content' ||
      node.role === 'text' ||
      node.role === 'generic') &&
    !hovered
  ) {
    return 'hover';
  }

  if (node.category === 'action' || node.clickable) {
    return hovered || !node.hiddenUntilHover ? 'click' : 'hover';
  }
  return hovered ? 'click' : 'hover';
}

function pickExploreCandidate(
  tree: A11yNode[],
  tried: Set<string>,
  goalTokens: string[],
  history: Array<{ act: AgentAct; ok: boolean }>,
  mutationMode: ReturnType<typeof inferMutationMode>,
): A11yNode | null {
  const relatedContentUids = new Set(
    tree
      .filter((n) => n.category === 'content' || n.role === 'text')
      .filter((n) => tokensHit(n.name || '', goalTokens))
      .map((n) => n.uid),
  );

  const scored = tree
    .filter((n) => n.uid && !tried.has(n.uid))
    .filter((n) => !n.states?.includes('disabled'))
    .map((n) => ({
      node: n,
      score: scoreNode(
        n,
        goalTokens,
        relatedContentUids,
        history,
        tree,
        mutationMode,
      ),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  return scored[0]?.node ?? null;
}

/**
 * 通用打分（无业务词典）：
 * 1) 目标词命中
 * 2) 已可见短操作（推进修改/下载等目标的主路径）
 * 3) 与目标相关正文同区域（parentUid）
 * 4) 悬停才出现的操作
 */
function scoreNode(
  n: A11yNode,
  goalTokens: string[],
  relatedContentUids: Set<string>,
  history: Array<{ act: AgentAct; ok: boolean }>,
  tree: A11yNode[],
  mutationMode: ReturnType<typeof inferMutationMode>,
): number {
  let score = 0;
  const name = (n.name || '').trim();
  const isAction = Boolean(
    n.clickable ||
      n.category === 'action' ||
      n.role === 'button' ||
      n.role === 'link' ||
      n.role === 'menuitem',
  );

  const hitGoal = tokensHit(name, goalTokens);
  if (hitGoal) score += 10;
  if (isAction) score += mutationScoreDelta(mutationMode, name);

  // 可见短操作：命中目标词才高分；未命中只给微弱分，避免无关短链接抢走带序数的页内目标
  if (isAction && !n.hiddenUntilHover && isShortLabel(name)) {
    score += hitGoal ? 14 : goalHasOrdinal(goalTokens) ? 0 : 2;
  }

  // 同区域：父级或兄弟内容命中目标词
  if (isAction && n.parentUid && relatedContentUids.has(n.parentUid)) {
    score += 12;
  }
  if (isAction && relatedContentUids.size > 0) {
    const near = tree.some(
      (c) =>
        relatedContentUids.has(c.uid) &&
        roughlyNear(n, c),
    );
    if (near) score += 8;
  }

  if (n.hiddenUntilHover) score += 5;
  if (isAction) score += 4;

  if (
    n.role === 'button' ||
    n.role === 'link' ||
    n.role === 'tab' ||
    n.role === 'menuitem'
  ) {
    score += 3;
  }

  // 未试过的相关正文：可 hover 揭开，但分低于可见短操作
  if (
    (n.category === 'content' || n.role === 'text') &&
    name.length >= 2 &&
    name.length <= 32
  ) {
    score += tokensHit(name, goalTokens) ? 6 : 2;
  }

  if ((n.depth ?? 0) >= 6 && (n.depth ?? 0) <= 22) score += 1;

  const last = history[history.length - 1];
  if (last?.ok && last.act.action === 'hover') {
    if (n.hiddenUntilHover) score += 6;
    if (n.parentUid && last.act.uid === n.parentUid) score += 10;
  }

  if (n.role === 'region' || n.role === 'main' || n.role === 'navigation') {
    score -= 3;
  }

  // 没有可点性的大段正文降权
  if (!isAction && name.length > 40) score -= 4;

  return score;
}

function isShortLabel(name: string): boolean {
  const base = name.split('｜')[0]?.trim() || name;
  return base.length >= 1 && base.length <= 8;
}

function roughlyNear(a: A11yNode, b: A11yNode): boolean {
  if (a.parentUid && a.parentUid === b.uid) return true;
  if (b.parentUid && b.parentUid === a.uid) return true;
  if (a.parentUid && b.parentUid && a.parentUid === b.parentUid) return true;
  const da = a.depth ?? 0;
  const db = b.depth ?? 0;
  return Math.abs(da - db) <= 2;
}

function tokensHit(name: string, tokens: string[]): boolean {
  const n = name.toLowerCase();
  return tokens.some((t) => t.length >= 2 && n.includes(t));
}

function tokenizeGoal(goal: string): string[] {
  return extractGoalTokens(goal);
}

/** 中文无空格时优先抽出「第N个…」结构片段，不做业务同义词表 */
function extractGoalTokens(goal: string): string[] {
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

  const ordinal = raw.match(/第\s*\d+\s*个\s*[\u4e00-\u9fff\w]{0,8}/);
  if (ordinal) push(ordinal[0].replace(/\s+/g, ''));

  for (const part of raw.split(/[\s,，。、:：/\\|()（）【】\[\]{}"'“”]+/)) {
    push(part);
  }

  // 整句无分隔时：再抽序数本身，供命中「第六个」类描述
  const ordinalBare = raw.match(/第\s*\d+\s*个/);
  if (ordinalBare) push(ordinalBare[0].replace(/\s+/g, ''));

  return out.slice(0, 12);
}

function goalHasOrdinal(goalTokens: string[]): boolean {
  return goalTokens.some((t) => /第\s*\d+\s*个/.test(t));
}
