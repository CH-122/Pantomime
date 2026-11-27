import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DraftEntity } from '../governance/entities/draft.entity';
import { PublishedManifestEntity } from '../governance/entities/published-manifest.entity';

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
          entities: [DraftEntity, PublishedManifestEntity],
          synchronize: syncFlag === 'true' || syncFlag === '1',
        };
      },
    }),
  ],
})
export class DatabaseModule {}
