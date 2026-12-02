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

/** 发给模型的短对话轮次（不含 system/activity） */
export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  platformId: string;
  sessionId: string;
  message: string;
  context?: {
    currentRoute?: string;
    locale?: string;
    /** 当前页精简 a11y tree；有则走 v2 单步决策 */
    snapshot?: PageSnapshot;
    /**
     * fingerprint 与会话缓存一致时，可只带 route/title/fingerprint（tree 可空），
     * 服务端复用上一轮完整快照。
     */
    snapshotReuse?: boolean;
    /** 已收集参数（跨轮保留） */
    args?: Record<string, unknown>;
    /** Observe-Act 闭环状态 */
    loop?: AgentLoopState;
    /**
     * 本轮之前的 user/assistant 短记忆（客户端裁剪）。
     * 不含当前 message；服务端再做预算压缩。
     * 操作闭环中（turn>0）可不传，以 loop 为准。
     */
    conversation?: ConversationTurn[];
  };
}

export interface ChatResponse {
  decision: RuntimeDecision;
  reply: string;
}

/**
 * 跨页 / 跨标签 / 跨域衔接用的闭环存档。
 * URL 查询参数名：`pantomime_session`（值为 sessionId）。
 */
export interface LoopCheckpoint {
  v: 1;
  platformId: string;
  sessionId: string;
  goal: string;
  messages: Array<{ id: string; role: string; text: string }>;
  args: Record<string, unknown>;
  loop: AgentLoopState;
  status: 'running' | 'idle';
  expectedRoute?: string;
  updatedAt: number;
}

/** 跨页衔接 URL 查询参数名 */
export const HANDOFF_SESSION_QUERY = 'pantomime_session';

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
  /**
   * 单次任务最大 act 轮数（整轮流程），默认 32。
   * 同一控件/区域的连续探索另有服务端上限（默认 4），二者分开。
   */
  maxActTurns?: number;
  /**
   * 是否在挂载时从 localStorage / 服务端恢复未完成闭环。
   * 默认 true。设为 false 可关闭自动 resume。
   */
  resumeHandoff?: boolean;
  /**
   * 鼠标模拟操作（click/hover/fill 等）时，是否显示全视口彩色渐变描边。
   * 普通问答/规划不显示。默认 true。
   */
  focusFrame?: boolean;
}
