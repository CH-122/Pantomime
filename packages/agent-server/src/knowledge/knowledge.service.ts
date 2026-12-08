import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import type {
  DocumentExtractImpact,
  KnowledgeChunk,
  KnowledgeDocumentMeta,
  KnowledgeDocumentRole,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgeNodeKind,
  KnowledgePageMention,
  KnowledgePriority,
  KnowledgeReviewStatus,
  KnowledgeRouteHint,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
import { OpenAiClient } from '../llm/openai.client';
import { applyAutoReview } from './auto-review';
import { enrichEvidenceByLlm, enrichEvidenceBySearch } from './agent-review';
import {
  cloneExtractBundle,
  diffDraftExtractImpact,
} from './document-extract-impact';
import { featureIdFromTitle } from './feature-id';
import { filterIllegalEdges, isContainsPairAllowed } from './ia-graph';
import { KnowledgeDocumentEntity } from './entities/knowledge-document.entity';
import { KnowledgeChunkEntity } from './entities/knowledge-chunk.entity';
import { KnowledgeJobEntity } from './entities/knowledge-job.entity';
import { KnowledgeGraphDraftEntity } from './entities/knowledge-graph-draft.entity';
import { KnowledgePublishedEntity } from './entities/knowledge-published.entity';
import { KnowledgeStorageService } from './knowledge-storage.service';
import { KnowledgeParseService } from './knowledge-parse.service';
import {
  KnowledgeExtractService,
  mergeIntoDraft,
  type ExtractCatalogEntry,
  type ExtractPlatformContext,
} from './knowledge-extract.service';
import { nodeIdForKind } from './normalize-chunk-extract';
import { consolidateNearDuplicates } from './near-duplicate';
import { acceptSafePending, collectPublishExceptions } from './exception-gate';
import { mergePageMentionsIntoPageRoutes } from './page-mentions-merge';
import { decodeUploadFilename } from './filename-encoding';
import { PlatformsService } from '../platforms/platforms.service';

const MAX_UPLOAD_BYTES = Number(
  process.env.KNOWLEDGE_MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024,
);

/** 单文档解析+抽取总超时（默认 12 分钟） */
function knowledgeJobTimeoutMs(): number {
  const n = Number(process.env.KNOWLEDGE_JOB_TIMEOUT_MS ?? 12 * 60 * 1000);
  return Number.isFinite(n) && n >= 60_000 ? n : 12 * 60 * 1000;
}

/** parsing/extracting/pending 超过此时长未更新 → 视为僵死（默认 15 分钟） */
function knowledgeStaleMs(): number {
  const n = Number(process.env.KNOWLEDGE_EXTRACT_STALE_MS ?? 15 * 60 * 1000);
  return Number.isFinite(n) && n >= 60_000 ? n : 15 * 60 * 1000;
}

@Injectable()
export class KnowledgeService implements OnModuleInit {
  private readonly logger = new Logger(KnowledgeService.name);
  /** 文档处理代数：超时/重入时递增，旧任务写库前检查并放弃 */
  private readonly jobGeneration = new Map<string, number>();
  /** 文档级自动重试已用次数（成功或放弃后清除） */
  private readonly docAutoRetryUsed = new Map<string, number>();

  constructor(
    @InjectRepository(KnowledgeDocumentEntity)
    private readonly documents: Repository<KnowledgeDocumentEntity>,
    @InjectRepository(KnowledgeChunkEntity)
    private readonly chunks: Repository<KnowledgeChunkEntity>,
    @InjectRepository(KnowledgeJobEntity)
    private readonly jobs: Repository<KnowledgeJobEntity>,
    @InjectRepository(KnowledgeGraphDraftEntity)
    private readonly drafts: Repository<KnowledgeGraphDraftEntity>,
    @InjectRepository(KnowledgePublishedEntity)
    private readonly published: Repository<KnowledgePublishedEntity>,
    private readonly storage: KnowledgeStorageService,
    private readonly parser: KnowledgeParseService,
    private readonly extractor: KnowledgeExtractService,
    private readonly platforms: PlatformsService,
    private readonly openai: OpenAiClient,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      const n = await this.reclaimStaleProcessingDocuments();
      if (n > 0) {
        this.logger.warn(
          `启动回收：将 ${n} 篇卡住的解析/抽取文档标记为 failed`,
        );
      }
    } catch (err) {
      this.logger.error(
        `启动回收僵死文档失败：${err instanceof Error ? err.message : err}`,
      );
    }
  }

  async listDocuments(platformId: string): Promise<KnowledgeDocumentMeta[]> {
    // 列表时顺带回收本平台僵死任务，避免 UI 一直「抽取中」
    await this.reclaimStaleProcessingDocuments(platformId).catch((err) => {
      this.logger.warn(
        `回收僵死文档失败：${err instanceof Error ? err.message : err}`,
      );
    });
    const rows = await this.documents.find({
      where: { platformId },
      order: { uploadedAt: 'DESC' },
    });
    for (const row of rows) {
      await this.maybeRepairFilename(row);
    }
    return rows.map((r) => this.toDocMeta(r));
  }

  async getDocument(
    platformId: string,
    documentId: string,
  ): Promise<
    KnowledgeDocumentMeta & {
      parsedText?: string;
      /** 预览面板用：与 meta.sourceKind（知识来源）不同 */
      previewKind: 'text' | 'pdf' | 'binary';
      sourceText?: string;
    }
  > {
    const row = await this.requireDocument(platformId, documentId);
    await this.maybeRepairFilename(row);
    const lower = row.filename.toLowerCase();
    const mime = row.mime || '';
    let previewKind: 'text' | 'pdf' | 'binary' = 'binary';
    let sourceText: string | undefined;

    if (
      mime.includes('markdown') ||
      mime === 'text/plain' ||
      lower.endsWith('.md') ||
      lower.endsWith('.txt')
    ) {
      previewKind = 'text';
      try {
        const buf = await this.storage.readBytes(row.storagePath);
        sourceText = buf.toString('utf8');
      } catch {
        sourceText = row.parsedText ?? undefined;
      }
    } else if (mime.includes('pdf') || lower.endsWith('.pdf')) {
      previewKind = 'pdf';
    } else if (mime.includes('wordprocessingml') || lower.endsWith('.docx')) {
      // 浏览器难直接预览 docx：左侧展示已抽取纯文本作为「源内容可读版」
      previewKind = 'text';
      sourceText = row.parsedText ?? undefined;
    }

    return {
      ...this.toDocMeta(row),
      parsedText: row.parsedText ?? undefined,
      previewKind,
      sourceText,
    };
  }

  async getDocumentFile(
    platformId: string,
    documentId: string,
  ): Promise<{ filename: string; mime: string; buffer: Buffer }> {
    const row = await this.requireDocument(platformId, documentId);
    await this.maybeRepairFilename(row);
    const buffer = await this.storage.readBytes(row.storagePath);
    return {
      filename: decodeUploadFilename(row.filename),
      mime: row.mime || 'application/octet-stream',
      buffer,
    };
  }

  async uploadDocument(input: {
    platformId: string;
    filename: string;
    mime: string;
    buffer: Buffer;
    documentRole?: KnowledgeDocumentRole;
    extractHint?: string | null;
  }): Promise<KnowledgeDocumentMeta> {
    if (!input.buffer.length) {
      throw new BadRequestException('空文件');
    }
    if (input.buffer.length > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(
        `文件超过上限 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB`,
      );
    }

    const saved = await this.storage.saveUpload(
      input.platformId,
      input.filename,
      input.buffer,
    );

    const entity = this.documents.create({
      platformId: input.platformId,
      filename: input.filename,
      mime: input.mime || 'application/octet-stream',
      sizeBytes: input.buffer.length,
      storagePath: saved.storagePath,
      sourceKind: 'product_doc',
      documentRole: input.documentRole ?? 'requirement',
      extractHint: normalizeExtractHint(input.extractHint),
      parseStatus: 'pending',
      parsedText: null,
      error: null,
    });
    const row = await this.documents.save(entity);

    // 异步解析+抽取，不阻塞上传响应
    this.enqueueParseAndExtract(row.id);

    return this.toDocMeta(row);
  }

  async patchDocument(
    platformId: string,
    documentId: string,
    patch: {
      documentRole?: KnowledgeDocumentRole;
      extractHint?: string | null;
    },
  ): Promise<KnowledgeDocumentMeta> {
    const row = await this.requireDocument(platformId, documentId);
    if (patch.documentRole !== undefined) {
      row.documentRole = patch.documentRole;
    }
    if (patch.extractHint !== undefined) {
      row.extractHint = normalizeExtractHint(patch.extractHint);
    }
    const saved = await this.documents.save(row);
    return this.toDocMeta(saved);
  }

  async reprocessDocument(
    platformId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentMeta> {
    const row = await this.requireDocument(platformId, documentId);
    row.parseStatus = 'pending';
    row.error = null;
    row.lastExtractImpact = null;
    await this.documents.save(row);
    this.enqueueParseAndExtract(row.id);
    return this.toDocMeta(row);
  }

  async getDocumentExtractImpact(
    platformId: string,
    documentId: string,
  ): Promise<DocumentExtractImpact> {
    const row = await this.requireDocument(platformId, documentId);
    if (!row.lastExtractImpact) {
      throw new NotFoundException(
        '暂无抽取贡献记录（上传后需等待抽取完成，或对旧文档执行重处理）',
      );
    }
    return row.lastExtractImpact;
  }

  async deleteDocument(platformId: string, documentId: string): Promise<void> {
    const row = await this.requireDocument(platformId, documentId);

    await this.chunks.delete({ documentId });
    await this.jobs.delete({ documentId });
    await this.storage.remove(row.storagePath);
    await this.documents.delete({ id: documentId });
    // 按「当前仍存在的文档」全量清洗草稿（含历史删除留下的脏 sourceDocumentIds）
    await this.sanitizeDraftOrphans(platformId);
  }

  /**
   * 按平台下仍存在的文档 / chunk，清洗 Draft 孤儿：
   * - sourceDocumentIds 只保留仍在库中的文档 id；清空则删节点/边/提及
   * - evidence 只保留仍在库中的 chunk
   * - 边端点节点不存在则删边
   * - 不修改已发布知识包
   */
  async sanitizeDraftOrphans(
    platformId: string,
  ): Promise<KnowledgeGraphDraft | null> {
    const draft = await this.drafts.findOne({ where: { platformId } });
    if (!draft) return null;

    const liveDocs = await this.documents.find({
      where: { platformId },
      select: ['id'],
    });
    const liveDocIds = new Set(liveDocs.map((d) => d.id));
    const liveChunks = await this.chunks.find({
      where: { platformId },
      select: ['id'],
    });
    const liveChunkIds = new Set(liveChunks.map((c) => c.id));

    const beforeNodes = draft.graph.nodes.length;
    const beforeEdges = draft.graph.edges.length;
    const beforeMentions = draft.pageMentions.length;

    const nodes = draft.graph.nodes
      .map((n) => {
        const sourceDocumentIds = (n.sourceDocumentIds ?? []).filter((id) =>
          liveDocIds.has(id),
        );
        const evidence = (n.evidence ?? [])
          .filter((e) => liveChunkIds.has(e.chunkId))
          .slice(0, 8);
        return {
          ...n,
          sourceDocumentIds,
          evidence: evidence.length > 0 ? evidence : undefined,
        };
      })
      .filter((n) => n.sourceDocumentIds.length > 0);

    const keptNodeIds = new Set(nodes.map((n) => n.id));

    const edges = draft.graph.edges
      .map((e) => {
        const sourceDocumentIds = (e.sourceDocumentIds ?? []).filter((id) =>
          liveDocIds.has(id),
        );
        const evidence = (e.evidence ?? [])
          .filter((ev) => liveChunkIds.has(ev.chunkId))
          .slice(0, 8);
        return {
          ...e,
          sourceDocumentIds,
          evidence: evidence.length > 0 ? evidence : undefined,
        };
      })
      .filter(
        (e) =>
          e.sourceDocumentIds.length > 0 &&
          keptNodeIds.has(e.from) &&
          keptNodeIds.has(e.to),
      );

    const pageMentions = draft.pageMentions
      .map((m) => {
        const sourceDocumentIds = (m.sourceDocumentIds ?? []).filter((id) =>
          liveDocIds.has(id),
        );
        const evidence = (m.evidence ?? [])
          .filter((ev) => liveChunkIds.has(ev.chunkId))
          .slice(0, 8);
        return {
          ...m,
          sourceDocumentIds,
          evidence: evidence.length > 0 ? evidence : undefined,
        };
      })
      .filter((m) => m.sourceDocumentIds.length > 0);

    draft.graph = { nodes, edges };
    draft.pageMentions = pageMentions;
    draft.sourceDocumentIds = (draft.sourceDocumentIds ?? []).filter((id) =>
      liveDocIds.has(id),
    );
    draft.chunkIds = (draft.chunkIds ?? []).filter((id) =>
      liveChunkIds.has(id),
    );
    await this.drafts.save(draft);

    this.logger.log(
      `平台 ${platformId} 草稿孤儿清理：节点 ${beforeNodes}→${nodes.length}，边 ${beforeEdges}→${edges.length}，提及 ${beforeMentions}→${pageMentions.length}（存活文档 ${liveDocIds.size}）`,
    );
    return this.toDraft(draft);
  }

  async getDraft(platformId: string): Promise<KnowledgeGraphDraft | null> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) return null;
    return this.toDraft(row);
  }

  /** 图谱编辑：新建节点；可选 parentId 建 contains 边 */
  async createDraftNode(
    platformId: string,
    input: {
      kind: KnowledgeNodeKind;
      title: string;
      summary?: string;
      parentId?: string;
      hintedPath?: string;
    },
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.requireDraft(platformId);
    const title = input.title?.trim();
    if (!title) throw new BadRequestException('title required');
    const kind = input.kind;
    if (kind !== 'module' && kind !== 'page' && kind !== 'feature') {
      throw new BadRequestException('kind must be module|page|feature');
    }

    const featureId = featureIdFromTitle(title);
    let id = nodeIdForKind(kind, featureId);
    if (row.graph.nodes.some((n) => n.id === id)) {
      id = nodeIdForKind(kind, `${featureId}_${hashShort(title)}`);
    }
    if (row.graph.nodes.some((n) => n.id === id)) {
      throw new BadRequestException(`节点 id 冲突：${id}`);
    }

    const routes: KnowledgeRouteHint[] | undefined =
      kind === 'page' && input.hintedPath?.trim()
        ? [{ hintedPath: input.hintedPath.trim(), verified: false }]
        : undefined;

    const node: KnowledgeGraphFeatureNode = {
      id,
      kind,
      featureId: id.includes(':') ? id.slice(id.indexOf(':') + 1) : featureId,
      title,
      summary: input.summary?.trim() || undefined,
      confidence: 0.5,
      priority: 'P1',
      reviewStatus: 'pending',
      sourceDocumentIds: [],
      routes,
    };

    let edges = [...row.graph.edges];
    if (input.parentId) {
      const parent = row.graph.nodes.find((n) => n.id === input.parentId);
      if (!parent)
        throw new NotFoundException(`父节点不存在：${input.parentId}`);
      if (!isContainsPairAllowed(parent.kind, kind)) {
        throw new BadRequestException(
          `contains 不允许 ${parent.kind} → ${kind}`,
        );
      }
      edges.push({
        id: `edge:${randomUUID()}`,
        from: parent.id,
        to: id,
        rel: 'contains',
        confidence: 0.9,
        priority: 'P2',
        reviewStatus: 'pending',
        sourceDocumentIds: [],
      });
    }

    edges = filterIllegalEdges([...row.graph.nodes, node], edges);
    row.graph = {
      nodes: [...row.graph.nodes, node],
      edges,
    };
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  /** 图谱编辑：改标题/摘要/路由/父级（contains 重挂） */
  async patchDraftNode(
    platformId: string,
    nodeId: string,
    patch: {
      title?: string;
      summary?: string | null;
      hintedPath?: string | null;
      parentId?: string | null;
    },
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.requireDraft(platformId);
    const node = row.graph.nodes.find((n) => n.id === nodeId);
    if (!node) throw new NotFoundException(`节点不存在：${nodeId}`);

    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title) throw new BadRequestException('title 不能为空');
      node.title = title;
    }
    if (patch.summary !== undefined) {
      const s = patch.summary?.trim();
      node.summary = s || undefined;
    }
    if (patch.hintedPath !== undefined && node.kind === 'page') {
      const path = patch.hintedPath?.trim();
      node.routes = path ? [{ hintedPath: path, verified: false }] : undefined;
    }

    let edges = [...row.graph.edges];
    if (patch.parentId !== undefined) {
      // 去掉指向本节点的旧 contains
      edges = edges.filter((e) => !(e.rel === 'contains' && e.to === nodeId));
      if (patch.parentId) {
        const parent = row.graph.nodes.find((n) => n.id === patch.parentId);
        if (!parent) {
          throw new NotFoundException(`父节点不存在：${patch.parentId}`);
        }
        if (!isContainsPairAllowed(parent.kind, node.kind)) {
          throw new BadRequestException(
            `contains 不允许 ${parent.kind} → ${node.kind}`,
          );
        }
        edges.push({
          id: `edge:${randomUUID()}`,
          from: parent.id,
          to: nodeId,
          rel: 'contains',
          confidence: 0.9,
          priority: 'P2',
          reviewStatus: 'pending',
          sourceDocumentIds: [],
        });
      }
    }

    row.graph = {
      nodes: row.graph.nodes.map((n) => (n.id === nodeId ? { ...node } : n)),
      edges: filterIllegalEdges(row.graph.nodes, edges),
    };
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  /** 图谱编辑：删除节点并级联相关边 */
  async deleteDraftNode(
    platformId: string,
    nodeId: string,
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.requireDraft(platformId);
    if (!row.graph.nodes.some((n) => n.id === nodeId)) {
      throw new NotFoundException(`节点不存在：${nodeId}`);
    }
    const nodes = row.graph.nodes.filter((n) => n.id !== nodeId);
    const edges = row.graph.edges.filter(
      (e) => e.from !== nodeId && e.to !== nodeId,
    );
    row.graph = { nodes, edges };
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  async createDraftEdge(
    platformId: string,
    input: {
      from: string;
      to: string;
      rel: KnowledgeGraphEdge['rel'];
    },
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.requireDraft(platformId);
    const from = row.graph.nodes.find((n) => n.id === input.from);
    const to = row.graph.nodes.find((n) => n.id === input.to);
    if (!from || !to) throw new NotFoundException('边端点节点不存在');
    if (input.from === input.to) {
      throw new BadRequestException('禁止自环');
    }
    const rel = input.rel;
    if (
      rel !== 'contains' &&
      rel !== 'depends_on' &&
      rel !== 'prerequisite' &&
      rel !== 'related'
    ) {
      throw new BadRequestException('非法 rel');
    }
    if (rel === 'contains' && !isContainsPairAllowed(from.kind, to.kind)) {
      throw new BadRequestException(
        `contains 不允许 ${from.kind} → ${to.kind}`,
      );
    }
    if (
      rel !== 'contains' &&
      from.kind === 'feature' &&
      to.kind === 'feature'
    ) {
      throw new BadRequestException('禁止 Feature↔Feature 关系边');
    }
    const key = `${input.from}|${rel}|${input.to}`;
    if (row.graph.edges.some((e) => `${e.from}|${e.rel}|${e.to}` === key)) {
      throw new BadRequestException('边已存在');
    }
    const edge: KnowledgeGraphEdge = {
      id: `edge:${randomUUID()}`,
      from: input.from,
      to: input.to,
      rel,
      confidence: 0.8,
      priority: rel === 'contains' ? 'P2' : 'P3',
      reviewStatus: 'pending',
      sourceDocumentIds: [],
    };
    const edges = filterIllegalEdges(row.graph.nodes, [
      ...row.graph.edges,
      edge,
    ]);
    if (!edges.some((e) => e.id === edge.id)) {
      throw new BadRequestException('边未通过合法性校验');
    }
    row.graph = { nodes: row.graph.nodes, edges };
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  async deleteDraftEdge(
    platformId: string,
    edgeId: string,
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.requireDraft(platformId);
    const before = row.graph.edges.length;
    row.graph = {
      nodes: row.graph.nodes,
      edges: row.graph.edges.filter((e) => e.id !== edgeId),
    };
    if (row.graph.edges.length === before) {
      throw new NotFoundException(`边不存在：${edgeId}`);
    }
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  private async requireDraft(
    platformId: string,
  ): Promise<KnowledgeGraphDraftEntity> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿，请先上传并抽取文档');
    return row;
  }

  /**
   * 人工合并：把 absorb 节点并入 keep（保留 keep 的 title/文案），
   * 合并来源与证据，边端点重映射到 keep，删除 absorb。
   */
  async mergeNodes(
    platformId: string,
    keepNodeId: string,
    absorbNodeIds: string[],
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿');

    const absorbSet = new Set(
      absorbNodeIds.filter((id) => id && id !== keepNodeId),
    );
    if (absorbSet.size === 0) {
      throw new BadRequestException('请指定要并入的节点（不能与保留节点相同）');
    }

    const keep = row.graph.nodes.find((n) => n.id === keepNodeId);
    if (!keep) throw new NotFoundException(`保留节点不存在：${keepNodeId}`);

    const absorbing = row.graph.nodes.filter((n) => absorbSet.has(n.id));
    if (absorbing.length === 0) {
      throw new NotFoundException('未找到可并入的节点');
    }

    const aliasNotes = absorbing
      .map((n) => n.title)
      .filter((t) => t && t !== keep.title);
    const evidence = [
      ...(keep.evidence ?? []),
      ...absorbing.flatMap((n) => n.evidence ?? []),
    ].slice(0, 8);
    const sourceDocumentIds = uniq([
      ...keep.sourceDocumentIds,
      ...absorbing.flatMap((n) => n.sourceDocumentIds),
    ]);

    const mergedKeep: KnowledgeGraphFeatureNode = {
      ...keep,
      confidence: Math.max(
        keep.confidence,
        ...absorbing.map((n) => n.confidence),
      ),
      sourceDocumentIds,
      evidence: evidence.length ? evidence : undefined,
      summary: (() => {
        const base = (keep.summary || '').trim();
        const note =
          aliasNotes.length > 0 ? `亦称「${aliasNotes.join('」「')}」` : '';
        if (!note) return keep.summary;
        if (base.includes(note)) return keep.summary;
        return base ? `${base}（${note}）` : `（${note}）`;
      })(),
      // 合并后若原为 pending 保持 pending；已接受保留
      reviewStatus: keep.reviewStatus,
      priority:
        keep.priority === 'P0' || absorbing.some((n) => n.priority === 'P0')
          ? keep.priority
          : keep.priority,
    };

    // 去掉摘要里的「疑似重复」噪声（已人工合并）
    if (mergedKeep.summary?.includes('【疑似重复:')) {
      mergedKeep.summary = mergedKeep.summary
        .replace(/【疑似重复:[^】]*】\s*/g, '')
        .trim();
    }

    const nodes = row.graph.nodes
      .filter((n) => !absorbSet.has(n.id))
      .map((n) => (n.id === keepNodeId ? mergedKeep : n));

    const idRemap = new Map<string, string>();
    for (const id of absorbSet) idRemap.set(id, keepNodeId);

    const edges = dedupeMergedEdges(
      row.graph.edges.map((e) => ({
        ...e,
        from: idRemap.get(e.from) ?? e.from,
        to: idRemap.get(e.to) ?? e.to,
        sourceDocumentIds: uniq([
          ...e.sourceDocumentIds,
          ...(absorbSet.has(e.from) || absorbSet.has(e.to)
            ? absorbing.flatMap((n) => n.sourceDocumentIds)
            : []),
        ]),
      })),
    ).filter((e) => e.from !== e.to);

    row.graph = { nodes, edges };
    await this.drafts.save(row);

    this.logger.log(
      `平台 ${platformId} 人工合并：保留 ${keep.title}，吸收 ${absorbing
        .map((n) => n.title)
        .join('、')}`,
    );
    return this.toDraft(row);
  }

  /** 对已有草稿做近重复归并（完整稿/迭代稿交叉后的清理） */
  async consolidateDraft(platformId: string): Promise<KnowledgeGraphDraft> {
    // 先清掉已删文档留下的脏来源，再近重复归并
    await this.sanitizeDraftOrphans(platformId);

    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿');

    const before = row.graph.nodes.length;
    const consolidated = consolidateNearDuplicates({
      graph: row.graph,
      pageMentions: row.pageMentions,
    });
    row.graph = consolidated.graph;
    row.pageMentions = consolidated.pageMentions;
    await this.drafts.save(row);

    const after = row.graph.nodes.length;
    this.logger.log(`平台 ${platformId} 近重复整理：节点 ${before} → ${after}`);
    return this.toDraft(row);
  }

  async listReviewItems(
    platformId: string,
    priority?: KnowledgePriority,
  ): Promise<{
    nodes: KnowledgeGraphFeatureNode[];
    edges: KnowledgeGraphEdge[];
    pageMentions: KnowledgePageMention[];
  }> {
    const draft = await this.getDraft(platformId);
    if (!draft) {
      return { nodes: [], edges: [], pageMentions: [] };
    }
    const match = (p: KnowledgePriority) => !priority || p === priority;
    return {
      nodes: draft.graph.nodes.filter(
        (n) => n.reviewStatus === 'pending' && match(n.priority),
      ),
      edges: draft.graph.edges.filter(
        (e) => e.reviewStatus === 'pending' && match(e.priority),
      ),
      pageMentions: draft.pageMentions.filter(
        (m) => m.reviewStatus === 'pending' && match(m.priority),
      ),
    };
  }

  async reviewItems(
    platformId: string,
    updates: Array<{
      kind: 'node' | 'edge' | 'mention';
      id: string;
      reviewStatus: KnowledgeReviewStatus;
      title?: string;
      summary?: string;
      rel?: KnowledgeGraphEdge['rel'];
    }>,
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿，请先上传并抽取文档');

    for (const u of updates) {
      if (u.kind === 'node') {
        const node = row.graph.nodes.find((n) => n.id === u.id);
        if (!node) continue;
        node.reviewStatus = u.reviewStatus;
        if (u.title) node.title = u.title;
        if (u.summary !== undefined) node.summary = u.summary;
      } else if (u.kind === 'edge') {
        const edge = row.graph.edges.find((e) => e.id === u.id);
        if (!edge) continue;
        edge.reviewStatus = u.reviewStatus;
        if (u.rel) edge.rel = u.rel;
      } else {
        const m = row.pageMentions.find((x) => x.id === u.id);
        if (!m) continue;
        m.reviewStatus = u.reviewStatus;
      }
    }

    row.graph = {
      ...row.graph,
      nodes: [...row.graph.nodes],
      edges: [...row.graph.edges],
    };
    row.pageMentions = [...row.pageMentions];
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  async batchReviewByPriority(
    platformId: string,
    priority: KnowledgePriority,
    reviewStatus: KnowledgeReviewStatus,
    includeMentions = false,
  ): Promise<KnowledgeGraphDraft> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿');

    for (const n of row.graph.nodes) {
      if (n.reviewStatus === 'pending' && n.priority === priority) {
        n.reviewStatus = reviewStatus;
      }
    }
    for (const e of row.graph.edges) {
      if (e.reviewStatus === 'pending' && e.priority === priority) {
        e.reviewStatus = reviewStatus;
      }
    }
    if (includeMentions) {
      for (const m of row.pageMentions) {
        if (m.reviewStatus === 'pending' && m.priority === priority) {
          m.reviewStatus = reviewStatus;
        }
      }
    }

    await this.drafts.save(row);
    return this.toDraft(row);
  }

  /**
   * Agent 回源审阅：规则/LLM 补 evidence → 自动审 → 清理废弃 pageMentions。
   * 可对已有草稿反复调用。
   */
  async runAgentReview(platformId: string): Promise<KnowledgeGraphDraft> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿');
    const reviewed = await this.runAutoReviewOnDraftRow(platformId, row, {
      agentEnrich: true,
    });
    row.graph = reviewed.graph;
    row.pageMentions = reviewed.pageMentions;
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  /**
   * 放行安全项（例外门禁）：非 P0 且有摘录的 pending → accepted；
   * 无依据 / P0 仍留待人处理。
   */
  async trustNonP0Pending(platformId: string): Promise<KnowledgeGraphDraft> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) throw new NotFoundException('尚无知识草稿');
    const gated = acceptSafePending(this.toDraft(row));
    row.graph = gated.graph;
    row.pageMentions = gated.pageMentions;
    await this.drafts.save(row);
    return this.toDraft(row);
  }

  /** 发布前例外清单（P0 / 无依据 pending） */
  async getPublishExceptions(platformId: string) {
    const draft = await this.getDraft(platformId);
    if (!draft) {
      return {
        blockingCount: 0,
        nodes: [] as Array<{ id: string; title: string; reason: string }>,
        edges: [] as Array<{ id: string; reason: string }>,
      };
    }
    return this.formatPublishExceptions(draft);
  }

  async publish(
    platformId: string,
    publishedBy: string,
  ): Promise<PlatformKnowledgePackage> {
    const draftRow = await this.drafts.findOne({ where: { platformId } });
    if (!draftRow) throw new NotFoundException('尚无知识草稿可发布');

    // 发布前再放行一轮安全项，减少宿主漏点「信任」
    const gated = acceptSafePending(this.toDraft(draftRow));
    draftRow.graph = gated.graph;
    draftRow.pageMentions = gated.pageMentions;
    await this.drafts.save(draftRow);

    const draft = this.toDraft(draftRow);
    const report = collectPublishExceptions(draft);
    if (report.blockingCount > 0) {
      const sample = report.blockingNodes
        .slice(0, 5)
        .map((n) => n.title)
        .join('、');
      throw new BadRequestException(
        `仍有 ${report.blockingCount} 条例外未处理（P0 或无依据），无法发布` +
          (sample
            ? `：${sample}${report.blockingNodes.length > 5 ? '…' : ''}`
            : ''),
      );
    }

    const acceptedNodes = draft.graph.nodes.filter(
      (n) => n.reviewStatus === 'accepted',
    );
    const acceptedIds = new Set(acceptedNodes.map((n) => n.id));
    const acceptedEdges = draft.graph.edges.filter(
      (e) =>
        e.reviewStatus === 'accepted' &&
        acceptedIds.has(e.from) &&
        acceptedIds.has(e.to),
    );
    const acceptedMentions = draft.pageMentions.filter(
      (m) => m.reviewStatus === 'accepted',
    );

    const { nodes: nodesWithRoutes, unmergedMentions } =
      mergePageMentionsIntoPageRoutes(acceptedNodes, acceptedMentions);

    if (acceptedNodes.length === 0) {
      throw new BadRequestException('没有已接受的功能节点，无法发布');
    }

    const chunkRows = await this.chunks.find({
      where: { platformId },
      order: { order: 'ASC' },
    });
    const packageChunks: KnowledgeChunk[] = chunkRows.map((c) => ({
      id: c.id,
      documentId: c.documentId,
      headingPath: c.headingPath,
      text: c.text,
      order: c.order,
    }));

    const latest = await this.published.find({
      where: { platformId },
      order: { versionNumber: 'DESC' },
      take: 1,
    });
    const versionNumber = (latest[0]?.versionNumber ?? 0) + 1;
    const version = `k${versionNumber}`;
    const publishedAt = new Date();

    const pkg: PlatformKnowledgePackage = {
      platformId,
      version,
      versionNumber,
      publishedAt: publishedAt.toISOString(),
      publishedBy: publishedBy || 'agent-console',
      sourceDocumentIds: draft.sourceDocumentIds,
      graph: { nodes: nodesWithRoutes, edges: acceptedEdges },
      chunks: packageChunks,
      pageMentions: unmergedMentions,
    };

    const entity = this.published.create({
      platformId,
      version,
      versionNumber,
      publishedAt,
      publishedBy: pkg.publishedBy,
      package: pkg,
    });
    await this.published.save(entity);
    return pkg;
  }

  async getPublished(
    platformId: string,
  ): Promise<PlatformKnowledgePackage | null> {
    const rows = await this.published.find({
      where: { platformId },
      order: { versionNumber: 'DESC' },
      take: 1,
    });
    return rows[0]?.package ?? null;
  }

  private bumpJobGeneration(documentId: string): number {
    const next = (this.jobGeneration.get(documentId) ?? 0) + 1;
    this.jobGeneration.set(documentId, next);
    return next;
  }

  private isJobCurrent(documentId: string, generation: number): boolean {
    return this.jobGeneration.get(documentId) === generation;
  }

  private docAutoRetryLimit(): number {
    const n = Number(process.env.KNOWLEDGE_DOC_AUTO_RETRIES ?? 1);
    return Number.isFinite(n) && n >= 0 && n <= 3 ? Math.floor(n) : 1;
  }

  private isRetryableDocError(message: string): boolean {
    return /超时|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|502|503|504|429|rate limit|upstream|总时限|分块抽取失败|temporar|network/i.test(
      message,
    );
  }

  /**
   * 可恢复失败时自动再跑 1 次（默认）；返回 true 表示已安排重试。
   */
  private async tryScheduleDocAutoRetry(
    documentId: string,
    reason: string,
  ): Promise<boolean> {
    if (!this.isRetryableDocError(reason)) return false;
    const used = this.docAutoRetryUsed.get(documentId) ?? 0;
    const limit = this.docAutoRetryLimit();
    if (used >= limit) return false;

    this.docAutoRetryUsed.set(documentId, used + 1);
    const doc = await this.documents.findOne({ where: { id: documentId } });
    if (!doc) return false;

    const attempt = used + 1;
    doc.parseStatus = 'pending';
    doc.error = `自动重试 ${attempt}/${limit}：${reason.slice(0, 500)}`;
    await this.documents.save(doc);

    const delayMs = 2000 * attempt;
    this.logger.warn(
      `文档 ${documentId} 将在 ${delayMs}ms 后自动重试（${attempt}/${limit}）：${reason}`,
    );
    setTimeout(() => {
      this.enqueueParseAndExtract(documentId);
    }, delayMs);
    return true;
  }

  /** fire-and-forget：失败可自动重试一次，否则落 failed */
  private enqueueParseAndExtract(documentId: string): void {
    const generation = this.bumpJobGeneration(documentId);
    void this.runParseAndExtract(documentId, generation)
      .then(() => {
        this.docAutoRetryUsed.delete(documentId);
      })
      .catch(async (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`文档 ${documentId} 处理失败：${msg}`);
        try {
          if (await this.tryScheduleDocAutoRetry(documentId, msg)) {
            return;
          }
          this.docAutoRetryUsed.delete(documentId);
          await this.markDocumentFailed(
            documentId,
            msg || '处理失败（未知错误）',
          );
        } catch (markErr) {
          this.logger.error(
            `文档 ${documentId} 标记 failed 失败：${
              markErr instanceof Error ? markErr.message : markErr
            }`,
          );
        }
      });
  }

  private async markDocumentFailed(
    documentId: string,
    error: string,
  ): Promise<void> {
    const doc = await this.documents.findOne({ where: { id: documentId } });
    if (!doc) return;
    if (doc.parseStatus === 'draft_ready') return;
    // 已 failed 也覆盖 error，便于带上最终失败原因
    doc.parseStatus = 'failed';
    doc.error = error.slice(0, 2000);
    await this.documents.save(doc);
    await this.jobs.update(
      {
        documentId,
        status: 'running' as const,
      },
      { status: 'failed', error: error.slice(0, 2000) },
    );
  }

  /**
   * 将长时间停在 pending/parsing/extracting 的文档标为 failed。
   * 典型原因：进程重启、LLM 挂死、未捕获异常。
   */
  async reclaimStaleProcessingDocuments(platformId?: string): Promise<number> {
    const staleMs = knowledgeStaleMs();
    const cutoff = new Date(Date.now() - staleMs);
    const rows = await this.documents.find({
      where: {
        parseStatus: In(['pending', 'parsing', 'extracting']),
        updatedAt: LessThan(cutoff),
        ...(platformId ? { platformId } : {}),
      },
    });
    if (rows.length === 0) return 0;

    const msg = `处理超时或中断（超过 ${Math.round(staleMs / 60000)} 分钟仍处于解析/抽取中）。可点「重处理」。`;
    for (const row of rows) {
      row.parseStatus = 'failed';
      row.error = msg;
      await this.documents.save(row);
      await this.jobs.update(
        { documentId: row.id, status: 'running' as const },
        { status: 'failed', error: msg },
      );
      this.logger.warn(
        `文档 ${row.id}（${row.filename}）僵死状态已回收为 failed`,
      );
    }
    return rows.length;
  }

  private async runParseAndExtract(
    documentId: string,
    generation: number,
  ): Promise<void> {
    const timeoutMs = knowledgeJobTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `文档处理超过总时限 ${Math.round(timeoutMs / 60000)} 分钟（解析+抽取）`,
          ),
        );
      }, timeoutMs);
    });
    try {
      await Promise.race([
        this.runParseAndExtractBody(documentId, generation),
        timeoutPromise,
      ]);
    } catch (err) {
      // 超时或异常：作废本代，阻止仍在跑的 body 写回 draft_ready
      this.bumpJobGeneration(documentId);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runParseAndExtractBody(
    documentId: string,
    generation: number,
  ): Promise<void> {
    const doc = await this.documents.findOne({ where: { id: documentId } });
    if (!doc) return;
    if (!this.isJobCurrent(documentId, generation)) return;

    const parseJob = await this.jobs.save(
      this.jobs.create({
        platformId: doc.platformId,
        documentId: doc.id,
        type: 'parse',
        status: 'running',
      }),
    );

    try {
      doc.parseStatus = 'parsing';
      doc.lastExtractImpact = null;
      await this.documents.save(doc);

      const buffer = await this.storage.readBytes(doc.storagePath);
      const text = await this.parser.extractText(
        buffer,
        doc.mime,
        doc.filename,
      );
      doc.parsedText = text;
      await this.documents.save(doc);

      await this.chunks.delete({ documentId: doc.id });
      const drafts = this.parser.chunkText(text);
      const chunkEntities = drafts.map((c) =>
        this.chunks.create({
          platformId: doc.platformId,
          documentId: doc.id,
          headingPath: c.headingPath,
          text: c.text,
          order: c.order,
        }),
      );
      const savedChunks = await this.chunks.save(chunkEntities);

      parseJob.status = 'succeeded';
      await this.jobs.save(parseJob);

      if (!this.extractor.isConfigured()) {
        doc.parseStatus = 'failed';
        doc.error = '解析完成，但未配置 OPENAI_API_KEY，无法抽取功能图';
        await this.documents.save(doc);
        return;
      }

      doc.parseStatus = 'extracting';
      await this.documents.save(doc);

      const extractJob = await this.jobs.save(
        this.jobs.create({
          platformId: doc.platformId,
          documentId: doc.id,
          type: 'extract',
          status: 'running',
        }),
      );

      try {
        const knowledgeChunks: KnowledgeChunk[] = savedChunks.map((c) => ({
          id: c.id,
          documentId: c.documentId,
          headingPath: c.headingPath,
          text: c.text,
          order: c.order,
        }));
        const platformCtx = await this.resolveExtractPlatform(doc.platformId);
        const catalog = await this.buildExtractCatalog(doc.platformId);
        const extracted = await this.extractor.extractFromChunks({
          platformId: doc.platformId,
          documentId: doc.id,
          chunks: knowledgeChunks,
          platform: platformCtx,
          catalog,
          documentRole: doc.documentRole ?? 'requirement',
          extractHint: doc.extractHint?.trim() || undefined,
        });

        if (!this.isJobCurrent(documentId, generation)) return;

        if (extracted.succeeded === 0) {
          const msg =
            extracted.failureSummary ||
            '所有分块抽取均失败（常见原因：上游 LLM 502/超时）';
          extractJob.status = 'failed';
          extractJob.error = msg;
          await this.jobs.save(extractJob);
          // 抛出以便文档级自动重试；enqueue 侧会写 failed 或改 pending 重跑
          throw new Error(msg);
        }

        const impact = await this.mergeDraft(
          doc.platformId,
          doc.id,
          extracted.bundle,
          savedChunks.map((c) => c.id),
        );

        if (!this.isJobCurrent(documentId, generation)) return;

        extractJob.status = 'succeeded';
        extractJob.error =
          extracted.failed > 0 ? (extracted.failureSummary ?? null) : null;
        await this.jobs.save(extractJob);

        doc.parseStatus = 'draft_ready';
        // 记录本次抽取实际使用的类型/提示词，供 needsReextract 比对
        doc.extractedDocumentRole = doc.documentRole ?? 'requirement';
        doc.extractedExtractHint = normalizeExtractHint(doc.extractHint);
        doc.lastExtractImpact = impact;
        // 部分失败：仍可用，但 error 留下告警文案供控制台展示
        doc.error =
          extracted.failed > 0 ? (extracted.failureSummary ?? null) : null;
        await this.documents.save(doc);
        this.docAutoRetryUsed.delete(documentId);
      } catch (err) {
        if (!this.isJobCurrent(documentId, generation)) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        extractJob.status = 'failed';
        extractJob.error = msg;
        await this.jobs.save(extractJob);
        doc.parseStatus = 'failed';
        doc.error = msg;
        await this.documents.save(doc);
        throw err;
      }
    } catch (err) {
      if (!this.isJobCurrent(documentId, generation)) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      parseJob.status = 'failed';
      parseJob.error = msg;
      await this.jobs.save(parseJob);
      doc.parseStatus = 'failed';
      doc.error = msg;
      await this.documents.save(doc);
      throw err;
    }
  }

  private async mergeDraft(
    platformId: string,
    documentId: string,
    extracted: {
      graph: KnowledgeGraphDraft['graph'];
      pageMentions: KnowledgePageMention[];
    },
    newChunkIds: string[],
  ): Promise<DocumentExtractImpact> {
    let row = await this.drafts.findOne({ where: { platformId } });
    const extractedAt = new Date().toISOString();
    let impact: DocumentExtractImpact;

    if (!row) {
      impact = diffDraftExtractImpact(
        null,
        {
          graph: extracted.graph,
          pageMentions: extracted.pageMentions,
        },
        documentId,
        extractedAt,
      );
      row = this.drafts.create({
        platformId,
        graph: extracted.graph,
        pageMentions: extracted.pageMentions,
        sourceDocumentIds: [documentId],
        chunkIds: newChunkIds,
      });
    } else {
      const before = cloneExtractBundle({
        graph: row.graph,
        pageMentions: row.pageMentions,
      });
      const merged = mergeIntoDraft(
        {
          graph: row.graph,
          pageMentions: row.pageMentions,
        },
        extracted,
      );
      impact = diffDraftExtractImpact(before, merged, documentId, extractedAt);
      row.graph = merged.graph;
      row.pageMentions = merged.pageMentions;
      row.sourceDocumentIds = uniq([...row.sourceDocumentIds, documentId]);
      row.chunkIds = uniq([...row.chunkIds, ...newChunkIds]);
    }
    const reviewed = await this.runAutoReviewOnDraftRow(platformId, row, {
      agentEnrich: true,
    });
    row.graph = reviewed.graph;
    row.pageMentions = reviewed.pageMentions;
    await this.drafts.save(row);
    return impact;
  }

  private async runAutoReviewOnDraftRow(
    platformId: string,
    row: KnowledgeGraphDraftEntity,
    options?: { agentEnrich?: boolean },
  ): Promise<KnowledgeGraphDraft> {
    const chunkRows = await this.chunks.find({ where: { platformId } });
    const chunksById = new Map<string, KnowledgeChunk>(
      chunkRows.map((c) => [
        c.id,
        {
          id: c.id,
          documentId: c.documentId,
          headingPath: c.headingPath,
          text: c.text,
          order: c.order,
        },
      ]),
    );

    const docRows = await this.documents.find({ where: { platformId } });
    const roleByDocId = new Map<string, KnowledgeDocumentRole>();
    for (const d of docRows) {
      roleByDocId.set(d.id, d.documentRole ?? 'requirement');
    }

    let draft: KnowledgeGraphDraft = {
      platformId: row.platformId,
      updatedAt: row.updatedAt?.toISOString() ?? new Date().toISOString(),
      sourceDocumentIds: row.sourceDocumentIds,
      graph: row.graph,
      pageMentions: row.pageMentions,
      chunkIds: row.chunkIds,
    };

    if (options?.agentEnrich !== false) {
      draft = enrichEvidenceBySearch(draft, chunksById);
      try {
        draft = await enrichEvidenceByLlm({
          draft,
          chunksById,
          openai: this.openai,
          maxCalls: Number(process.env.KNOWLEDGE_AGENT_REVIEW_LLM_MAX ?? 12),
        });
      } catch (err) {
        this.logger.warn(
          `Agent LLM 回源跳过：${err instanceof Error ? err.message : err}`,
        );
      }
    }

    const reviewed = applyAutoReview({ draft, chunksById, roleByDocId });
    // 例外门禁：非 P0 且有依据的剩余 pending 自动放行
    return acceptSafePending(reviewed);
  }

  private formatPublishExceptions(draft: KnowledgeGraphDraft) {
    const report = collectPublishExceptions(draft);
    return {
      blockingCount: report.blockingCount,
      nodes: report.blockingNodes.map((n) => ({
        id: n.id,
        title: n.title,
        reason: n.priority === 'P0' ? 'P0' : '无依据',
      })),
      edges: report.blockingEdges.map((e) => ({
        id: e.id,
        reason: 'P0',
      })),
    };
  }

  private async requireDocument(
    platformId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentEntity> {
    const row = await this.documents.findOne({
      where: { id: documentId, platformId },
    });
    if (!row) throw new NotFoundException('文档不存在');
    return row;
  }

  /** 读出时修复历史乱码文件名并写回 */
  private async maybeRepairFilename(
    row: KnowledgeDocumentEntity,
  ): Promise<void> {
    const fixed = decodeUploadFilename(row.filename);
    if (fixed !== row.filename) {
      row.filename = fixed;
      await this.documents.save(row);
    }
  }

  private async resolveExtractPlatform(
    platformId: string,
  ): Promise<ExtractPlatformContext> {
    const platform = await this.platforms.get(platformId);
    if (platform) {
      return {
        id: platform.id,
        name: platform.name,
        description: platform.description,
        baseUrl: platform.baseUrl,
      };
    }
    this.logger.warn(
      `平台 ${platformId} 台账缺失，抽取将仅使用 platformId 作为名称`,
    );
    return { id: platformId, name: platformId };
  }

  private async buildExtractCatalog(
    platformId: string,
  ): Promise<ExtractCatalogEntry[]> {
    const draft = await this.drafts.findOne({ where: { platformId } });
    if (!draft?.graph?.nodes?.length) return [];

    const kindRank = (k?: string) => {
      const kk = k ?? 'feature';
      return kk === 'module' ? 0 : kk === 'page' ? 1 : 2;
    };

    const nodes = draft.graph.nodes
      .filter((n) => n.reviewStatus !== 'rejected')
      .slice()
      .sort((a, b) => {
        const rank = (s: string) =>
          s === 'accepted' ? 2 : s === 'pending' ? 1 : 0;
        return (
          kindRank(a.kind) - kindRank(b.kind) ||
          rank(b.reviewStatus) - rank(a.reviewStatus) ||
          b.confidence - a.confidence
        );
      });

    return nodes.slice(0, 80).map((n) => ({
      featureId: n.featureId,
      title: n.title,
      kind: n.kind ?? 'feature',
    }));
  }

  private toDocMeta(row: KnowledgeDocumentEntity): KnowledgeDocumentMeta {
    const hint = row.extractHint?.trim();
    const needsReextract = computeNeedsReextract(row);
    const impactSummary = row.lastExtractImpact?.summary;
    return {
      id: row.id,
      platformId: row.platformId,
      filename: decodeUploadFilename(row.filename),
      mime: row.mime,
      sizeBytes: row.sizeBytes,
      sourceKind: row.sourceKind,
      parseStatus: row.parseStatus,
      error: row.error ?? undefined,
      uploadedAt: row.uploadedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      documentRole: row.documentRole ?? 'requirement',
      ...(hint ? { extractHint: hint } : {}),
      ...(needsReextract ? { needsReextract: true } : {}),
      ...(impactSummary ? { extractImpactSummary: impactSummary } : {}),
    };
  }

  private toDraft(row: KnowledgeGraphDraftEntity): KnowledgeGraphDraft {
    return {
      platformId: row.platformId,
      updatedAt: row.updatedAt.toISOString(),
      sourceDocumentIds: row.sourceDocumentIds,
      graph: row.graph,
      pageMentions: row.pageMentions,
      chunkIds: row.chunkIds,
    };
  }
}

function normalizeExtractHint(raw?: string | null): string | null {
  if (raw == null) return null;
  const t = String(raw).trim();
  return t ? t.slice(0, 4000) : null;
}

function hintKey(raw?: string | null): string {
  return normalizeExtractHint(raw) ?? '';
}

/** draft_ready 且已有抽取快照时，当前类型/提示词与快照不一致 → 待重抽 */
function computeNeedsReextract(row: KnowledgeDocumentEntity): boolean {
  if (row.parseStatus !== 'draft_ready') return false;
  if (row.extractedDocumentRole == null) return false;
  const currentRole = row.documentRole ?? 'requirement';
  if (currentRole !== row.extractedDocumentRole) return true;
  return hintKey(row.extractHint) !== hintKey(row.extractedExtractHint);
}

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}

function hashShort(input: string): string {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) {
    h = (h * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36).slice(0, 6);
}

function dedupeMergedEdges(edges: KnowledgeGraphEdge[]): KnowledgeGraphEdge[] {
  const seen = new Map<string, KnowledgeGraphEdge>();
  for (const e of edges) {
    const key = `${e.from}|${e.rel}|${e.to}`;
    const prev = seen.get(key);
    if (!prev || e.confidence > prev.confidence) {
      seen.set(key, {
        ...e,
        sourceDocumentIds: uniq([
          ...(prev?.sourceDocumentIds ?? []),
          ...e.sourceDocumentIds,
        ]),
        evidence: [...(prev?.evidence ?? []), ...(e.evidence ?? [])].slice(
          0,
          8,
        ),
      });
    }
  }
  return [...seen.values()].map((e) => ({
    ...e,
    evidence: e.evidence && e.evidence.length > 0 ? e.evidence : undefined,
  }));
}
