import { Module } from '@nestjs/common';
import { AiSdkProvider } from './ai-sdk.provider';
import { LlmService } from './llm.service';
import { OpenAiClient } from './openai.client';

@Module({
  providers: [OpenAiClient, LlmService, AiSdkProvider],
  exports: [LlmService, OpenAiClient, AiSdkProvider],
})
export class LlmModule {}
