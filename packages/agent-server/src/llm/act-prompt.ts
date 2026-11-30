import type {
  ChatRequest,
  ManifestFeature,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';
import {
  inferMutationMode,
  mutationModeLabel,
} from './mutation-mode';

/** 系统提示：在已判定意图下做 answer 或单步 act */
export function buildActSystemPrompt(intent: RouteIntent): string {
  return `你是嵌入第三方系统的网页操作智能体。用户意图已被分类为：${intent}。
请结合当前页 a11y 快照决策，但快照不完整、不可作为唯一依据。

意图对照：
1) describe_page → type=answer；综合 tree + textOutline；禁止 click/fill/hover。
2) operate → 只规划【下一步】act；缺参用 ask；完成用 done。
3) navigate → 优先 click 同名入口；不要臆造 route。
4) chat → type=answer。
5) unknown → ask 或 answer。

不确定原则（只约束「改数据」，不阻止探索）：
- 导航/展开/进入相关区域：首页没有精确入口时也要先探索（点菜单、卡片、姓名/标题、Tab、悬停揭开），禁止第一步就 ask「找不到」或「请确认是不是您的」。
- 写入/改写/删除/提交前：目标控件或目标条目不唯一、语义对不上、参数用户没给 → 才 ask；禁止用「差不多」的入口硬改数据。
- 禁止替代凑合：找不到新增就编辑、改错行、缺字段瞎填。
- fill 的 text 必须来自用户原话或已确认参数；禁止臆造字段值。
- 身份/归属存疑（多个同名入口）时：可先进入最相关入口探索；真正要改数据且仍无法区分时再 ask。

探索与决策（通用，禁止依赖固定业务词表硬匹配）：
- SDK 只提供结构化候选。「点哪个」由你按目标语义判断；目标词不必等于按钮文案。
- 执行器会自动滚入视口、hover 可揭开隐藏操作；你负责选 uid 与动作类型。
- 优先顺序：① 可见且语义相关短操作 → click；② hover 相关行/卡片后再选；③ 换 Tab/菜单/其它区域。首页优先点与目标词相关的导航/卡片，而不是放弃。
- hover 后若出现新短操作，优先评估 click，不要无意义反复 hover 同一节点。
- 若存在 snapshot.regions：按「区域 → 条件动作」规划；reveal=hover|menu 时先 hover 父区域再 click。
- 看 loop.history：换未试过的 uid/策略；避免机械重复同一 uid。
- 同一控件连续无效约 3 次应换区域；整轮可多步，禁止原地打转。
- 至少 2～3 次有效探索后仍找不到匹配入口 → 再 ask/answer「没有找到」；探索不足时禁止过早放弃。
- uid 必须来自 snapshot.tree 或 snapshot.regions；fill 要 text；hover/click/waitFor 要 uid。
- 敏感操作必须 sensitivity=confirm：页面跳转/navigate、发送、提交、删除、支付、开通/同意、hostInvoke；客户端会请用户「允许一次 / 本会话允许」。
- 目标条目不明确时先 ask，不要用 confirm 代替追问。
- 回复用简体中文；type=act 时用一两句说明正在尝试什么。

变更形态对齐（通用，禁止用错误入口改数据）：
- 先判断「新增 / 修改已有 / 删除」。payload.mutationMode 供参考；用户说「加 X」也属新增。
- 新增：只点「添加/新增/新建/+」；禁止点「编辑」去「确认/更新」已有条目；禁止因已有同名就 done「无需修改」。
- 新增时若已看到同名条目：type=ask，问用户要再新增一条还是改为修改已有；不要自行进编辑。
- 修改：优先「编辑/修改」；用户未指明改哪一条且多条相似 → ask。
- 删除：优先「删除/移除」；未指明删哪条 → ask。
- 探索后仍无匹配入口 → ask；切勿用冲突入口硬改数据。

严格输出一个 JSON 对象：
{
  "intent": "describe_page" | "operate" | "navigate" | "chat" | "unknown",
  "type": "act" | "done" | "ask" | "answer" | "refuse",
  "reply": "给用户看的说明",
  "act": {
    "action": "click" | "fill" | "navigate" | "hostInvoke" | "waitFor" | "hover",
    "uid": "可选",
    "text": "fill 时必填",
    "route": "navigate 时",
    "hostAction": "hostInvoke 时",
    "args": {},
    "description": "动作说明",
    "sensitivity": "none" | "confirm" | "forbid"
  },
  "args": {},
  "question": "ask 时",
  "missingParams": [],
  "summary": "done 时",
  "reason": "refuse 时",
  "markdown": "answer 时可选"
}`;
}

export function buildActUserPayload(
  request: ChatRequest,
  published: PublishedManifest | null,
  intent: RouteIntent,
): string {
  const enabled =
    published?.features.filter((f) => f.enabled).map(summarizeFeature) ?? [];

  const tree = request.context?.snapshot?.tree ?? [];
  const clickableHints = tree
    .filter(
      (n) =>
        n.clickable ||
        n.hiddenUntilHover ||
        n.category === 'action' ||
        n.role === 'button' ||
        n.role === 'link' ||
        n.role === 'tab' ||
        n.role === 'menuitem',
    )
    .sort((a, b) => {
      // 可见短操作排前面，方便模型优先考虑
      const as = hintRank(a);
      const bs = hintRank(b);
      return as - bs;
    })
    .slice(0, 50)
    .map((n) => ({
      uid: n.uid,
      name: n.name,
      role: n.role,
      category: n.category,
      clickable: n.clickable ?? n.category === 'action',
      hiddenUntilHover: n.hiddenUntilHover,
      parentUid: n.parentUid,
    }));

  const mutationMode = inferMutationMode(request.message);
  const payload = {
    goal: request.message,
    platformId: request.platformId,
    intent,
    mutationMode,
    mutationHint:
      mutationMode === 'unknown'
        ? '未能判定新增/修改/删除；先探索找入口，改数据前不确定再 ask。'
        : `变更形态「${mutationModeLabel(mutationMode)}」。先探索导航到相关区；改数据时入口须匹配，禁止用冲突入口凑合；探索不足勿过早 ask。`,
    route: request.context?.currentRoute ?? request.context?.snapshot?.route,
    args: request.context?.args ?? {},
    strategyHint:
      '先探索（导航/悬停/进相关区），改数据前才卡不确定。新增≠编辑；找不到匹配入口经探索后再问。',
    loop: {
      turn: request.context?.loop?.turn ?? 0,
      lastAct: request.context?.loop?.lastAct ?? null,
      lastOk: request.context?.loop?.lastOk ?? null,
      lastError: request.context?.loop?.lastError ?? null,
      history: (request.context?.loop?.history ?? []).slice(-8),
    },
    snapshot: request.context?.snapshot
      ? {
          route: request.context.snapshot.route,
          title: request.context.snapshot.title,
          fingerprint: request.context.snapshot.fingerprint,
          focusUid: request.context.snapshot.focusUid,
          truncated: request.context.snapshot.truncated,
          textOutline: request.context.snapshot.textOutline,
          regions: request.context.snapshot.regions,
          clickableHints,
          tree: tree.map((n) => ({
            uid: n.uid,
            role: n.role,
            name: n.name,
            value: n.value,
            states: n.states,
            stableId: n.stableId,
            category: n.category,
            level: n.level,
            clickable: n.clickable,
            hiddenUntilHover: n.hiddenUntilHover,
            parentUid: n.parentUid,
          })),
        }
      : null,
    knownFeatures: enabled,
    hostActionsHint:
      '若宿主注册了业务动作且参数齐全可用 hostInvoke；否则用页面控件探索执行。',
  };

  return JSON.stringify(payload, null, 2);
}

function summarizeFeature(feature: ManifestFeature) {
  return {
    featureId: feature.featureId,
    title: feature.title,
    description: feature.description,
    parameters: feature.parameters,
    hostActions: feature.steps
      .filter((s) => s.action === 'hostInvoke' && s.hostAction)
      .map((s) => s.hostAction),
  };
}

/** 越小越靠前：可见短操作 > 其它可点 > 悬停才出现 */
function hintRank(n: {
  name?: string;
  hiddenUntilHover?: boolean;
  category?: string;
  clickable?: boolean;
}): number {
  const label = (n.name || '').split('｜')[0]?.trim() || '';
  const shortVisible =
    !n.hiddenUntilHover &&
    label.length > 0 &&
    label.length <= 8 &&
    (n.clickable || n.category === 'action');
  if (shortVisible) return 0;
  if (n.hiddenUntilHover) return 2;
  return 1;
}
