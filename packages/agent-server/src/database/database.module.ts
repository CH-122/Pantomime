import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DraftEntity } from '../governance/entities/draft.entity';
import { PublishedManifestEntity } from '../governance/entities/published-manifest.entity';
import { KnowledgeDocumentEntity } from '../knowledge/entities/knowledge-document.entity';
import { KnowledgeChunkEntity } from '../knowledge/entities/knowledge-chunk.entity';
import { KnowledgeJobEntity } from '../knowledge/entities/knowledge-job.entity';
import { KnowledgeGraphDraftEntity } from '../knowledge/entities/knowledge-graph-draft.entity';
import { KnowledgePublishedEntity } from '../knowledge/entities/knowledge-published.entity';
import { PlatformEntity } from '../platforms/entities/platform.entity';
import { RuntimeChatEventEntity } from '../runtime/entities/runtime-chat-event.entity';
import { RuntimeChatTurnEntity } from '../runtime/entities/runtime-chat-turn.entity';

/**
 * TypeORM + PostgreSQL。
 * 表结构以 db/init/*.sql 为准；默认不 synchronize。
 * 本地临时自动建表可设 TYPEORM_SYNC=true。
 */
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const url = config.get<string>('DATABASE_URL');
        if (!url) {
          throw new Error('必须配置 DATABASE_URL');
        }
        const syncFlag = (config.get<string>('TYPEORM_SYNC') ?? 'false')
          .toLowerCase()
          .trim();
        return {
          type: 'postgres' as const,
          url,
          entities: [
            DraftEntity,
            PublishedManifestEntity,
            KnowledgeDocumentEntity,
            KnowledgeChunkEntity,
            KnowledgeJobEntity,
            KnowledgeGraphDraftEntity,
            KnowledgePublishedEntity,
            PlatformEntity,
            RuntimeChatTurnEntity,
            RuntimeChatEventEntity,
          ],
          synchronize: syncFlag === 'true' || syncFlag === '1',
        };
      },
    }),
  ],
})
export class DatabaseModule {}
