import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import type {
  KnowledgeDocumentRole,
  KnowledgePriority,
  KnowledgeReviewStatus,
  KnowledgeGraphEdge,
  KnowledgePlanRequest,
} from '@pantomime/agent-protocol';
import { KnowledgeService } from './knowledge.service';
import { KnowledgePlanService } from './knowledge-plan.service';
import { decodeUploadFilename } from './filename-encoding';

@Controller('v1/platforms/:platformId/knowledge')
export class KnowledgeController {
  constructor(
    private readonly knowledge: KnowledgeService,
    private readonly planService: KnowledgePlanService,
  ) {}

  @Get('documents')
  listDocuments(@Param('platformId') platformId: string) {
    return this.knowledge.listDocuments(platformId);
  }

  @Get('documents/:documentId')
  getDocument(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.knowledge.getDocument(platformId, documentId);
  }

  /** 最近一次成功抽取相对合并前草稿的贡献清单 */
  @Get('documents/:documentId/impact')
  getDocumentImpact(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.knowledge.getDocumentExtractImpact(platformId, documentId);
  }

  /** 原始文件流（预览 PDF / 下载） */
  @Get('documents/:documentId/file')
  async getDocumentFile(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const file = await this.knowledge.getDocumentFile(platformId, documentId);
    res.set({
      'Content-Type': file.mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
    });
    return new StreamableFile(file.buffer);
  }

  @Post('documents')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: Number(
          process.env.KNOWLEDGE_MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024,
        ),
      },
    }),
  )
  uploadDocument(
    @Param('platformId') platformId: string,
    @UploadedFile()
    file:
      | {
          originalname: string;
          mimetype: string;
          buffer: Buffer;
          size: number;
        }
      | undefined,
    @Body('documentRole') documentRoleRaw?: string,
    @Query('documentRole') documentRoleQuery?: string,
    @Body('extractHint') extractHintRaw?: string,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('缺少 file 字段');
    }
    const documentRole = parseDocumentRole(
      documentRoleRaw ?? documentRoleQuery,
    );
    return this.knowledge.uploadDocument({
      platformId,
      filename: decodeUploadFilename(file.originalname || 'upload.bin'),
      mime: file.mimetype || 'application/octet-stream',
      buffer: file.buffer,
      documentRole,
      extractHint: extractHintRaw,
    });
  }

  @Patch('documents/:documentId')
  patchDocument(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
    @Body()
    body: { documentRole?: string; extractHint?: string | null },
  ) {
    const documentRole =
      body.documentRole !== undefined
        ? parseDocumentRole(body.documentRole)
        : undefined;
    const extractHint =
      body.extractHint !== undefined ? body.extractHint : undefined;
    if (documentRole === undefined && extractHint === undefined) {
      throw new BadRequestException('无更新字段（documentRole / extractHint）');
    }
    return this.knowledge.patchDocument(platformId, documentId, {
      documentRole,
      extractHint,
    });
  }

  @Post('documents/:documentId/reprocess')
  reprocess(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
  ) {
    return this.knowledge.reprocessDocument(platformId, documentId);
  }

  @Delete('documents/:documentId')
  async deleteDocument(
    @Param('platformId') platformId: string,
    @Param('documentId') documentId: string,
  ) {
    await this.knowledge.deleteDocument(platformId, documentId);
    return { ok: true };
  }

  @Get('draft')
  getDraft(@Param('platformId') platformId: string) {
    return this.knowledge.getDraft(platformId);
  }

  /** 图谱编辑：新建节点 */
  @Post('draft/nodes')
  createDraftNode(
    @Param('platformId') platformId: string,
    @Body()
    body: {
      kind?: string;
      title?: string;
      summary?: string;
      parentId?: string;
      hintedPath?: string;
    },
  ) {
    const kind = body?.kind;
    if (kind !== 'module' && kind !== 'page' && kind !== 'feature') {
      throw new BadRequestException('kind must be module|page|feature');
    }
    if (!body?.title?.trim()) {
      throw new BadRequestException('title required');
    }
    return this.knowledge.createDraftNode(platformId, {
      kind,
      title: body.title,
      summary: body.summary,
      parentId: body.parentId,
      hintedPath: body.hintedPath,
    });
  }

  /** 图谱编辑：改节点字段 / 重挂父级 */
  @Patch('draft/nodes/:nodeId')
  patchDraftNode(
    @Param('platformId') platformId: string,
    @Param('nodeId') nodeId: string,
    @Body()
    body: {
      title?: string;
      summary?: string | null;
      hintedPath?: string | null;
      parentId?: string | null;
    },
  ) {
    return this.knowledge.patchDraftNode(platformId, nodeId, body ?? {});
  }

  @Delete('draft/nodes/:nodeId')
  deleteDraftNode(
    @Param('platformId') platformId: string,
    @Param('nodeId') nodeId: string,
  ) {
    return this.knowledge.deleteDraftNode(platformId, nodeId);
  }

  @Post('draft/edges')
  createDraftEdge(
    @Param('platformId') platformId: string,
    @Body() body: { from?: string; to?: string; rel?: string },
  ) {
    if (!body?.from || !body?.to || !body?.rel) {
      throw new BadRequestException('from / to / rel required');
    }
    const rel = body.rel;
    if (
      rel !== 'contains' &&
      rel !== 'depends_on' &&
      rel !== 'prerequisite' &&
      rel !== 'related'
    ) {
      throw new BadRequestException('非法 rel');
    }
    return this.knowledge.createDraftEdge(platformId, {
      from: body.from,
      to: body.to,
      rel,
    });
  }

  @Delete('draft/edges/:edgeId')
  deleteDraftEdge(
    @Param('platformId') platformId: string,
    @Param('edgeId') edgeId: string,
  ) {
    return this.knowledge.deleteDraftEdge(platformId, edgeId);
  }

  /** 近重复功能归并（先清孤儿来源，再归并；冲突升 P0） */
  @Post('draft/consolidate')
  consolidateDraft(@Param('platformId') platformId: string) {
    return this.knowledge.consolidateDraft(platformId);
  }

  /** 仅清理已删文档留下的草稿孤儿（节点/边/提及/证据） */
  @Post('draft/sanitize')
  sanitizeDraft(@Param('platformId') platformId: string) {
    return this.knowledge.sanitizeDraftOrphans(platformId);
  }

  /** Agent 回源找依据并自动审阅（可反复执行） */
  @Post('draft/agent-review')
  agentReview(@Param('platformId') platformId: string) {
    return this.knowledge.runAgentReview(platformId);
  }

  /** 放行安全项（例外门禁：非 P0 且有依据） */
  @Post('draft/trust-non-p0')
  trustNonP0(@Param('platformId') platformId: string) {
    return this.knowledge.trustNonP0Pending(platformId);
  }

  /** 发布例外清单：P0 / 无依据 pending */
  @Get('draft/exceptions')
  getPublishExceptions(@Param('platformId') platformId: string) {
    return this.knowledge.getPublishExceptions(platformId);
  }

  /** 人工合并节点：保留 keepNodeId，吸收 absorbNodeIds（边重映射） */
  @Post('draft/merge-nodes')
  mergeNodes(
    @Param('platformId') platformId: string,
    @Body() body: { keepNodeId?: string; absorbNodeIds?: string[] },
  ) {
    if (!body?.keepNodeId) {
      throw new BadRequestException('keepNodeId required');
    }
    return this.knowledge.mergeNodes(
      platformId,
      body.keepNodeId,
      body.absorbNodeIds ?? [],
    );
  }

  /** 基于草稿的干跑规划：给出步骤，不操作宿主 */
  @Post('plan')
  plan(
    @Param('platformId') platformId: string,
    @Body() body: KnowledgePlanRequest,
  ) {
    return this.planService.plan(platformId, body?.message ?? '');
  }

  @Get('review')
  listReview(
    @Param('platformId') platformId: string,
    @Query('priority') priority?: KnowledgePriority,
  ) {
    return this.knowledge.listReviewItems(platformId, priority);
  }

  @Post('review')
  review(
    @Param('platformId') platformId: string,
    @Body()
    body: {
      updates: Array<{
        kind: 'node' | 'edge' | 'mention';
        id: string;
        reviewStatus: KnowledgeReviewStatus;
        title?: string;
        summary?: string;
        rel?: KnowledgeGraphEdge['rel'];
      }>;
    },
  ) {
    return this.knowledge.reviewItems(platformId, body.updates ?? []);
  }

  @Post('review/batch')
  batchReview(
    @Param('platformId') platformId: string,
    @Body()
    body: {
      priority: KnowledgePriority;
      reviewStatus: KnowledgeReviewStatus;
      includeMentions?: boolean;
    },
  ) {
    return this.knowledge.batchReviewByPriority(
      platformId,
      body.priority,
      body.reviewStatus,
      body.includeMentions ?? false,
    );
  }

  @Post('publish')
  publish(
    @Param('platformId') platformId: string,
    @Body() body: { publishedBy?: string },
  ) {
    return this.knowledge.publish(
      platformId,
      body.publishedBy || 'agent-console',
    );
  }

  @Get('published')
  getPublished(@Param('platformId') platformId: string) {
    return this.knowledge.getPublished(platformId);
  }
}

function parseDocumentRole(raw?: string): KnowledgeDocumentRole {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'tech') return 'tech';
  return 'requirement';
}
