export { CursorOverlay } from './cursor/CursorOverlay';
export { AgentFocusFrame } from './cursor/AgentFocusFrame';
export { UiExecutor } from './executor/uiExecutor';
export type { UiExecutorOptions } from './executor/uiExecutor';
export { scanA11yTree } from './a11y/scanA11yTree';
export type { ScanA11yOptions } from './a11y/scanA11yTree';
export {
  scanPageRegions,
  mergeRegionsIntoSnapshot,
} from './a11y/scanPageRegions';
export type { ScanPageRegionsOptions } from './a11y/scanPageRegions';
export { AgentWidget } from './widget/AgentWidget';
export type {
  AgentWidgetProps,
  WidgetPosition,
} from './widget/AgentWidget';
export { mountAgentWidget } from './widget/mountAgentWidget';
export type {
  MountedAgentWidget,
  MountAgentWidgetOptions,
} from './widget/mountAgentWidget';
export {
  extractSpaHashRoute,
  isSpaHashRoutingLocation,
  normalizeRoute,
  resolveCurrentRoute,
} from './route/routeUtils';
export {
  appendHandoffParam,
  resolveSessionId,
  loadLocalCheckpoint,
  saveLocalCheckpoint,
  clearLocalCheckpoint,
  loadResumeCheckpoint,
  saveCheckpointDual,
} from './widget/sessionCheckpoint';
export {
  postChat,
  streamChat,
  postChatSync,
  postGoalContinuation,
} from './chat/client';
export type {
  StreamChatHandlers,
  StreamChatResult,
  StreamStatusPayload,
} from './chat/client';
