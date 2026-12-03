export type {
  UIGraphControl,
  UIGraphRoute,
  UIGraph,
  PlatformKG,
} from './graph';

export type {
  ConnectedPlatform,
  CreatePlatformInput,
  UpdatePlatformInput,
} from './platform';

export type {
  KnowledgeSourceKind,
  KnowledgeDocumentRole,
  KnowledgeReviewStatus,
  KnowledgePriority,
  KnowledgeFeatureEdgeRel,
  KnowledgeEvidence,
  KnowledgeChunk,
  KnowledgeDocumentMeta,
  DocumentExtractChangeKind,
  DocumentExtractChangeTarget,
  DocumentExtractChangeSnapshot,
  DocumentExtractChangeItem,
  DocumentExtractImpactSummary,
  DocumentExtractImpact,
  KnowledgeNodeKind,
  KnowledgeRouteHint,
  KnowledgeAutoReviewMeta,
  KnowledgeGraphNode,
  KnowledgeGraphFeatureNode,
  KnowledgePageMention,
  KnowledgeGraphEdge,
  KnowledgeFeatureGraph,
  PlatformKnowledgePackage,
  KnowledgeGraphDraft,
  KnowledgeAgentProjection,
  KnowledgePlanRequest,
  KnowledgePlanIntent,
  KnowledgePlanStepKind,
  KnowledgePlanStep,
  KnowledgePlanArg,
  KnowledgePlanResult,
  KnowledgeJobType,
  KnowledgeJobStatus,
  KnowledgeJob,
} from './knowledge';

export type {
  Sensitivity,
  A11yRole,
  A11yCategory,
  A11yNode,
  ActionReveal,
  PageRegionAction,
  PageRegion,
  PageSnapshot,
  AgentActAction,
  AgentAct,
  ActResultStatus,
  ActHistoryEntry,
  AgentLoopState,
} from './snapshot';

export {
  SNAPSHOT_TREE_FORMAT,
  encodeA11yTree,
  decodeA11yTree,
  encodeRegions,
  decodeRegions,
  toWireSnapshot,
  normalizeWireSnapshot,
} from './snapshot-wire';
export type { ToWireSnapshotOptions } from './snapshot-wire';

export type {
  RuntimeDecision,
  ConversationTurn,
  ChatRequest,
  ChatResponse,
  GoalContinuationMode,
  GoalContinuationRequest,
  GoalContinuationResponse,
  LoopCheckpoint,
  AgentEmbedOptions,
} from './runtime';

export { HANDOFF_SESSION_QUERY } from './runtime';
