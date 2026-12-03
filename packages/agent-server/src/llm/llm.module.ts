import { Module } from '@nestjs/common';
import { RuntimeTraceModule } from '../runtime/runtime-trace.module';
import { AiSdkProvider } from './ai-sdk.provider';
import { LlmService } from './llm.service';
import { OpenAiClient } from './openai.client';

@Module({
  imports: [RuntimeTraceModule],
  providers: [OpenAiClient, LlmService, AiSdkProvider],
  exports: [LlmService, OpenAiClient, AiSdkProvider],
})
export class LlmModule {}
