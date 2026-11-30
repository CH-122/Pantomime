import type { ManifestStep } from './manifest';
import type { AgentAct, AgentLoopState, PageSnapshot } from './snapshot';

/** 运行时决策：单步 act / 完成 / 剧本执行 / 追问 / 回答 / 拒绝 */
export type RuntimeDecision =
  | {
      /** v2 主路径：执行一步后重新扫描再决策 */
      type: 'act';
      act: AgentAct;
      confirmRequired?: boolean;
      confirmMessage?: string;
      /** 建议客户端合并进后续请求的参数 */
      args?: Record<string, unknown>;
    }
  | {
      type: 'done';
      summary?: string;
      args?: Record<string, unknown>;
    }
  | {
      /** v1 兼容：整段 Manifest 步骤一次跑完 */
      type: 'execute';
      featureId: string;
      args: Record<string, unknown>;
      steps: ManifestStep[];
      confirmRequired: boolean;
      confirmMessage?: string;
    }
  | { type: 'ask'; question: string; missingParams?: string[] }
  | { type: 'answer'; markdown: string; relatedFeatureIds?: string[] }
  | { type: 'refuse'; reason: string }
  | {
      /**
       * 扁平快照不够：客户端深扫 regions 后带着同一 goal 重发。
       * 不计入 act 步数；靠 loop.enrichCount 限流。
       */
      type: 'enrich';
      reason: string;
      /** 深扫关注词（如下载、证书名） */
      focus?: string[];
    };

export interface ChatRequest {
  platformId: string;
  sessionId: string;
  message: string;
  context?: {
    currentRoute?: string;
    locale?: string;
    /** 当前页精简 a11y tree；有则走 v2 单步决策 */
    snapshot?: PageSnapshot;
    /** 已收集参数（跨轮保留） */
    args?: Record<string, unknown>;
    /** Observe-Act 闭环状态 */
    loop?: AgentLoopState;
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
  /** 单次任务最大 act 轮数，默认 8 */
  maxActTurns?: number;
}
