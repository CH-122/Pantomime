import type {
  ChatRequest,
  KnowledgeAgentProjection,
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
- pageNav（payload.iaNavPrior，若有）：【页面路径导航】+【该页大致有哪些功能】（pageFeatureTitles / features 标题）。不是控件定位表。同一任务内路径在首轮冻结，中途不会换匹配；找不到控件时不要幻想「再查知识库」，只用 snapshot / enrich / ask。
- snapshot：当页可操作真相。【所有 click/fill/hover 的 uid 只能来自 snapshot】；功能标题不能当成 uid。
- 冲突时：以 snapshot 为准执行；树上没有的入口不要硬点。可在 reply 说明「当前页未见该入口」。
- entryHints / hintedPath：仅用于还没到目标页时的菜单/侧栏/链接导航；禁止把页内功能名当成「再打开一个页面」。已偏离目标路由时，可按已冻结的 entryHints / hintedPath 回收，不要换新的功能名。
- pageFeatureTitles：只说明「这页大概有这些能力」，用于排除明显无关区；真正要点的控件必须在 snapshot 里按名称/结构选。
- onTargetRoute=false 且 onTargetForm≠true（或尚无 pageNav 且明显要先去某模块/页面）：【第一步必须是导航】action=navigate；uid 取入口 link/button（可带 entryHints.routePath 到 route）；description 写「进入××」。到目标页之前不要做筛选/填写等页内操作。
- onTargetRoute=true 或 onTargetForm=true：【已到达】导航完成或创建/编辑表单已打开（含同路由弹层）。禁止再 navigate，禁止再点列表上的「创建/新增/打开」入口或返回列表。优先 fill 可见表单；缺名称/选项/金额等参数时立刻 type=ask（不要再探索入口）。用 snapshot 找名称接近 targetControlHint / matchedTitle 的 button/link；【禁止】用搜索框、筛选、排序冒充业务入口（除非 goal 本身是搜索/筛选）。
- routeHintMatched=true 且 onTargetRoute=false 且 onTargetForm≠true：路径仅弱相似，继续导航，禁止报完成。
- 无 pageNav：仅用 goal + snapshot 探索；若 goal 要先去另一模块，同样先 navigate 入口再页内操作。
- loop.history 里已经 click/hover 成功过的 uid：禁止再点同一 uid；须换其它控件、hover 揭开，或 ask。
- 完成判定：click 提交/保存后若 loop 最近一步 status 为 issued，或页面仍有校验错误，不得 type=done；应继续处理错误或 ask 确认结果。done 仅在有成功证据（提示/列表变化等）时使用。
- 带「第 N 个」的点选：最后一步必须仍对应该序数目标；若已偏到其它入口，禁止 done，应 ask。

策略：先探索（导航/悬停/进相关区），改数据前才卡不确定。新增≠编辑；找不到匹配入口经探索后再问。若宿主注册了业务动作且参数齐全可用 hostInvoke；否则用页面控件探索执行。

意图对照：
1) describe_page → type=answer；综合 tree + outline；禁止 click/fill/hover。
2) operate → 只规划【下一步】act / fill；缺参用 ask；完成用 done。禁止把操作任务做成页面清单说明（type=answer 复述树/大纲/能力表）。
3) navigate → 优先 click 语义匹配的入口；不要臆造 route。
4) chat → type=answer。
5) unknown → ask 或 answer。

原则（跨宿主通用，禁止依赖某一业务站点的固定词表）：
- 用 goal 的语义选控件：目标词不必等于按钮文案；从 snapshot 结构判断相关入口；targetControlHint / matchedTitle 只帮助对齐「找哪个控件」，不替代树。
- 先探索再放弃：点菜单/卡片/Tab/标题、hover 揭开；禁止第一步就 ask「找不到」。
- 已在目标相关页：优先就地编辑/填写，不要无关绕路；不要反复点搜索框。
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
  · 若 tree/textOutline 已显示目标起止时间（如 2018-09 至 2022-06），直接 type=done，禁止继续点同一入口后说「没有进展」。
- reply：一两句人话说明正在做什么；禁止复述 snapshot / uid / 内部字段；禁止空泛套话；禁止对用户说「图谱」「先验」「知识库」「扁平」「快照」「深扫」「a11y」「enrich」「regions」「治理台」「嵌入端」「规则引擎」「模型配置」等内部/运维术语。改说「补充查看页面 / 卡片 / 弹层」等人话；能力不足时只说暂时没法完成并请换个说法，勿让用户去后台配置。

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
    "uid": "可选；navigate 去模块时也应带入口 uid",
    "text": "fill 时必填",
    "route": "navigate 可选，来自 entryHints.routePath",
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
  intent: RouteIntent,
  compact?: CompactConversation,
  snapshotProj?: Record<string, unknown> | null,
  iaNavPrior?: KnowledgeAgentProjection | null,
): string {
  const mutationMode = inferMutationMode(request.message);
  const conversation = conversationBlock(compact ?? { recent: [] });
  const args = sanitizeArgs(request.context?.args ?? {});
  const goal = request.message || '';
  // 「第 N 个 …」页内点选：保留路径导航，去掉控件名提示，避免错误 matchedTitle 抢目标
  const ordinalInPage = /第\s*\d+\s*个/.test(goal);
  const priorForPrompt =
    iaNavPrior && ordinalInPage
      ? {
          ...iaNavPrior,
          targetControlHint: undefined,
          matchedTitle: undefined,
          matchedFeatureId: undefined,
        }
      : iaNavPrior;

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
      lastStatus: request.context?.loop?.lastStatus ?? null,
      lastError: request.context?.loop?.lastError ?? null,
      history: (request.context?.loop?.history ?? []).slice(-8),
    },
    snapshot: snapshotProj ?? null,
    iaNavPrior: priorForPrompt
      ? {
          role: 'pageNavAndFeatureInventory',
          version: priorForPrompt.version,
          planIntent: priorForPrompt.planIntent,
          matchedFeatureId: priorForPrompt.matchedFeatureId,
          matchedTitle: priorForPrompt.matchedTitle,
          targetControlHint: priorForPrompt.targetControlHint,
          pageFeatureTitles: priorForPrompt.pageFeatureTitles,
          onTargetRoute: priorForPrompt.onTargetRoute,
          routeHintMatched: priorForPrompt.routeHintMatched,
          steps: priorForPrompt.steps,
          entryHints: priorForPrompt.entryHints,
          features: priorForPrompt.features,
          warnings: priorForPrompt.warnings,
        }
      : null,
    iaNavPriorHint: priorForPrompt
      ? ordinalInPage
        ? '本目标是页内「第 N 个」点选：pageNav 只助导航到相关页；具体第几项必须按 snapshot/regions 的顺序与结构选 uid，禁止用功能标题冒充。'
        : priorForPrompt.onTargetRoute
          ? '已在目标页：pageFeatureTitles 只告知页内大致有啥；用 snapshot 找 targetControlHint 控件；勿点搜索/筛选冒充；勿重复已点过的 uid。'
          : 'pageNav：先导航到相关页，并知道页上大致有哪些功能；具体 uid 必须来自 snapshot。'
      : '无页面导航提示；仅用 snapshot 探索。',
  };

  return JSON.stringify(payload);
}
