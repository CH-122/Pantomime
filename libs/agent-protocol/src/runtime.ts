import type { ManifestStep } from './manifest';

/** 运行时决策：执行 / 追问 / 回答 / 拒绝 */
export type RuntimeDecision =
  | {
      type: 'execute';
      featureId: string;
      args: Record<string, unknown>;
      steps: ManifestStep[];
      confirmRequired: boolean;
      confirmMessage?: string;
    }
  | { type: 'ask'; question: string; missingParams?: string[] }
  | { type: 'answer'; markdown: string; relatedFeatureIds?: string[] }
  | { type: 'refuse'; reason: string };

export interface ChatRequest {
  platformId: string;
  sessionId: string;
  message: string;
  context?: {
    currentRoute?: string;
    locale?: string;
  };
}

export interface ChatResponse {
  decision: RuntimeDecision;
  reply: string;
}

export interface AgentEmbedOptions {
  platformId: string;
  apiBaseUrl: string;
  sessionId?: string;
  hostActions?: Record<
    string,
    (args: Record<string, unknown>) => Promise<unknown> | unknown
  >;
  routerPush?: (route: string) => void | Promise<void>;
  locale?: string;
}
