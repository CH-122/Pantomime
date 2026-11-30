/** 步骤敏感度：无需确认 / 需确认 / 禁止 */
export type Sensitivity = 'none' | 'confirm' | 'forbid';

/** 剧本步骤动作类型 */
export type StepAction =
  | 'navigate'
  | 'click'
  | 'fill'
  | 'waitFor'
  | 'hostInvoke'
  | 'hover';

export interface ManifestStep {
  stepId: string;
  action: StepAction;
  anchor?: string;
  route?: string;
  paramBinding?: string;
  sensitivity: Sensitivity;
  hostAction?: string;
  description?: string;
}

export interface ManifestFeature {
  featureId: string;
  title: string;
  description: string;
  parameters: Record<string, unknown>;
  enabled: boolean;
  steps: ManifestStep[];
  lockedFields?: string[];
  humanNotes?: string;
  source: 'auto' | 'human' | 'mixed';
  smokeStatus?: 'passed' | 'failed' | 'skipped' | 'unknown';
}

export interface PublishedManifest {
  platformId: string;
  version: string;
  publishedAt: string;
  publishedBy: string;
  basedOnScanId?: string;
  basedOnPatchId?: string;
  features: ManifestFeature[];
}

export interface FullDraft {
  platformId: string;
  draftId: string;
  scanId: string;
  createdAt: string;
  features: ManifestFeature[];
  artifacts?: {
    routeMapRef?: string;
    pageGraphRef?: string;
    inventoryRef?: string;
    playbookRef?: string;
  };
}

export interface PatchOp {
  op: 'add' | 'remove' | 'replace' | 'disable';
  path: string;
  before?: unknown;
  after?: unknown;
  confidence?: number;
  lockedConflict?: boolean;
  status: 'pending' | 'accepted' | 'rejected';
}

export interface PatchDraft {
  platformId: string;
  patchId: string;
  baseVersion: string;
  scanId: string;
  ops: PatchOp[];
}
