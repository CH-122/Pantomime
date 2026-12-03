import { Injectable, Logger } from '@nestjs/common';
import type {
  KnowledgeChunk,
  KnowledgeDocumentRole,
  KnowledgeGraphEdge,
  KnowledgeGraphNode,
  KnowledgeNodeKind,
  KnowledgePageMention,
  KnowledgeRouteHint,
} from '@pantomime/agent-protocol';
import { OpenAiClient } from '../llm/openai.client';
import { filterIllegalEdges } from './ia-graph';
import { consolidateNearDuplicates } from './near-duplicate';
import {
  type ExtractBundle,
  normalizeChunkExtract,
} from './normalize-chunk-extract';
import { derivePriority } from './priority';

export type { ExtractBundle } from './normalize-chunk-extract';

export interface ExtractFromChunksResult {
  bundle: ExtractBundle;
  totalChunks: number;
  succeeded: number;
  failed: number;
  /** 截断后的失败摘要，写入文档 error */
  failureSummary?: string;
}

/** 抽取时锚定的平台台账 */
export interface ExtractPlatformContext {
  id: string;
  name: string;
  description?: string;
  baseUrl?: string;
}

/** 已有草稿功能目录（软约束，优先复用名称） */
export interface ExtractCatalogEntry {
  featureId: string;
  title: string;
  kind?: KnowledgeNodeKind;
}

const CATALOG_LIMIT = 80;

/** 单 chunk 失败后额外重试次数（总尝试 = 1 + 该值），默认 2 */
function chunkExtraRetries(): number {
  const n = Number(process.env.KNOWLEDGE_CHUNK_RETRIES ?? 2);
  return Number.isFinite(n) && n >= 0 && n <= 5 ? Math.floor(n) : 2;
}

function isRetryableExtractError(message: string): boolean {
  return /超时|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|502|503|504|429|rate limit|upstream|temporar|不可用|network/i.test(
    message,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    platform: ExtractPlatformContext;
    catalog: ExtractCatalogEntry[];
    /** 缺省 requirement；上传侧尚未落库时由调用方传入 */
    documentRole?: KnowledgeDocumentRole;
    extractHint?: string;
  }): Promise<ExtractFromChunksResult> {
    if (!this.openai.isConfigured()) {
      throw new Error('未配置 OPENAI_API_KEY，无法抽取功能图');
    }

    const catalog = input.catalog.slice(0, CATALOG_LIMIT);
    const partials: ExtractBundle[] = [];
    const failures: string[] = [];
    const extraRetries = chunkExtraRetries();

    for (const chunk of input.chunks) {
      const maxAttempts = 1 + extraRetries;
      let lastMsg = '';
      let ok = false;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const part = await this.extractChunk(
            input.documentId,
            chunk,
            input.platform,
            catalog,
            input.documentRole ?? 'requirement',
            input.extractHint,
          );
          partials.push(part);
          ok = true;
          break;
        } catch (err) {
          lastMsg = err instanceof Error ? err.message : String(err);
          const retryable = isRetryableExtractError(lastMsg);
          if (retryable && attempt < maxAttempts) {
            const delayMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
            this.logger.warn(
              `chunk ${chunk.id} 抽取失败（${attempt}/${maxAttempts}），${delayMs}ms 后重试：${lastMsg}`,
            );
            await sleep(delayMs);
            continue;
          }
          this.logger.warn(
            `chunk ${chunk.id} 抽取失败（已尝试 ${attempt} 次）：${lastMsg}`,
          );
          break;
        }
      }
      if (!ok) {
        failures.push(shortError(lastMsg || '未知错误'));
      }
    }

    const succeeded = partials.length;
    const failed = failures.length;
    const totalChunks = input.chunks.length;
    let failureSummary: string | undefined;
    if (failed > 0) {
      const uniq = [...new Set(failures)].slice(0, 2).join('；');
      failureSummary =
        failed === totalChunks
          ? `全部 ${totalChunks} 个分块抽取失败：${uniq}`
          : `${failed}/${totalChunks} 个分块抽取失败：${uniq}`;
    }

    return {
      bundle: mergeBundles(partials),
      totalChunks,
      succeeded,
      failed,
      failureSummary,
    };
  }

  private async extractChunk(
    documentId: string,
    chunk: KnowledgeChunk,
    platform: ExtractPlatformContext,
    catalog: ExtractCatalogEntry[],
    documentRole: KnowledgeDocumentRole,
    extractHint?: string,
  ): Promise<ExtractBundle> {
    const system = buildExtractSystemPrompt();
    const user = buildExtractUserPrompt(
      platform,
      catalog,
      chunk,
      documentRole,
      extractHint,
    );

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

function buildExtractSystemPrompt(): string {
  return `你是「指定宿主平台」的 IA 知识抽取器（Platform → Module → Page → Feature）。文档可能只是该平台的一部分，你要往该平台的图谱里补砖，而不是抽成通用产品百科。

只输出 JSON 对象，字段：
{
  "nodes": [{ "kind": "module"|"page"|"feature", "title": string, "summary": string, "confidence": number, "quote": string, "hintedPath": string|null }],
  "edges": [{ "fromTitle": string, "toTitle": string, "rel": "contains"|"depends_on"|"prerequisite"|"related", "confidence": number, "quote": string }]
}

节点层级（硬约束）：
- module：一级业务域/产品模块（菜单根、业务大类）
- page：用户可进入的页面/子入口（菜单项、列表页、详情壳）
- feature：页面内用户可感知的业务能力点（宜挂在某一 page 下）
- Module 与 Page 允许同名并存（如模块「门户首页」与页面「门户首页」）；多形态首页 Page 可用「门户首页·产品站」等区分

边（硬约束）：
- contains 仅允许 module→page、page→feature；禁止 module 直接 contains feature（文档若扁平写成模块→能力，须拆成 module→page→feature）
- module 与 module 之间可用 depends_on / prerequisite / related；文档提到的相关业务域即使本篇未展开，也应建 module 节点并连 related
- 默认不要输出 feature↔feature 的边（除非文档明确跨页能力依赖且两端已在 nodes 中）

不要单独建节点的内容（可写入所属 page/feature 的 summary）：
- 校验/分支规则、表单校验文案、纯 UI 控件、壳层/布局骨架/导航容器、中间件/运维/监控、通用技术栈词条

hintedPath：
- 仅 kind=page 的节点可填；且仅当原文出现路径/URL 片段时填写，不要编造路由。

文档角色（用户消息会给出 requirement|tech）：
- requirement：驱动 module/page 的补充与修正
- tech：优先为已有 page 补 hintedPath、在已有 page 下补 feature；少造新 module（但文档明确列出的模块关系/导流目标仍应建 module + related）

命名：
- 优先菜单名、页面标题、业务入口称呼；同义/近义/实现隐喻须复用「已有目录」中的 title 原文
- 不要为凑边编造目录外名称

confidence 为 0~1；quote 为原文短摘录（可空）。

（过渡期：若你仍输出旧字段 "features" 数组，服务端会视为 kind=feature 的 nodes。不要输出 pageMentions。）`;
}

function buildExtractUserPrompt(
  platform: ExtractPlatformContext,
  catalog: ExtractCatalogEntry[],
  chunk: KnowledgeChunk,
  documentRole: KnowledgeDocumentRole,
  extractHint?: string,
): string {
  const desc = (platform.description || '').trim().slice(0, 500);
  const base = (platform.baseUrl || '').trim();
  const catalogBlock =
    catalog.length === 0
      ? '（尚无已有图谱节点，本篇为该平台早期文档之一，请谨慎只抽本平台 IA）'
      : catalog
          .map((c, i) => {
            const kind = c.kind ?? 'feature';
            return `${i + 1}. [${kind}] ${c.title} [featureId=${c.featureId}]`;
          })
          .join('\n');

  const hintBlock =
    extractHint?.trim()
      ? `运营附加说明（优先遵从，勿违背系统规则）：\n${extractHint.trim().slice(0, 4000)}\n`
      : '';

  return `平台：${platform.name}（id=${platform.id}）
${desc ? `平台说明：${desc}\n` : ''}${base ? `站点：${base}\n` : ''}
文档角色：${documentRole}
${hintBlock}已有图谱目录（优先复用 title，含层级 kind）：
${catalogBlock}

文档块 heading: ${chunk.headingPath.join(' / ') || '(无)'}
---
${chunk.text.slice(0, 6000)}`;
}

function nodeMergeKey(n: Pick<KnowledgeGraphNode, 'kind' | 'featureId'>): string {
  return `${n.kind}:${n.featureId}`;
}

function mergeRoutes(
  a?: KnowledgeRouteHint[],
  b?: KnowledgeRouteHint[],
): KnowledgeRouteHint[] | undefined {
  const all = [...(a ?? []), ...(b ?? [])];
  if (all.length === 0) return undefined;
  const byPath = new Map<string, KnowledgeRouteHint>();
  for (const r of all) {
    const key = r.hintedPath.trim();
    if (!key) continue;
    const prev = byPath.get(key);
    if (!prev) {
      byPath.set(key, { ...r });
      continue;
    }
    byPath.set(key, {
      ...prev,
      sourceDocumentIds: uniq([
        ...(prev.sourceDocumentIds ?? []),
        ...(r.sourceDocumentIds ?? []),
      ]),
      quote: prev.quote || r.quote,
    });
  }
  const merged = [...byPath.values()];
  return merged.length > 0 ? merged : undefined;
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
  const nodeMap = new Map<string, KnowledgeGraphNode>();
  const edges: KnowledgeGraphEdge[] = [];
  const mentions: KnowledgePageMention[] = [];

  for (const part of partials) {
    for (const node of part.graph.nodes) {
      mergeNodeIntoMap(nodeMap, node);
    }
    edges.push(...part.graph.edges);
    if (part.pageMentions.length > 0) {
      mentions.push(...part.pageMentions);
    }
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

  const legalEdges = filterIllegalEdges(nodes, dedupeEdges(fixedEdges));
  return consolidateNearDuplicates({
    graph: { nodes, edges: legalEdges },
    pageMentions: dedupeMentions(mentions),
  });
}

function mergeNodeIntoMap(
  nodeMap: Map<string, KnowledgeGraphNode>,
  node: KnowledgeGraphNode,
): void {
  const key = nodeMergeKey(node);
  const existing = nodeMap.get(key);
  if (!existing) {
    nodeMap.set(key, { ...node });
    return;
  }

  const kindConflict = existing.kind !== node.kind;
  const textConflict =
    existing.title !== node.title ||
    Boolean(
      existing.summary &&
        node.summary &&
        existing.summary !== node.summary,
    );
  const conflict = textConflict || kindConflict;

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
  existing.routes = mergeRoutes(existing.routes, node.routes);
  if (!kindConflict && node.title) existing.title = node.title;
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

/** 将新抽取结果合并进已有草稿（已 accepted 优先锁定；近重复归并） */
export function mergeIntoDraft(
  existing: ExtractBundle,
  incoming: ExtractBundle,
): ExtractBundle {
  const nodeMap = new Map(
    existing.graph.nodes.map((n) => [nodeMergeKey(n), { ...n }]),
  );

  for (const node of incoming.graph.nodes) {
    const key = nodeMergeKey(node);
    const prev = nodeMap.get(key);
    if (!prev) {
      nodeMap.set(key, { ...node, reviewStatus: 'pending' });
      continue;
    }

    const kindConflict = prev.kind !== node.kind;
    const sameText =
      prev.title === node.title &&
      (prev.summary || '') === (node.summary || '');

    // 已接受：换说法只追加证据，不打回 pending、不覆盖主文案（kind 冲突仍标 P0）
    if (prev.reviewStatus === 'accepted' && !kindConflict) {
      prev.sourceDocumentIds = uniq([
        ...prev.sourceDocumentIds,
        ...node.sourceDocumentIds,
      ]);
      prev.evidence = [
        ...(prev.evidence ?? []),
        ...(node.evidence ?? []),
      ].slice(0, 8);
      prev.confidence = Math.max(prev.confidence, node.confidence);
      prev.routes = mergeRoutes(prev.routes, node.routes);
      if (!sameText && node.summary && node.summary !== prev.summary) {
        prev.evidence = [
          ...(prev.evidence ?? []),
          ...(node.evidence ?? []),
        ].slice(0, 8);
      }
      continue;
    }

    const conflict =
      kindConflict ||
      !sameText ||
      Boolean(
        prev.summary &&
          node.summary &&
          prev.summary !== node.summary,
      );

    nodeMap.set(key, {
      ...prev,
      ...node,
      id: kindConflict ? prev.id : node.id,
      kind: kindConflict ? prev.kind : node.kind || prev.kind,
      reviewStatus: 'pending',
      confidence: Math.max(prev.confidence, node.confidence),
      priority: derivePriority({
        confidence: Math.max(prev.confidence, node.confidence),
        conflict,
      }),
      sourceDocumentIds: uniq([
        ...prev.sourceDocumentIds,
        ...node.sourceDocumentIds,
      ]),
      evidence: [...(prev.evidence ?? []), ...(node.evidence ?? [])].slice(
        0,
        8,
      ),
      summary: node.summary || prev.summary,
      title: node.title || prev.title,
      routes: mergeRoutes(prev.routes, node.routes),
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

  const nodes = [...nodeMap.values()];
  const edges = filterIllegalEdges(nodes, [...edgeMap.values()]);

  return consolidateNearDuplicates({
    graph: { nodes, edges },
    pageMentions: [...mentionMap.values()],
  });
}

function shortError(msg: string): string {
  const oneLine = msg.replace(/\s+/g, ' ').trim();
  // 502 HTML 体太长，只留状态要点
  const gateway = oneLine.match(/OpenAI 请求失败 (\d+)/);
  if (gateway && /Bad Gateway|502|503|504/i.test(oneLine)) {
    return `上游 LLM ${gateway[1]}`;
  }
  return oneLine.length > 160 ? `${oneLine.slice(0, 160)}…` : oneLine;
}
