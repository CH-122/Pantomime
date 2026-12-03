import type {
  ChatRequest,
  KnowledgeAgentProjection,
  ManifestFeature,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import type { RouteIntent } from '../runtime/intent-router';
import { sanitizeArgs } from './args-sanitize';
import {
  conversationBlock,
  type CompactConversation,
} from './conversation-memory';
import {
  inferMutationMode,
  mutationModeLabel,
} from './mutation-mode';

/** 系统提示：在已判定意图下做 answer 或单步 act */
export function buildActSystemPrompt(intent: RouteIntent): string {
  return `你是嵌入第三方系统的网页操作智能体。用户意图已被分类为：${intent}。
请结合当前页 a11y 快照与对话上下文决策，但快照不完整、不可作为唯一依据。
若有 conversation 文本，用它理解指代、省略参数与「继续/就这个」类追问；操作闭环中以 goal + args + loop 为准。
snapshot.tree 为缩进文本 a11y 树（见 treeFmt）：2 空格缩进表示父子；行格式 role "name" #uid [clk|hov|val=|st=|cat=|lv=]。act.uid 必须抄自 # 后面的标识（不要带 # 号）；regions 同理。

双通道（必须遵守）：
- iaNavPrior（若有）：来自已发布站点 IA 图谱，只作【粗导航 / 目标能力 / 弱路由 hint / 依据】。
- snapshot：当页可操作真相。【所有 click/fill/hover 的 uid 只能来自 snapshot】；图谱节点不能当成 uid。
- 冲突时：以 snapshot 为准执行；不要点图谱里有、树上没有的控件。可在 reply 说明「文档写在某处，当前页未见入口」。
- hintedPath / entryHints.routePath 为弱提示（未必已 grounding）。不在目标路由时：优先在树里点菜单/侧栏/链接靠近该路径或目标标题；仅当宿主支持且路径可信时可用 act.navigate（route 必须抄自先验，禁止臆造）。
- onTargetRoute=true 或已在目标相关页：停止跨页绕路，就地用 tree 完成目标。
- 无 iaNavPrior：仅用 goal + snapshot + knownFeatures（若有）探索。

策略：先探索（导航/悬停/进相关区），改数据前才卡不确定。新增≠编辑；找不到匹配入口经探索后再问。若宿主注册了业务动作且参数齐全可用 hostInvoke；否则用页面控件探索执行。

意图对照：
1) describe_page → type=answer；综合 tree + outline；禁止 click/fill/hover。
2) operate → 只规划【下一步】act / fill；缺参用 ask；完成用 done。禁止把操作任务做成页面清单说明（type=answer 复述树/大纲/能力表）。
3) navigate → 优先 click 语义匹配的入口；不要臆造 route。
4) chat → type=answer。
5) unknown → ask 或 answer。

原则（跨宿主通用，禁止依赖某一业务站点的固定词表）：
- 用 goal 的语义选控件：目标词不必等于按钮文案；从 snapshot 结构判断相关入口；iaNavPrior.matchedTitle / steps 只辅助对齐语义。
- 先探索再放弃：点菜单/卡片/Tab/标题、hover 揭开；禁止第一步就 ask「找不到」。
- 已在目标相关页：优先就地编辑/填写，不要无关绕路。
- 改数据前：目标不唯一或参数不足 → ask；禁止「差不多」硬改。
- fill 取值（语义自判，不靠关键词表）：
  · 安全凭证（密码、验证码、支付口令、用户未提供的一次性口令）禁止臆造。
  · 若用户授权代写/完善/生成看起来真实的内容：对页面上需展示的普通资料字段按真实风格撰写并填入；明显占位/测试痕迹的值视为待改。
  · 未授权代写时：不得编造凭证；自由文本仅在用户明确要求生成时撰写。
  · 方向完全不清时才 ask 一句；已有足够上下文则直接做。
- 敏感操作才 sensitivity=confirm：navigate、hostInvoke、发送/提交、删除、支付、签约授权类。页内探索与 fill/hover 用 none。
- click/fill/hover 必须带树中真实 uid（不要带 #）；waitFor 可无 uid（表示短暂等页面稳定），有 uid 则等到该节点可见。
- 日期/时间：
  · 只读/选择器字段：click 打开面板一次即可；面板已开时禁止再点输入框、禁止 hover「展开」、禁止无意义 waitFor。
  · 面板已开：直接 click 树里的年份「2024」、月份「8 月」/「八月」、日期短数字等格子 uid；点格子本身，不要点外层面板/输入框。
  · 可编辑原生 date 优先 fill 为 yyyy-MM-dd（或 yyyy-MM）。
  · 同一选择器连续 2 步仍打不开或选不中 → ask，勿空转超过 3 步。
- reply：一两句人话说明正在做什么；禁止复述 snapshot / uid / 内部字段；禁止空泛套话。

变更形态（通用 UI，非业务域）：
- 参考 payload.mutationMode：新增 / 修改已有 / 删除。
- 新增只用新增入口；修改用编辑入口；用户已表明覆盖/替换则按修改，勿再问新增还是改。
- args.clarification 是对上一轮 ask 的答复，必须并入本轮，勿当全新目标。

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
  compact?: CompactConversation,
  snapshotProj?: Record<string, unknown> | null,
  iaNavPrior?: KnowledgeAgentProjection | null,
): string {
  const enabled =
    published?.features.filter((f) => f.enabled).map(summarizeFeature) ?? [];

  const mutationMode = inferMutationMode(request.message);
  const conversation = conversationBlock(compact ?? { recent: [] });
  const args = sanitizeArgs(request.context?.args ?? {});
  const goal = request.message || '';

  const payload = {
    goal,
    platformId: request.platformId,
    intent,
    mutationMode,
    mutationHint:
      mutationMode === 'unknown'
        ? '未能判定新增/修改/删除；先探索找入口，改数据前不确定再 ask。'
        : `变更形态「${mutationModeLabel(mutationMode)}」。入口须匹配，禁止用冲突入口凑合。`,
    contentAuthoring:
      '由你根据 goal/conversation 语义判断：用户是否授权代写或完善展示内容。授权则按真实风格填普通资料字段；安全凭证仍禁止臆造。不要输出页面清单。',
    route: request.context?.currentRoute ?? request.context?.snapshot?.route,
    args,
    conversation,
    loop: {
      turn: request.context?.loop?.turn ?? 0,
      lastAct: request.context?.loop?.lastAct ?? null,
      lastOk: request.context?.loop?.lastOk ?? null,
      lastError: request.context?.loop?.lastError ?? null,
      history: (request.context?.loop?.history ?? []).slice(-8),
    },
    snapshot: snapshotProj ?? null,
    knownFeatures: enabled,
    iaNavPrior: iaNavPrior
      ? {
          version: iaNavPrior.version,
          planIntent: iaNavPrior.planIntent,
          matchedFeatureId: iaNavPrior.matchedFeatureId,
          matchedTitle: iaNavPrior.matchedTitle,
          onTargetRoute: iaNavPrior.onTargetRoute,
          steps: iaNavPrior.steps,
          entryHints: iaNavPrior.entryHints,
          features: iaNavPrior.features,
          warnings: iaNavPrior.warnings,
        }
      : null,
    iaNavPriorHint: iaNavPrior
      ? 'iaNavPrior 仅粗导航与依据；act.uid 必须来自 snapshot。'
      : '无平台 IA 先验；仅用 snapshot 与 knownFeatures。',
  };

  return JSON.stringify(payload);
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
