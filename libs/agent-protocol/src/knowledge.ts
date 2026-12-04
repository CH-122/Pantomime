/** 来源适配器种类；一期仅实现 product_doc */
export type KnowledgeSourceKind = 'product_doc' | 'openapi' | 'code';

/** 文档在 IA 抽取中的角色 */
export type KnowledgeDocumentRole = 'requirement' | 'tech';

export type KnowledgeReviewStatus = 'pending' | 'accepted' | 'rejected';

/** 审阅优先级：P0 冲突 → P3 高置信可批量通过 */
export type KnowledgePriority = 'P0' | 'P1' | 'P2' | 'P3';

export type KnowledgeFeatureEdgeRel =
  | 'contains'
  | 'depends_on'
  | 'prerequisite'
  | 'related';

export interface KnowledgeEvidence {
  chunkId: string;
  quote: string;
}

export interface KnowledgeChunk {
  id: string;
  documentId: string;
  headingPath: string[];
  text: string;
  order: number;
}

export interface KnowledgeDocumentMeta {
  id: string;
  platformId: string;
  filename: string;
  mime: string;
  sizeBytes: number;
  sourceKind: KnowledgeSourceKind;
  parseStatus:
    | 'pending'
    | 'parsing'
    | 'extracting'
    | 'draft_ready'
    | 'failed';
  error?: string;
  uploadedAt: string;
  updatedAt: string;
  /** 缺省视为 requirement，兼容旧数据 */
  documentRole?: KnowledgeDocumentRole;
  /** 可选抽取附加说明；空/缺省表示无 */
  extractHint?: string;
  /**
   * 当前类型/提示词相对上次成功抽取已变，且仍为 draft_ready。
   * 由服务端根据抽取快照计算；客户端只读。
   */
  needsReextract?: boolean;
  /** 最近一次成功抽取的贡献摘要；无 impact 时缺省 */
  extractImpactSummary?: DocumentExtractImpactSummary;
}

/** 单次文档抽取相对合并前草稿的变更类型 */
export type DocumentExtractChangeKind =
  | 'created'
  | 'reinforced'
  | 'updated'
  | 'conflict';

export type DocumentExtractChangeTarget = 'node' | 'edge' | 'mention';

/** 变更前后便于展示的要点（非完整节点快照） */
export interface DocumentExtractChangeSnapshot {
  title?: string;
  summary?: string;
  kind?: KnowledgeNodeKind;
  priority?: KnowledgePriority;
  reviewStatus?: KnowledgeReviewStatus;
  rel?: KnowledgeFeatureEdgeRel;
  from?: string;
  to?: string;
}

export interface DocumentExtractChangeItem {
  target: DocumentExtractChangeTarget;
  change: DocumentExtractChangeKind;
  id: string;
  /** 列表主文案：节点 title / 边简述 / 提及 label */
  title: string;
  kind?: KnowledgeNodeKind;
  rel?: KnowledgeFeatureEdgeRel;
  before?: DocumentExtractChangeSnapshot;
  after?: DocumentExtractChangeSnapshot;
}

export interface DocumentExtractImpactSummary {
  created: number;
  reinforced: number;
  updated: number;
  conflict: number;
}

/** 某文档最近一次成功抽取合并进草稿的贡献 */
export interface DocumentExtractImpact {
  documentId: string;
  extractedAt: string;
  summary: DocumentExtractImpactSummary;
  changes: DocumentExtractChangeItem[];
}

export type KnowledgeNodeKind = 'module' | 'page' | 'feature';

export interface KnowledgeRouteHint {
  hintedPath: string;
  verified: false;
  sourceDocumentIds?: string[];
  quote?: string;
}

export interface KnowledgeAutoReviewMeta {
  autoAccepted: boolean;
  /** 机检规则 id，如 quote_ok|role_ok|confidence_ok|kind_ok */
  ruleIds: string[];
  reviewedAt: string;
}

export interface KnowledgeGraphNode {
  id: string;
  kind: KnowledgeNodeKind;
  /** 稳定业务键；module/page/feature 均用同一套 slug 生成 */
  featureId: string;
  title: string;
  summary?: string;
  confidence: number;
  priority: KnowledgePriority;
  reviewStatus: KnowledgeReviewStatus;
  evidence?: KnowledgeEvidence[];
  sourceDocumentIds: string[];
  /** 仅 page 使用；一期全部 verified:false */
  routes?: KnowledgeRouteHint[];
  autoReview?: KnowledgeAutoReviewMeta;
}

/** @deprecated 使用 KnowledgeGraphNode；保留别名减少 churn */
export type KnowledgeGraphFeatureNode = KnowledgeGraphNode;

/**
 * 弱页面/入口提及；未对齐真实路由前 verified=false
 *
 * @deprecated 目标态路由挂在 page.routes；新抽取不应再写入；过渡期 Draft/Package 可为空数组
 */
export interface KnowledgePageMention {
  id: string;
  label: string;
  hintedPath?: string;
  verified: false;
  confidence: number;
  priority: KnowledgePriority;
  reviewStatus: KnowledgeReviewStatus;
  sourceDocumentIds: string[];
  evidence?: KnowledgeEvidence[];
}

export interface KnowledgeGraphEdge {
  id: string;
  from: string;
  to: string;
  rel: KnowledgeFeatureEdgeRel;
  confidence: number;
  priority: KnowledgePriority;
  reviewStatus: KnowledgeReviewStatus;
  evidence?: KnowledgeEvidence[];
  sourceDocumentIds: string[];
}

export interface KnowledgeFeatureGraph {
  nodes: KnowledgeGraphNode[];
  edges: KnowledgeGraphEdge[];
}

/**
 * 已发布平台知识包（正式版）。
 * Runtime 可读消费（IA 粗导航先验）；治理台负责生产与发布。
 */
export interface PlatformKnowledgePackage {
  platformId: string;
  version: string;
  versionNumber: number;
  publishedAt: string;
  publishedBy: string;
  sourceDocumentIds: string[];
  graph: KnowledgeFeatureGraph;
  chunks: KnowledgeChunk[];
  pageMentions: KnowledgePageMention[];
}

/** 可编辑草稿（审阅发生在此） */
export interface KnowledgeGraphDraft {
  platformId: string;
  updatedAt: string;
  sourceDocumentIds: string[];
  graph: KnowledgeFeatureGraph;
  pageMentions: KnowledgePageMention[];
  /** 草稿可引用的 chunk（通常为平台下全部已解析块） */
  chunkIds: string[];
}

/** 试规划请求：基于 Draft 干跑，不操作宿主 */
export interface KnowledgePlanRequest {
  message: string;
}

export type KnowledgePlanIntent = 'list' | 'operate';

export type KnowledgePlanStepKind =
  | 'entry'
  | 'prerequisite'
  | 'action'
  | 'related'
  /** list 意图：匹配节点出边 contains 的子模块 */
  | 'module';

export interface KnowledgePlanStep {
  order: number;
  kind: KnowledgePlanStepKind;
  featureId: string;
  title: string;
  summary?: string;
  /** 本步对应节点的审阅状态（来自草稿） */
  reviewStatus: KnowledgeReviewStatus;
  note?: string;
}

export interface KnowledgePlanArg {
  key: string;
  label: string;
  value: string;
}

/** 试规划结果 */
export interface KnowledgePlanResult {
  platformId: string;
  message: string;
  /** 问句分流：清单 vs 操作路径；未能匹配时仍给出推断意图 */
  intent: KnowledgePlanIntent;
  matched: {
    featureId: string;
    title: string;
    summary?: string;
    reviewStatus: KnowledgeReviewStatus;
    confidence: number;
  } | null;
  args: KnowledgePlanArg[];
  steps: KnowledgePlanStep[];
  relatedEdges: Array<{
    fromTitle: string;
    toTitle: string;
    rel: KnowledgeFeatureEdgeRel;
    reviewStatus: KnowledgeReviewStatus;
  }>;
  pageMentions: Array<{
    label: string;
    hintedPath?: string;
    reviewStatus: KnowledgeReviewStatus;
  }>;
  warnings: string[];
  /** 明确声明：本结果仅为规划，未执行页面操作 */
  dryRun: true;
}

/**
 * Runtime 只读投影：页面路径导航 + 该页大致有哪些功能。
 * 具体 click/fill/hover 仍以 PageSnapshot 为准；本结构不得替代 act.uid。
 */
export interface KnowledgeAgentProjection {
  platformId: string;
  version: string;
  /** 与试规划一致：清单 vs 操作路径 */
  planIntent?: KnowledgePlanIntent;
  matchedFeatureId?: string;
  matchedTitle?: string;
  /**
   * 当前 route 与 hintedPath **精确**对齐时为 true。
   * 仅此可作为「已在目标页」信号；禁止用松前缀匹配停探。
   */
  onTargetRoute?: boolean;
  /**
   * 快照已呈现与目标一致的创建/编辑表单（含同路由弹层）。
   * 为 true 时与 onTargetRoute 同等视为「已到达」，应停止入口导航。
   */
  onTargetForm?: boolean;
  /** 弱前缀命中：只供导航候选排序，不得当作已抵达 */
  routeHintMatched?: boolean;
  /**
   * 目标能力在 snapshot 里应对齐的控件语义（通常 = matchedTitle）。
   * 仅提示名称，不是 uid。
   */
  targetControlHint?: string;
  /**
   * 当前相关页上「大致有哪些功能」的标题清单（粗粒度，来自图谱 contains）。
   * 用于知道页内能力分布；真正点哪个控件仍看 a11y 树。
   */
  pageFeatureTitles?: string[];
  features: Array<{
    featureId: string;
    title: string;
    summary?: string;
    prerequisites: string[];
    related: string[];
  }>;
  /**
   * 仅页面/模块级导航提示（带 routePath 优先）。
   * 不要把页内 Feature（如「加入课程」按钮）塞进来当「入口页」。
   */
  entryHints: Array<{
    featureId: string;
    label: string;
    routePath?: string;
    verified: boolean;
  }>;
  /** 压缩后的规划步骤（entry → … → action） */
  steps?: Array<{
    order: number;
    kind: KnowledgePlanStepKind;
    featureId: string;
    title: string;
    note?: string;
  }>;
  answerSnippets: Array<{
    featureId?: string;
    chunkId: string;
    quote: string;
  }>;
  warnings?: string[];
}

export type KnowledgeJobType = 'parse' | 'extract';

export type KnowledgeJobStatus =
  | 'queued'
  | 'running'
  | 'succeeded'
  | 'failed';

export interface KnowledgeJob {
  id: string;
  platformId: string;
  documentId?: string;
  type: KnowledgeJobType;
  status: KnowledgeJobStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
}
