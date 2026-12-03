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
  GoalContinuationRequest,
  GoalContinuationResponse,
  LoopCheckpoint,
} from '@pantomime/agent-protocol';
import type { Response } from 'express';
import {
  CheckpointValidationError,
  sanitizeCheckpoint,
} from './checkpoint-validate';
import { RuntimeService } from './runtime.service';
import { SessionCheckpointService } from './session-checkpoint.service';
import { StreamChatService } from './stream-chat.service';

/** 运行时 Chat：默认 Vercel AI SDK UI Message Stream；/sync 保留 JSON */
@Controller('v1')
export class RuntimeController {
  constructor(
    private readonly runtime: RuntimeService,
    private readonly streamChat: StreamChatService,
    private readonly checkpoints: SessionCheckpointService,
  ) {}

  @Get('runtime/status')
  status() {
    return {
      llmEnabled: this.runtime.llmEnabled(),
      mode: 'llm-required',
      chatProtocol: 'vercel-ai-ui-message-stream/v1',
      syncPath: '/v1/chat/sync',
    };
  }

  /** Vercel AI SDK UI Message Stream（SSE） */
  @Post('chat')
  async chat(@Body() body: ChatRequest, @Res() res: Response): Promise<void> {
    await this.streamChat.pipeChat(body, res);
  }

  /** 兼容旧客户端 / 冒烟：一次性 JSON（语义与 /chat 共享编排） */
  @Post('chat/sync')
  async chatSync(@Body() body: ChatRequest): Promise<ChatResponse> {
    return this.runtime.chat(body);
  }

  /**
   * ask/追问停住后：判 continue | new_goal。
   * 有追问时也不默认用户在答追问。
   */
  @Post('chat/goal-continuation')
  async goalContinuation(
    @Body() body: GoalContinuationRequest,
  ): Promise<GoalContinuationResponse> {
    if (!body?.platformId?.trim() || !body?.sessionId?.trim()) {
      throw new BadRequestException('platformId / sessionId required');
    }
    if (!body?.message?.trim() || !body?.previousGoal?.trim()) {
      throw new BadRequestException('message / previousGoal required');
    }
    return this.runtime.classifyGoalContinuation(body);
  }

  /** 跨页/跨域闭环存档 */
  @Put('sessions/:sessionId/checkpoint')
  async putCheckpoint(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
  ): Promise<LoopCheckpoint> {
    let sanitized: LoopCheckpoint;
    try {
      sanitized = sanitizeCheckpoint(sessionId, body);
    } catch (err) {
      const msg =
        err instanceof CheckpointValidationError
          ? err.message
          : 'invalid checkpoint';
      throw new BadRequestException(msg);
    }
    return this.checkpoints.put(sessionId, sanitized);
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
