import type {
  KnowledgeFeatureEdgeRel,
  KnowledgePriority,
} from '@pantomime/agent-protocol';

const DEFAULT_LOW = 0.75;

export function confidenceThreshold(): number {
  const n = Number(process.env.KNOWLEDGE_CONFIDENCE_THRESHOLD ?? DEFAULT_LOW);
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : DEFAULT_LOW;
}

/** 派生优先级：冲突 → P0；低置信 → P1；关键边 → 至少 P2；否则 P3 */
export function derivePriority(input: {
  confidence: number;
  conflict?: boolean;
  edgeRel?: KnowledgeFeatureEdgeRel;
}): KnowledgePriority {
  if (input.conflict) return 'P0';
  if (input.confidence < confidenceThreshold()) return 'P1';
  if (
    input.edgeRel === 'depends_on' ||
    input.edgeRel === 'prerequisite' ||
    input.edgeRel === 'contains'
  ) {
    return 'P2';
  }
  return 'P3';
}

export function clampConfidence(value: unknown, fallback = 0.6): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}
