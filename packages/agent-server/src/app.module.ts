import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { join } from 'node:path';
import { DatabaseModule } from './database/database.module';
import { HealthModule } from './health/health.module';
import { GovernanceModule } from './governance/governance.module';
import { KnowledgeModule } from './knowledge/knowledge.module';
import { KvModule } from './kv/kv.module';
import { RuntimeModule } from './runtime/runtime.module';

/** 应用根模块：配置 / 数据库 / KV / 健康检查 / 治理 / 知识库 / 运行时 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: [
        join(process.cwd(), '../../.env'),
        join(process.cwd(), '.env'),
        '.env',
      ],
    }),
    DatabaseModule,
    KvModule,
    HealthModule,
    GovernanceModule,
    KnowledgeModule,
    RuntimeModule,
  ],
})
export class AppModule {}
