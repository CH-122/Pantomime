import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type {
  KnowledgeChunk,
  KnowledgeFeatureEdgeRel,
  KnowledgeFeatureGraph,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgePageMention,
} from '@pantomime/agent-protocol';
import { OpenAiClient } from '../llm/openai.client';
import { featureIdFromTitle } from './feature-id';
import { clampConfidence, derivePriority } from './priority';

export interface ExtractBundle {
  graph: KnowledgeFeatureGraph;
  pageMentions: KnowledgePageMention[];
}

@Injectable()
export class KnowledgeExtractService {
  private readonly logger = new Logger(KnowledgeExtractService.name);

  constructor(private readonly openai: OpenAiClient) {}

  isConfigured(): boolean {
    return this.openai.isConfigured();
  }

  async extractFromChunks(input: {
    platformId: string;
    documentId: string;
    chunks: KnowledgeChunk[];
  }): Promise<ExtractBundle> {
    if (!this.openai.isConfigured()) {
      throw new Error('未配置 OPENAI_API_KEY，无法抽取功能图');
    }

    const partials: ExtractBundle[] = [];
    for (const chunk of input.chunks) {
      try {
        const part = await this.extractChunk(input.documentId, chunk);
        partials.push(part);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`chunk ${chunk.id} 抽取失败：${msg}`);
      }
    }
    return mergeBundles(partials);
  }

  private async extractChunk(
    documentId: string,
    chunk: KnowledgeChunk,
  ): Promise<ExtractBundle> {
    const system = `你是产品知识抽取器。从需求/产品文档片段中抽取业务功能与关系。
只输出 JSON 对象，字段：
{
  "features": [{ "title": string, "summary": string, "confidence": number, "quote": string }],
  "edges": [{ "fromTitle": string, "toTitle": string, "rel": "contains"|"depends_on"|"prerequisite"|"related", "confidence": number, "quote": string }],
  "pageMentions": [{ "label": string, "hintedPath": string|null, "confidence": number, "quote": string }]
}
规则：
- features 是业务功能/模块，不是 UI 控件细节
- pageMentions 只记文档里的页面/菜单/入口名称，不要编造真实路由
- confidence 为 0~1
- quote 为原文短摘录（可空）`;

    const user = `文档块 heading: ${chunk.headingPath.join(' / ') || '(无)'}
---
${chunk.text.slice(0, 6000)}`;

    const result = await this.openai.chat(
      [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      { temperature: 0.1, json: true },
    );

    const raw = parseJsonObject(result.content);
    return normalizeChunkExtract(raw, documentId, chunk.id);
  }
}

function normalizeChunkExtract(
  raw: Record<string, unknown>,
  documentId: string,
  chunkId: string,
): ExtractBundle {
  const featuresRaw = Array.isArray(raw.features) ? raw.features : [];
  const edgesRaw = Array.isArray(raw.edges) ? raw.edges : [];
  const mentionsRaw = Array.isArray(raw.pageMentions) ? raw.pageMentions : [];

  const titleToNode = new Map<string, KnowledgeGraphFeatureNode>();
  const nodes: KnowledgeGraphFeatureNode[] = [];

  for (const item of featuresRaw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const title = String(row.title || '').trim();
    if (!title) continue;
    const featureId = featureIdFromTitle(title);
    const confidence = clampConfidence(row.confidence);
    const node: KnowledgeGraphFeatureNode = {
      id: `feat:${featureId}`,
      kind: 'feature',
      featureId,
      title,
      summary: String(row.summary || '').trim() || undefined,
      confidence,
      priority: derivePriority({ confidence }),
      reviewStatus: 'pending',
      evidence: quoteEvidence(chunkId, row.quote),
      sourceDocumentIds: [documentId],
    };
    titleToNode.set(title.toLowerCase(), node);
    nodes.push(node);
  }

  const edges: KnowledgeGraphEdge[] = [];
  for (const item of edgesRaw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const fromTitle = String(row.fromTitle || '').trim();
    const toTitle = String(row.toTitle || '').trim();
    const rel = normalizeRel(row.rel);
    if (!fromTitle || !toTitle || !rel) continue;
    let from = titleToNode.get(fromTitle.toLowerCase());
    let to = titleToNode.get(toTitle.toLowerCase());
    if (!from) {
      from = stubFeature(fromTitle, documentId, chunkId);
      titleToNode.set(fromTitle.toLowerCase(), from);
      nodes.push(from);
    }
    if (!to) {
      to = stubFeature(toTitle, documentId, chunkId);
      titleToNode.set(toTitle.toLowerCase(), to);
      nodes.push(to);
    }
    const confidence = clampConfidence(row.confidence);
    edges.push({
      id: `edge:${randomUUID()}`,
      from: from.id,
      to: to.id,
      rel,
      confidence,
      priority: derivePriority({ confidence, edgeRel: rel }),
      reviewStatus: 'pending',
      evidence: quoteEvidence(chunkId, row.quote),
      sourceDocumentIds: [documentId],
    });
  }

  const pageMentions: KnowledgePageMention[] = [];
  for (const item of mentionsRaw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const label = String(row.label || '').trim();
    if (!label) continue;
    const confidence = clampConfidence(row.confidence, 0.5);
    pageMentions.push({
      id: `mention:${randomUUID()}`,
      label,
      hintedPath: row.hintedPath ? String(row.hintedPath) : undefined,
      verified: false,
      confidence,
      priority: derivePriority({ confidence }),
      reviewStatus: 'pending',
      sourceDocumentIds: [documentId],
      evidence: quoteEvidence(chunkId, row.quote),
    });
  }

  return { graph: { nodes, edges }, pageMentions };
}

function stubFeature(
  title: string,
  documentId: string,
  chunkId: string,
): KnowledgeGraphFeatureNode {
  const featureId = featureIdFromTitle(title);
  const confidence = 0.55;
  return {
    id: `feat:${featureId}`,
    kind: 'feature',
    featureId,
    title,
    confidence,
    priority: derivePriority({ confidence }),
    reviewStatus: 'pending',
    evidence: [{ chunkId, quote: title }],
    sourceDocumentIds: [documentId],
  };
}

function quoteEvidence(
  chunkId: string,
  quote: unknown,
): { chunkId: string; quote: string }[] | undefined {
  const q = String(quote || '').trim();
  if (!q) return undefined;
  return [{ chunkId, quote: q.slice(0, 240) }];
}

function normalizeRel(value: unknown): KnowledgeFeatureEdgeRel | null {
  const v = String(value || '').trim();
  if (
    v === 'contains' ||
    v === 'depends_on' ||
    v === 'prerequisite' ||
    v === 'related'
  ) {
    return v;
  }
  return null;
}

function parseJsonObject(content: string): Record<string, unknown> {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return {};
    return JSON.parse(match[0]) as Record<string, unknown>;
  }
}

function mergeBundles(partials: ExtractBundle[]): ExtractBundle {
  const nodeMap = new Map<string, KnowledgeGraphFeatureNode>();
  const edges: KnowledgeGraphEdge[] = [];
  const mentions: KnowledgePageMention[] = [];

  for (const part of partials) {
    for (const node of part.graph.nodes) {
      const existing = nodeMap.get(node.featureId);
      if (!existing) {
        nodeMap.set(node.featureId, { ...node });
        continue;
      }
      const conflict =
        existing.title !== node.title ||
        Boolean(
          existing.summary &&
            node.summary &&
            existing.summary !== node.summary,
        );
      existing.confidence = Math.max(existing.confidence, node.confidence);
      existing.priority = derivePriority({
        confidence: existing.confidence,
        conflict,
      });
      existing.reviewStatus = 'pending';
      existing.sourceDocumentIds = uniq([
        ...existing.sourceDocumentIds,
        ...node.sourceDocumentIds,
      ]);
      existing.evidence = [
        ...(existing.evidence ?? []),
        ...(node.evidence ?? []),
      ].slice(0, 8);
      if (!existing.summary && node.summary) existing.summary = node.summary;
    }
    edges.push(...part.graph.edges);
    mentions.push(...part.pageMentions);
  }

  const nodes = [...nodeMap.values()];
  const nodeIds = new Set(nodes.map((n) => n.id));
  const fixedEdges = edges.map((e) => {
    if (!nodeIds.has(e.from) || !nodeIds.has(e.to)) {
      return {
        ...e,
        priority: 'P0' as const,
        reviewStatus: 'pending' as const,
      };
    }
    return e;
  });

  return {
    graph: { nodes, edges: dedupeEdges(fixedEdges) },
    pageMentions: dedupeMentions(mentions),
  };
}

function dedupeEdges(edges: KnowledgeGraphEdge[]): KnowledgeGraphEdge[] {
  const seen = new Map<string, KnowledgeGraphEdge>();
  for (const e of edges) {
    const key = `${e.from}|${e.rel}|${e.to}`;
    const prev = seen.get(key);
    if (!prev || e.confidence > prev.confidence) seen.set(key, e);
  }
  return [...seen.values()];
}

function dedupeMentions(
  mentions: KnowledgePageMention[],
): KnowledgePageMention[] {
  const seen = new Map<string, KnowledgePageMention>();
  for (const m of mentions) {
    const key = m.label.trim().toLowerCase();
    const prev = seen.get(key);
    if (!prev || m.confidence > prev.confidence) seen.set(key, m);
  }
  return [...seen.values()];
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

/** 将新抽取结果合并进已有草稿（已 accepted 且未变更的保持） */
export function mergeIntoDraft(
  existing: ExtractBundle,
  incoming: ExtractBundle,
): ExtractBundle {
  const nodeMap = new Map(
    existing.graph.nodes.map((n) => [n.featureId, { ...n }]),
  );

  for (const node of incoming.graph.nodes) {
    const prev = nodeMap.get(node.featureId);
    if (!prev) {
      nodeMap.set(node.featureId, { ...node, reviewStatus: 'pending' });
      continue;
    }
    const unchanged =
      prev.title === node.title &&
      (prev.summary || '') === (node.summary || '');
    if (unchanged && prev.reviewStatus === 'accepted') {
      prev.sourceDocumentIds = uniq([
        ...prev.sourceDocumentIds,
        ...node.sourceDocumentIds,
      ]);
      continue;
    }
    nodeMap.set(node.featureId, {
      ...node,
      reviewStatus: 'pending',
      sourceDocumentIds: uniq([
        ...prev.sourceDocumentIds,
        ...node.sourceDocumentIds,
      ]),
    });
  }

  const edgeKey = (e: KnowledgeGraphEdge) => `${e.from}|${e.rel}|${e.to}`;
  const edgeMap = new Map(
    existing.graph.edges.map((e) => [edgeKey(e), { ...e }]),
  );
  for (const edge of incoming.graph.edges) {
    const key = edgeKey(edge);
    const prev = edgeMap.get(key);
    if (prev?.reviewStatus === 'accepted') continue;
    edgeMap.set(key, { ...edge, reviewStatus: 'pending' });
  }

  const mentionMap = new Map(
    existing.pageMentions.map((m) => [m.label.toLowerCase(), { ...m }]),
  );
  for (const m of incoming.pageMentions) {
    const key = m.label.toLowerCase();
    const prev = mentionMap.get(key);
    if (prev?.reviewStatus === 'accepted') continue;
    mentionMap.set(key, { ...m, reviewStatus: 'pending' });
  }

  return {
    graph: {
      nodes: [...nodeMap.values()],
      edges: [...edgeMap.values()],
    },
    pageMentions: [...mentionMap.values()],
  };
}
