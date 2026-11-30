import { Module } from '@nestjs/common';
import { GovernanceModule } from '../governance/governance.module';
import { LlmModule } from '../llm/llm.module';
import { RuntimeController } from './runtime.controller';
import { RuntimeService } from './runtime.service';
import { SessionCheckpointService } from './session-checkpoint.service';
import { StreamChatService } from './stream-chat.service';

/** 运行时模块：Chat 编排（LLM 优先，规则兜底）+ AI SDK 流式 */
@Module({
  imports: [GovernanceModule, LlmModule],
  controllers: [RuntimeController],
  providers: [RuntimeService, StreamChatService, SessionCheckpointService],
})
export class RuntimeModule {}
