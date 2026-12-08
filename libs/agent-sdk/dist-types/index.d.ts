import type { AgentEmbedOptions } from '@pantomime/agent-protocol';
import type { AgentAct, PageSnapshot } from '@pantomime/agent-protocol';

export interface WidgetPosition {
  left: number;
  top: number;
}

export interface MountAgentWidgetOptions extends AgentEmbedOptions {
  defaultOpen?: boolean;
  draggable?: boolean;
  persistPosition?: boolean;
  position?: WidgetPosition;
}

export interface MountedAgentWidget {
  unmount: () => void;
}

export function mountAgentWidget(
  el: HTMLElement,
  options: MountAgentWidgetOptions,
): MountedAgentWidget;

export function scanA11yTree(options?: {
  root?: ParentNode;
  maxNodes?: number;
  excludeSelectors?: string[];
  route?: string;
  getRoute?: () => string;
}): PageSnapshot;

export function extractSpaHashRoute(hash: string): string | null;
export function isSpaHashRoutingLocation(
  loc?: Pick<Location, 'hash'>,
): boolean;
export function normalizeRoute(route: string): string;
export function resolveCurrentRoute(getRoute?: () => string): string;

export function scanPageRegions(options?: {
  root?: ParentNode;
  focus?: string[];
  excludeSelectors?: string[];
}): import('@pantomime/agent-protocol').PageRegion[];

export function mergeRegionsIntoSnapshot(
  snapshot: PageSnapshot,
  regions: import('@pantomime/agent-protocol').PageRegion[],
): PageSnapshot;

export function postChat(
  apiBaseUrl: string,
  body: import('@pantomime/agent-protocol').ChatRequest,
  handlers?: unknown,
): Promise<import('@pantomime/agent-protocol').ChatResponse>;

export function streamChat(
  apiBaseUrl: string,
  body: import('@pantomime/agent-protocol').ChatRequest,
  handlers?: unknown,
): Promise<import('@pantomime/agent-protocol').ChatResponse>;

export function postChatSync(
  apiBaseUrl: string,
  body: import('@pantomime/agent-protocol').ChatRequest,
): Promise<import('@pantomime/agent-protocol').ChatResponse>;

export type { AgentEmbedOptions, AgentAct, PageSnapshot };
