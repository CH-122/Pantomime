import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type {
  KnowledgePriority,
  KnowledgeReviewStatus,
  KnowledgeGraphEdge,
} from '@pantomime/agent-protocol';
import { KnowledgeService } from './knowledge.service';

@Controller('v1/platforms/:platformId/knowledge')
export class KnowledgeController {
  constructor(private readonly knowledge: KnowledgeService) {}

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

  @Post('documents')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: Number(process.env.KNOWLEDGE_MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024) },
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
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('缺少 file 字段');
    }
    return this.knowledge.uploadDocument({
      platformId,
      filename: file.originalname || 'upload.bin',
      mime: file.mimetype || 'application/octet-stream',
      buffer: file.buffer,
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
