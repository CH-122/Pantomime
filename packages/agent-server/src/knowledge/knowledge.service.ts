import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  KnowledgeChunk,
  KnowledgeDocumentMeta,
  KnowledgeGraphDraft,
  KnowledgeGraphEdge,
  KnowledgeGraphFeatureNode,
  KnowledgePageMention,
  KnowledgePriority,
  KnowledgeReviewStatus,
  PlatformKnowledgePackage,
} from '@pantomime/agent-protocol';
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
} from './knowledge-extract.service';

const MAX_UPLOAD_BYTES = Number(
  process.env.KNOWLEDGE_MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024,
);

@Injectable()
export class KnowledgeService {
  private readonly logger = new Logger(KnowledgeService.name);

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
  ) {}

  async listDocuments(platformId: string): Promise<KnowledgeDocumentMeta[]> {
    const rows = await this.documents.find({
      where: { platformId },
      order: { uploadedAt: 'DESC' },
    });
    return rows.map((r) => this.toDocMeta(r));
  }

  async getDocument(
    platformId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentMeta & { parsedText?: string }> {
    const row = await this.requireDocument(platformId, documentId);
    return {
      ...this.toDocMeta(row),
      parsedText: row.parsedText ?? undefined,
    };
  }

  async uploadDocument(input: {
    platformId: string;
    filename: string;
    mime: string;
    buffer: Buffer;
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
      parseStatus: 'pending',
      parsedText: null,
      error: null,
    });
    const row = await this.documents.save(entity);

    // 异步解析+抽取，不阻塞上传响应
    void this.runParseAndExtract(row.id).catch((err) => {
      this.logger.error(
        `文档 ${row.id} 处理失败：${err instanceof Error ? err.message : err}`,
      );
    });

    return this.toDocMeta(row);
  }

  async reprocessDocument(
    platformId: string,
    documentId: string,
  ): Promise<KnowledgeDocumentMeta> {
    const row = await this.requireDocument(platformId, documentId);
    row.parseStatus = 'pending';
    row.error = null;
    await this.documents.save(row);
    void this.runParseAndExtract(row.id).catch((err) => {
      this.logger.error(
        `文档 ${row.id} 重处理失败：${err instanceof Error ? err.message : err}`,
      );
    });
    return this.toDocMeta(row);
  }

  async deleteDocument(platformId: string, documentId: string): Promise<void> {
    const row = await this.requireDocument(platformId, documentId);
    await this.chunks.delete({ documentId });
    await this.storage.remove(row.storagePath);
    await this.documents.delete({ id: documentId });
  }

  async getDraft(platformId: string): Promise<KnowledgeGraphDraft | null> {
    const row = await this.drafts.findOne({ where: { platformId } });
    if (!row) return null;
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

    row.graph = { ...row.graph, nodes: [...row.graph.nodes], edges: [...row.graph.edges] };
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

  async publish(
    platformId: string,
    publishedBy: string,
  ): Promise<PlatformKnowledgePackage> {
    const draft = await this.drafts.findOne({ where: { platformId } });
    if (!draft) throw new NotFoundException('尚无知识草稿可发布');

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
      graph: { nodes: acceptedNodes, edges: acceptedEdges },
      chunks: packageChunks,
      pageMentions: acceptedMentions,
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

  private async runParseAndExtract(documentId: string): Promise<void> {
    const doc = await this.documents.findOne({ where: { id: documentId } });
    if (!doc) return;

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
      await this.documents.save(doc);

      const buffer = await this.storage.readBytes(doc.storagePath);
      const text = await this.parser.extractText(buffer, doc.mime, doc.filename);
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
        const extracted = await this.extractor.extractFromChunks({
          platformId: doc.platformId,
          documentId: doc.id,
          chunks: knowledgeChunks,
        });

        await this.mergeDraft(doc.platformId, doc.id, extracted, savedChunks.map((c) => c.id));

        extractJob.status = 'succeeded';
        await this.jobs.save(extractJob);

        doc.parseStatus = 'draft_ready';
        doc.error = null;
        await this.documents.save(doc);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        extractJob.status = 'failed';
        extractJob.error = msg;
        await this.jobs.save(extractJob);
        doc.parseStatus = 'failed';
        doc.error = msg;
        await this.documents.save(doc);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      parseJob.status = 'failed';
      parseJob.error = msg;
      await this.jobs.save(parseJob);
      doc.parseStatus = 'failed';
      doc.error = msg;
      await this.documents.save(doc);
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
  ): Promise<void> {
    let row = await this.drafts.findOne({ where: { platformId } });
    if (!row) {
      row = this.drafts.create({
        platformId,
        graph: extracted.graph,
        pageMentions: extracted.pageMentions,
        sourceDocumentIds: [documentId],
        chunkIds: newChunkIds,
      });
    } else {
      const merged = mergeIntoDraft(
        {
          graph: row.graph,
          pageMentions: row.pageMentions,
        },
        extracted,
      );
      row.graph = merged.graph;
      row.pageMentions = merged.pageMentions;
      row.sourceDocumentIds = uniq([...row.sourceDocumentIds, documentId]);
      row.chunkIds = uniq([...row.chunkIds, ...newChunkIds]);
    }
    await this.drafts.save(row);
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

  private toDocMeta(row: KnowledgeDocumentEntity): KnowledgeDocumentMeta {
    return {
      id: row.id,
      platformId: row.platformId,
      filename: row.filename,
      mime: row.mime,
      sizeBytes: row.sizeBytes,
      sourceKind: row.sourceKind,
      parseStatus: row.parseStatus,
      error: row.error ?? undefined,
      uploadedAt: row.uploadedAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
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

function uniq(values: string[]): string[] {
  return [...new Set(values)];
}
