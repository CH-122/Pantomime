import type {
  ChatRequest,
  ManifestFeature,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';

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

探索与决策（通用，禁止依赖固定业务词表硬匹配）：
- SDK 只提供结构化候选（可见/悬停揭开的短控件、区域关系）。「点哪个」必须由你根据用户目标与控件文案语义判断。
- 目标词与按钮文案经常不一致（例如改信息≠按钮就叫改信息）；用常识选最可能推进目标的 uid。
- 执行器会自动滚入视口、并在 hover 时揭开同行隐藏操作；你负责选 uid 与动作类型。
- 优先顺序：① 已可见且语义匹配的短操作 → click；② hover 相关行/卡片后，下一轮在新出现的操作里语义选择；③ 再换 Tab/菜单/其它区域。
- hover 后若快照多出新的短操作，优先评估并 click，不要无意义反复 hover 同一节点。
- 若存在 snapshot.regions：按「区域 → 条件动作」规划；reveal=hover|menu 时先 hover 父区域再 click。
- 看 loop.history：换未试过的 uid/策略；避免机械重复。
- 至少 2～3 次有效探索后，才能结论「做不到」。
- uid 必须来自 snapshot.tree 或 snapshot.regions；fill 要 text；hover/click/waitFor 要 uid。
- 提交/确认/支付/删除类高风险操作 → sensitivity=confirm。
- 回复用简体中文；type=act 时用一两句说明正在尝试什么、为什么。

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

  const payload = {
    goal: request.message,
    platformId: request.platformId,
    intent,
    route: request.context?.currentRoute ?? request.context?.snapshot?.route,
    args: request.context?.args ?? {},
    strategyHint:
      '候选由结构扫描提供；请你语义判断点哪个。目标词不必等于按钮文案。可见相关操作直接 click，否则 hover 揭开后再选。',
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
