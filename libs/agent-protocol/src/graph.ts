export interface UIGraphControl {
  agentId: string;
  name?: string;
  role?: 'button' | 'textbox' | 'link' | 'other';
  selectorCandidates?: string[];
  routePath: string;
}

export interface UIGraphRoute {
  path: string;
  title?: string;
  controls: UIGraphControl[];
}

export interface UIGraph {
  platformId: string;
  scanId: string;
  scannedAt: string;
  baseUrl: string;
  routes: UIGraphRoute[];
  fingerprint?: string;
}

/** 知识图谱模型预留；本期不落库、不实现查询 */
export interface PlatformKG {
  platformId: string;
  version: string;
  nodes: Array<
    | { id: string; kind: 'route'; path: string; title?: string }
    | { id: string; kind: 'feature'; featureId: string; title: string }
    | {
        id: string;
        kind: 'control';
        agentId: string;
        name?: string;
        routePath: string;
      }
  >;
  edges: Array<{
    from: string;
    to: string;
    rel: 'has_control' | 'implements' | 'step_uses' | 'navigates_to';
  }>;
}
