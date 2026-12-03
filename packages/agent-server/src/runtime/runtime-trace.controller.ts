import { Controller, Get, Param, Query } from '@nestjs/common';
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

  @Get(':turnId')
  get(
    @Param('platformId') platformId: string,
    @Param('turnId') turnId: string,
  ) {
    return this.traces.getTurn(platformId, turnId);
  }
}
