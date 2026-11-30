import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  FullDraft,
  ManifestFeature,
  PublishedManifest,
} from '@pantomime/agent-protocol';
import { DraftEntity } from './entities/draft.entity';
import { PublishedManifestEntity } from './entities/published-manifest.entity';

/** Manifest 草稿与已发布版本的持久化服务 */
@Injectable()
export class ManifestService {
  constructor(
    @InjectRepository(DraftEntity)
    private readonly drafts: Repository<DraftEntity>,
    @InjectRepository(PublishedManifestEntity)
    private readonly published: Repository<PublishedManifestEntity>,
  ) {}

  /** 取某平台最新已发布 Manifest */
  async getPublished(platformId: string): Promise<PublishedManifest | null> {
    const rows = await this.published.find({
      where: { platformId },
      order: { versionNumber: 'DESC' },
      take: 1,
    });
    const row = rows[0];
    return row ? this.toPublished(row) : null;
  }

  /** 新建或覆盖保存草稿 */
  async saveDraft(draft: FullDraft): Promise<void> {
    if (!draft.platformId || !draft.draftId) {
      throw new BadRequestException('platformId 与 draftId 为必填项');
    }

    const existing = await this.drafts.findOne({
      where: { platformId: draft.platformId, draftId: draft.draftId },
    });

    if (existing) {
      existing.scanId = draft.scanId;
      existing.createdAt = new Date(draft.createdAt);
      existing.features = draft.features;
      existing.artifacts = draft.artifacts ?? null;
      await this.drafts.save(existing);
      return;
    }

    const entity = this.drafts.create({
      platformId: draft.platformId,
      draftId: draft.draftId,
      scanId: draft.scanId,
      createdAt: new Date(draft.createdAt),
      features: draft.features,
      artifacts: draft.artifacts ?? null,
    });
    await this.drafts.save(entity);
  }

  async getDraft(
    platformId: string,
    draftId: string,
  ): Promise<FullDraft | null> {
    const row = await this.drafts.findOne({ where: { platformId, draftId } });
    return row ? this.toDraft(row) : null;
  }

  async listDrafts(platformId: string): Promise<FullDraft[]> {
    const rows = await this.drafts.find({
      where: { platformId },
      order: { createdAt: 'DESC' },
    });
    return rows.map((row) => this.toDraft(row));
  }

  /**
   * 发布草稿：仅包含 enabled=true 的 feature；版本号自增。
   * 本期不同步知识图谱。
   */
  async publish(
    platformId: string,
    draftId: string,
    publishedBy: string,
  ): Promise<PublishedManifest> {
    const draft = await this.drafts.findOne({
      where: { platformId, draftId },
    });
    if (!draft) {
      throw new NotFoundException(
        `平台 ${platformId} 下未找到草稿 ${draftId}`,
      );
    }

    const enabledFeatures = draft.features.filter((f) => f.enabled);
    if (enabledFeatures.length === 0) {
      throw new BadRequestException('没有可发布的启用能力（enabled=true）');
    }

    const latestRows = await this.published.find({
      where: { platformId },
      order: { versionNumber: 'DESC' },
      take: 1,
    });
    const nextVersion = (latestRows[0]?.versionNumber ?? 0) + 1;
    const publishedAt = new Date();

    const entity = this.published.create({
      platformId,
      version: String(nextVersion),
      versionNumber: nextVersion,
      publishedAt,
      publishedBy,
      basedOnScanId: draft.scanId,
      basedOnPatchId: null,
      features: enabledFeatures,
    });
    await this.published.save(entity);
    return this.toPublished(entity);
  }

  /**
   * 本地调试：直接覆盖最新已发布 Manifest（不升版本号）。
   * 无已发布记录时创建 v1。
   */
  async upsertPublished(
    platformId: string,
    features: ManifestFeature[],
    publishedBy: string,
  ): Promise<PublishedManifest> {
    const enabledFeatures = features.filter((f) => f.enabled);
    if (enabledFeatures.length === 0) {
      throw new BadRequestException('没有可保存的启用能力（enabled=true）');
    }

    const latestRows = await this.published.find({
      where: { platformId },
      order: { versionNumber: 'DESC' },
      take: 1,
    });
    const latest = latestRows[0];
    const now = new Date();

    if (latest) {
      latest.features = enabledFeatures;
      latest.publishedAt = now;
      latest.publishedBy = publishedBy;
      await this.published.save(latest);
      return this.toPublished(latest);
    }

    const entity = this.published.create({
      platformId,
      version: '1',
      versionNumber: 1,
      publishedAt: now,
      publishedBy,
      basedOnScanId: null,
      basedOnPatchId: null,
      features: enabledFeatures,
    });
    await this.published.save(entity);
    return this.toPublished(entity);
  }

  /** 保存草稿并立即发布（本地一键） */
  async saveAndPublish(
    draft: FullDraft,
    publishedBy: string,
  ): Promise<PublishedManifest> {
    await this.saveDraft(draft);
    return this.publish(draft.platformId, draft.draftId, publishedBy);
  }

  private toDraft(row: DraftEntity): FullDraft {
    return {
      platformId: row.platformId,
      draftId: row.draftId,
      scanId: row.scanId,
      createdAt: row.createdAt.toISOString(),
      features: row.features,
      artifacts: row.artifacts ?? undefined,
    };
  }

  private toPublished(row: PublishedManifestEntity): PublishedManifest {
    return {
      platformId: row.platformId,
      version: row.version,
      publishedAt: row.publishedAt.toISOString(),
      publishedBy: row.publishedBy,
      basedOnScanId: row.basedOnScanId ?? undefined,
      basedOnPatchId: row.basedOnPatchId ?? undefined,
      features: row.features,
    };
  }
}
