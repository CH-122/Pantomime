import { Body, Controller, Post } from '@nestjs/common';
import type { ChatRequest, ChatResponse } from '@athena/agent-protocol';
import { ManifestService } from '../governance/manifest.service';
import { orchestrate } from './orchestrate';

/** 运行时 Chat：返回决策供 SDK 执行 */
@Controller('v1')
export class RuntimeController {
  constructor(private readonly manifests: ManifestService) {}

  @Post('chat')
  async chat(@Body() body: ChatRequest): Promise<ChatResponse> {
    const published = await this.manifests.getPublished(body.platformId);
    return orchestrate(body, published);
  }
}
