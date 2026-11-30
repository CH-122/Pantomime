import { Body, Controller, Get, Post, Res } from '@nestjs/common';
import type { ChatRequest, ChatResponse } from '@pantomime/agent-protocol';
import type { Response } from 'express';
import { ManifestService } from '../governance/manifest.service';
import { RuntimeService } from './runtime.service';
import { StreamChatService } from './stream-chat.service';

/** 运行时 Chat：默认 Vercel AI SDK UI Message Stream；/sync 保留 JSON */
@Controller('v1')
export class RuntimeController {
  constructor(
    private readonly manifests: ManifestService,
    private readonly runtime: RuntimeService,
    private readonly streamChat: StreamChatService,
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
}
