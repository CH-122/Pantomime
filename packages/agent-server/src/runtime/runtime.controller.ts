import {
  BadRequestException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type {
  ChatRequest,
  ChatResponse,
  LoopCheckpoint,
} from '@pantomime/agent-protocol';
import type { Response } from 'express';
import { ManifestService } from '../governance/manifest.service';
import { RuntimeService } from './runtime.service';
import { SessionCheckpointService } from './session-checkpoint.service';
import { StreamChatService } from './stream-chat.service';

/** 运行时 Chat：默认 Vercel AI SDK UI Message Stream；/sync 保留 JSON */
@Controller('v1')
export class RuntimeController {
  constructor(
    private readonly manifests: ManifestService,
    private readonly runtime: RuntimeService,
    private readonly streamChat: StreamChatService,
    private readonly checkpoints: SessionCheckpointService,
  ) {}

  @Get('runtime/status')
  status() {
    return {
      llmEnabled: this.runtime.llmEnabled(),
      mode: this.runtime.llmEnabled() ? 'llm+rules-fallback' : 'rules-only',
      chatProtocol: 'vercel-ai-ui-message-stream/v1',
      syncPath: '/v1/chat/sync',
    };
  }

  /** Vercel AI SDK UI Message Stream（SSE） */
  @Post('chat')
  async chat(@Body() body: ChatRequest, @Res() res: Response): Promise<void> {
    await this.streamChat.pipeChat(body, res);
  }

  /** 兼容旧客户端 / 冒烟：一次性 JSON */
  @Post('chat/sync')
  async chatSync(@Body() body: ChatRequest): Promise<ChatResponse> {
    const published = await this.manifests.getPublished(body.platformId);
    return this.runtime.chat(body, published);
  }

  /** 跨页/跨域闭环存档 */
  @Put('sessions/:sessionId/checkpoint')
  async putCheckpoint(
    @Param('sessionId') sessionId: string,
    @Body() body: LoopCheckpoint,
  ): Promise<LoopCheckpoint> {
    if (!body || body.v !== 1) {
      throw new BadRequestException('invalid checkpoint');
    }
    if (!body.platformId || typeof body.platformId !== 'string') {
      throw new BadRequestException('platformId required');
    }
    if (body.status !== 'running' && body.status !== 'idle') {
      throw new BadRequestException('status must be running|idle');
    }
    // running 必须有目标；idle（终止/新对话）允许空 goal
    if (body.status === 'running') {
      if (!body.goal || typeof body.goal !== 'string' || !body.goal.trim()) {
        throw new BadRequestException('goal required');
      }
    } else if (body.goal != null && typeof body.goal !== 'string') {
      throw new BadRequestException('goal must be string');
    }
    return this.checkpoints.put(sessionId, {
      ...body,
      goal: typeof body.goal === 'string' ? body.goal : '',
      sessionId,
    });
  }

  @Get('sessions/:sessionId/checkpoint')
  async getCheckpoint(
    @Param('sessionId') sessionId: string,
    @Query('platformId') platformId?: string,
  ): Promise<LoopCheckpoint> {
    if (!platformId) {
      throw new BadRequestException('platformId query required');
    }
    const cp = await this.checkpoints.get(sessionId, platformId);
    if (!cp) {
      throw new NotFoundException('checkpoint not found');
    }
    return cp;
  }
}
