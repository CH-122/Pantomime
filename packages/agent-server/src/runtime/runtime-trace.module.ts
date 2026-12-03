import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RuntimeChatEventEntity } from './entities/runtime-chat-event.entity';
import { RuntimeChatTurnEntity } from './entities/runtime-chat-turn.entity';
import { RuntimeTraceController } from './runtime-trace.controller';
import { RuntimeTraceService } from './runtime-trace.service';

/** Chat 轨迹落库；供 Runtime / Llm 共用，避免环依赖 */
@Module({
  imports: [
    TypeOrmModule.forFeature([RuntimeChatTurnEntity, RuntimeChatEventEntity]),
  ],
  controllers: [RuntimeTraceController],
  providers: [RuntimeTraceService],
  exports: [RuntimeTraceService],
})
export class RuntimeTraceModule {}
