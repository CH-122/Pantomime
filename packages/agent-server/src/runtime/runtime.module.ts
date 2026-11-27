import { Module } from '@nestjs/common';
import { GovernanceModule } from '../governance/governance.module';
import { RuntimeController } from './runtime.controller';

/** 运行时模块：Chat 编排（本期规则匹配，无 RAG/KG） */
@Module({
  imports: [GovernanceModule],
  controllers: [RuntimeController],
})
export class RuntimeModule {}
