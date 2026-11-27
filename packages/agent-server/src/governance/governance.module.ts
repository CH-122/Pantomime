import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DraftEntity } from './entities/draft.entity';
import { PublishedManifestEntity } from './entities/published-manifest.entity';
import { ManifestService } from './manifest.service';
import { GovernanceController } from './governance.controller';

/** 治理域模块：草稿、发布 */
@Module({
  imports: [TypeOrmModule.forFeature([DraftEntity, PublishedManifestEntity])],
  controllers: [GovernanceController],
  providers: [ManifestService],
  exports: [ManifestService],
})
export class GovernanceModule {}
