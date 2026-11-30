import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import type { FullDraft, ManifestFeature } from '@pantomime/agent-protocol';
import { ManifestService } from './manifest.service';

interface PublishBody {
  publishedBy?: string;
}

interface UpsertPublishedBody {
  features: ManifestFeature[];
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

  /** 本地调试：直接覆盖最新已发布（不升版本） */
  @Put('published')
  async putPublished(
    @Param('platformId') platformId: string,
    @Body() body: UpsertPublishedBody,
  ) {
    return this.manifests.upsertPublished(
      platformId,
      body.features ?? [],
      body.publishedBy ?? 'local-edit',
    );
  }

  /** 保存草稿并发布（一键） */
  @Post('drafts/:draftId/save-and-publish')
  async saveAndPublish(
    @Param('platformId') platformId: string,
    @Param('draftId') draftId: string,
    @Body() body: FullDraft & PublishBody,
  ) {
    const draft: FullDraft = { ...body, platformId, draftId };
    return this.manifests.saveAndPublish(
      draft,
      body.publishedBy ?? 'mapping-console',
    );
  }
}
