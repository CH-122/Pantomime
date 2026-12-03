import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LlmModule } from '../llm/llm.module';
import { PlatformsModule } from '../platforms/platforms.module';
import { KnowledgeDocumentEntity } from './entities/knowledge-document.entity';
import { KnowledgeChunkEntity } from './entities/knowledge-chunk.entity';
import { KnowledgeJobEntity } from './entities/knowledge-job.entity';
import { KnowledgeGraphDraftEntity } from './entities/knowledge-graph-draft.entity';
import { KnowledgePublishedEntity } from './entities/knowledge-published.entity';
import { KnowledgeStorageService } from './knowledge-storage.service';
import { KnowledgeParseService } from './knowledge-parse.service';
import { KnowledgeExtractService } from './knowledge-extract.service';
import { KnowledgePlanService } from './knowledge-plan.service';
import { KnowledgeService } from './knowledge.service';
import { KnowledgeController } from './knowledge.controller';

@Module({
  imports: [
    LlmModule,
    PlatformsModule,
    TypeOrmModule.forFeature([
      KnowledgeDocumentEntity,
      KnowledgeChunkEntity,
      KnowledgeJobEntity,
      KnowledgeGraphDraftEntity,
      KnowledgePublishedEntity,
    ]),
  ],
  controllers: [KnowledgeController],
  providers: [
    KnowledgeStorageService,
    KnowledgeParseService,
    KnowledgeExtractService,
    KnowledgePlanService,
    KnowledgeService,
  ],
  exports: [KnowledgeService, KnowledgePlanService],
})
export class KnowledgeModule {}
