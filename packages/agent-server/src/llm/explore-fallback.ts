import type {
  A11yNode,
  AgentAct,
  ChatRequest,
  ChatResponse,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

const MIN_EXPLORE_BEFORE_GIVE_UP = 3;

/**
 * 操作类意图若过早放弃：用通用探索补一步。
 * 不靠业务同义词表；优先点「已可见的短操作」，再 hover 揭开，再点邻近内容。
 */
export function applyExploreFallback(
  request: ChatRequest,
  intent: RouteIntent,
  response: ChatResponse,
): ChatResponse {
  if (intent !== 'operate' && intent !== 'navigate') return response;

  const type = response.decision.type;
  if (type === 'act' || type === 'ask' || type === 'execute' || type === 'enrich') {
    return response;
  }

  if (type === 'done' && !looksLikeGiveUp(response.reply)) return response;

  const history = request.context?.loop?.history ?? [];
  const exploreCount = history.filter((h) =>
    isExploreAction(h.act.action),
  ).length;
  if (exploreCount >= MIN_EXPLORE_BEFORE_GIVE_UP) return response;

  const tree = request.context?.snapshot?.tree ?? [];
  if (!tree.length) return response;

  const tried = new Set(
    history.map((h) => h.act.uid).filter((uid): uid is string => Boolean(uid)),
  );
  const goalTokens = tokenizeGoal(request.message);
  const candidate = pickExploreCandidate(tree, tried, goalTokens, history);
  if (!candidate) return response;

  const action = chooseExploreAction(candidate, history);
  const act: AgentAct = {
    action,
    uid: candidate.uid,
    description:
      action === 'hover'
        ? `探索：揭开「${candidate.name}」附近操作`
        : `探索：点击「${candidate.name}」推进目标`,
    sensitivity: 'none',
  };
  if (candidate.parentUid) {
    act.args = { parentUid: candidate.parentUid };
  }

  const verb = action === 'hover' ? '先看看' : '试着点一下';
  return {
    decision: {
      type: 'act',
      act,
      args: request.context?.args ?? {},
      confirmRequired: false,
    },
    reply: `我接着${verb}「${candidate.name}」，看看能不能推进你的目标。`,
  };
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
      score: scoreNode(n, goalTokens, relatedContentUids, history, tree),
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

  if (tokensHit(name, goalTokens)) score += 10;

  // 可见短操作：字面不必等于目标词，但是通用入口
  if (isAction && !n.hiddenUntilHover && isShortLabel(name)) {
    score += 14;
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
  return goal
    .toLowerCase()
    .split(/[\s,，。、:：/\\|()（）【】\[\]{}"'“”]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .filter(
      (t) =>
        !['帮我', '打开', '进入', '点击', '一下', '进行', '操作', '页面'].includes(
          t,
        ),
    );
}
