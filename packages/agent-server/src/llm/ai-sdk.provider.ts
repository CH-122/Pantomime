import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createOpenAI, type OpenAIProvider } from '@ai-sdk/openai';

/** Vercel AI SDK OpenAI 兼容 Provider（支持自定义 BASE_URL） */
@Injectable()
export class AiSdkProvider {
  private cached: OpenAIProvider | null = null;
  private cachedKey = '';

  constructor(private readonly config: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.config.get<string>('OPENAI_API_KEY')?.trim());
  }

  getModelId(): string {
    return this.config.get<string>('OPENAI_MODEL')?.trim() || 'gpt-4o-mini';
  }

  getProvider(): OpenAIProvider {
    const apiKey = this.config.get<string>('OPENAI_API_KEY')?.trim() || '';
    const baseURL = (
      this.config.get<string>('OPENAI_BASE_URL')?.trim() ||
      'https://api.openai.com/v1'
    ).replace(/\/$/, '');
    const cacheKey = `${apiKey}@@${baseURL}`;
    if (this.cached && this.cachedKey === cacheKey) return this.cached;

    this.cached = createOpenAI({
      apiKey,
      baseURL,
      name: 'pantomime-openai',
    });
    this.cachedKey = cacheKey;
    return this.cached;
  }

  /** 供 streamText 使用的语言模型 */
  languageModel(): ReturnType<OpenAIProvider> {
    return this.getProvider()(this.getModelId());
  }
}
