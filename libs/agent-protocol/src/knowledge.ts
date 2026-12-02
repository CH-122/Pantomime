/** 来源适配器种类；一期仅实现 product_doc */
export type KnowledgeSourceKind = 'product_doc' | 'openapi' | 'code';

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
}

export interface KnowledgeGraphFeatureNode {
  id: string;
  kind: 'feature';
  featureId: string;
  title: string;
  summary?: string;
  confidence: number;
  priority: KnowledgePriority;
  reviewStatus: KnowledgeReviewStatus;
  evidence?: KnowledgeEvidence[];
  sourceDocumentIds: string[];
}

/** 弱页面/入口提及；未对齐真实路由前 verified=false */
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
  nodes: KnowledgeGraphFeatureNode[];
  edges: KnowledgeGraphEdge[];
}

/**
 * 已发布平台知识包（正式版）。
 * Runtime 三期只读消费；本期仅治理台读写。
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

/** 未来 Runtime 只读投影（本期定义、不调用） */
export interface KnowledgeAgentProjection {
  platformId: string;
  version: string;
  features: Array<{
    featureId: string;
    title: string;
    summary?: string;
    prerequisites: string[];
    related: string[];
  }>;
  entryHints: Array<{
    featureId: string;
    label: string;
    routePath?: string;
    verified: boolean;
  }>;
  answerSnippets: Array<{
    featureId?: string;
    chunkId: string;
    quote: string;
  }>;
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
