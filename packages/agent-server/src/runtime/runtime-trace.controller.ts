import { Controller, Delete, Get, Param, Query } from '@nestjs/common';
import { RuntimeTraceService } from './runtime-trace.service';

@Controller('v1/platforms/:platformId/runtime/traces')
export class RuntimeTraceController {
  constructor(private readonly traces: RuntimeTraceService) {}

  @Get()
  list(
    @Param('platformId') platformId: string,
    @Query('sessionId') sessionId?: string,
    @Query('limit') limitRaw?: string,
    @Query('offset') offsetRaw?: string,
  ) {
    const limit = limitRaw ? Number(limitRaw) : undefined;
    const offset = offsetRaw ? Number(offsetRaw) : undefined;
    return this.traces.listTurns({
      platformId,
      sessionId,
      limit: Number.isFinite(limit) ? limit : undefined,
      offset: Number.isFinite(offset) ? offset : undefined,
    });
  }

  /** 清空运行日志：有 sessionId 只清该会话，否则清本平台全部 */
  @Delete()
  clear(
    @Param('platformId') platformId: string,
    @Query('sessionId') sessionId?: string,
  ) {
    return this.traces.clearTurns({ platformId, sessionId });
  }

  /** id = taskId，或无 taskId 时的 turn.id */
  @Get(':turnId')
  get(
    @Param('platformId') platformId: string,
    @Param('turnId') turnId: string,
  ) {
    return this.traces.getTurn(platformId, turnId);
  }
}
