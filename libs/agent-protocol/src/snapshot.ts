/** 动作敏感度：无需确认 / 需确认 / 禁止 */
export type Sensitivity = 'none' | 'confirm' | 'forbid';

/** 精简 a11y 角色（含内容/结构，不只操作控件） */
export type A11yRole =
  | 'button'
  | 'link'
  | 'textbox'
  | 'checkbox'
  | 'combobox'
  | 'heading'
  | 'dialog'
  | 'tab'
  | 'menuitem'
  | 'switch'
  | 'radio'
  | 'text'
  | 'listitem'
  | 'cell'
  | 'img'
  | 'navigation'
  | 'main'
  | 'region'
  | 'label'
  | 'status'
  | 'alert'
  | 'generic';

/** 节点类别：操作 / 正文内容 / 页面结构 */
export type A11yCategory = 'action' | 'content' | 'structure';

/** 单个可感知节点；uid 由 SDK 动态注入 data-agent-uid */
export interface A11yNode {
  uid: string;
  role: A11yRole;
  /** accessible name 或可见文案 */
  name: string;
  value?: string;
  states?: Array<
    | 'disabled'
    | 'checked'
    | 'expanded'
    | 'selected'
    | 'required'
    | 'readonly'
  >;
  /** DOM 深度，帮助理解层级 */
  depth?: number;
  /** 若宿主预标了 data-agent-id，一并带上（可选加速） */
  stableId?: string;
  /** 便于模型区分：可点可控 vs 正文说明 vs 区域 */
  category?: A11yCategory;
  /** 标题层级 h1-h6 */
  level?: number;
  /**
   * 是否可点击（含 SPA 菜单/标签：看起来是正文，实际可点）。
   * 为 true 时可对该 uid 执行 click。
   */
  clickable?: boolean;
  /**
   * 仅在父级卡片 hover 后才显现（如下载/更多按钮）。
   * 决策时应先 hover 邻近卡片/证书，再 click。
   */
  hiddenUntilHover?: boolean;
  /** 所属区域/卡片 uid（深扫 regions 时写入） */
  parentUid?: string;
}

/** 条件动作如何显现 */
export type ActionReveal = 'hover' | 'menu' | 'none';

/** 区域上的条件/常驻操作（深扫才有） */
export interface PageRegionAction {
  uid: string;
  name: string;
  reveal?: ActionReveal;
  parentUid: string;
}

/**
 * 卡片/行/区块：扁平快照不够时由 SDK 深扫补充。
 * 规划：先 hover 区域（或 parent），再 click actions。
 */
export interface PageRegion {
  uid: string;
  name: string;
  kind?: 'card' | 'row' | 'section';
  actions: PageRegionAction[];
}

/** 当前页精简 a11y 快照（传给服务端决策） */
export interface PageSnapshot {
  route: string;
  title?: string;
  focusUid?: string;
  /** 结构指纹：同页可少打模型 / 走 snapshotReuse */
  fingerprint: string;
  /**
   * 结构化节点：SDK 扫描内存与 Server normalize 后使用。
   * 线协议全量请求应传 `[]`，改走 `treeText`。
   */
  tree: A11yNode[];
  /**
   * 线协议紧凑缩进文本（与进模型 treeFmt 同族）。
   * 有则 Server 解码为 `tree`；reuse 时省略。
   */
  treeText?: string;
  truncated?: boolean;
  /** 页面可见正文要点（去重截断），补充 tree 中的内容节点 */
  textOutline?: string[];
  /**
   * 按需深扫的区域结构（卡片 → 条件操作）。
   * 仅 enrich 后出现；线上优选用 `regionsText`。
   */
  regions?: PageRegion[];
  /** 线协议 regions 紧凑文本；reuse 时省略 */
  regionsText?: string;
}

/** 单步动作（Observe → Act → Observe） */
export type AgentActAction =
  | 'click'
  | 'fill'
  | 'navigate'
  | 'hostInvoke'
  | 'waitFor'
  | 'hover';

export interface AgentAct {
  action: AgentActAction;
  uid?: string;
  text?: string;
  route?: string;
  hostAction?: string;
  args?: Record<string, unknown>;
  description?: string;
  sensitivity?: Sensitivity;
}

/**
 * 单步执行结果核验态。
 * - issued：已发出（含跨页乐观写入），业务结果未核验
 * - observed：同页执行未抛错
 * - verified：有可核验页面/业务证据
 * - failed：执行失败
 */
export type ActResultStatus = 'issued' | 'observed' | 'verified' | 'failed';

export interface ActHistoryEntry {
  act: AgentAct;
  /**
   * 兼容字段：failed → false，其余 true（handoff / alreadyDid 仍可读）。
   * 新逻辑优先看 status。
   */
  ok: boolean;
  status?: ActResultStatus;
}

/** 客户端多轮闭环状态 */
export interface AgentLoopState {
  turn: number;
  lastAct?: AgentAct;
  lastOk?: boolean;
  lastError?: string;
  /** 最近一步核验态（与 history 末条对齐） */
  lastStatus?: ActResultStatus;
  history?: ActHistoryEntry[];
  /** 已执行的 snapshot enrich 次数（上限 2，防死循环） */
  enrichCount?: number;
}
