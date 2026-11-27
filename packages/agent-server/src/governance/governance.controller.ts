import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import type { FullDraft } from '@athena/agent-protocol';
import { ManifestService } from './manifest.service';

interface PublishBody {
  publishedBy?: string;
}

/** 治理域：草稿 CRUD 与发布 */
@Controller('v1/platforms/:platformId')
export class GovernanceController {
  constructor(private readonly manifests: ManifestService) {}

  @Post('drafts')
  async createDraft(
    @Param('platformId') platformId: string,
    @Body() body: FullDraft,
  ) {
    const draft: FullDraft = { ...body, platformId };
    await this.manifests.saveDraft(draft);
    return { ok: true, draftId: draft.draftId };
  }

  @Put('drafts/:draftId')
  async putDraft(
    @Param('platformId') platformId: string,
    @Param('draftId') draftId: string,
    @Body() body: FullDraft,
  ) {
    const draft: FullDraft = { ...body, platformId, draftId };
    await this.manifests.saveDraft(draft);
    return { ok: true, draftId };
  }

  @Get('drafts')
  async listDrafts(@Param('platformId') platformId: string) {
    return this.manifests.listDrafts(platformId);
  }

  @Get('drafts/:draftId')
  async getDraft(
    @Param('platformId') platformId: string,
    @Param('draftId') draftId: string,
  ) {
    const draft = await this.manifests.getDraft(platformId, draftId);
    if (!draft) {
      throw new NotFoundException(`未找到草稿 ${draftId}`);
    }
    return draft;
  }

  @Post('drafts/:draftId/publish')
  async publish(
    @Param('platformId') platformId: string,
    @Param('draftId') draftId: string,
    @Body() body: PublishBody,
  ) {
    return this.manifests.publish(
      platformId,
      draftId,
      body.publishedBy ?? 'system',
    );
  }

  @Get('published')
  async getPublished(@Param('platformId') platformId: string) {
    const published = await this.manifests.getPublished(platformId);
    if (!published) {
      throw new NotFoundException(`平台 ${platformId} 尚无已发布 Manifest`);
    }
    return published;
  }
}
