import { Module } from '@nestjs/common';
import { GovernanceModule } from '../governance/governance.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { LlmModule } from '../llm/llm.module';
import { ChatOrchestrator } from './chat-orchestrator.service';
import { RuntimeController } from './runtime.controller';
import { RuntimeService } from './runtime.service';
import { RuntimeTraceModule } from './runtime-trace.module';
import { SessionCheckpointService } from './session-checkpoint.service';
import { StreamChatService } from './stream-chat.service';

/** 运行时模块：共享 Chat 编排 + sync JSON / stream SSE */
@Module({
  imports: [
    GovernanceModule,
    KnowledgeModule,
    LlmModule,
    RuntimeTraceModule,
  ],
  controllers: [RuntimeController],
  providers: [
    ChatOrchestrator,
    RuntimeService,
    StreamChatService,
    SessionCheckpointService,
  ],
})
export class RuntimeModule {}
