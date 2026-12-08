import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getRuntimeTraceStore } from '../runtime/runtime-trace.context';
import { RuntimeTraceService } from '../runtime/runtime-trace.service';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface OpenAiChatResult {
  content: string;
  model: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

/** 兼容 OpenAI / 同协议代理的 Chat Completions 客户端 */
@Injectable()
export class OpenAiClient {
  private readonly logger = new Logger(OpenAiClient.name);

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly traces?: RuntimeTraceService,
  ) {}

  isConfigured(): boolean {
    const key = this.config.get<string>('OPENAI_API_KEY')?.trim();
    return Boolean(key);
  }

  getModel(): string {
    return this.config.get<string>('OPENAI_MODEL')?.trim() || 'gpt-4o-mini';
  }

  private getBaseUrl(): string {
    const raw =
      this.config.get<string>('OPENAI_BASE_URL')?.trim() ||
      'https://api.openai.com/v1';
    return raw.replace(/\/$/, '');
  }

  private getApiKey(): string {
    return this.config.get<string>('OPENAI_API_KEY')?.trim() || '';
  }

  private getTimeoutMs(): number {
    const n = Number(this.config.get<string>('OPENAI_TIMEOUT_MS') ?? 30000);
    return Number.isFinite(n) && n > 0 ? n : 30000;
  }

  /** 默认开；部分代理不支持 response_format，可设 OPENAI_JSON_MODE=false */
  private preferJsonMode(): boolean {
    const raw = this.config.get<string>('OPENAI_JSON_MODE');
    if (raw === undefined || raw === '') return true;
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase());
  }

  async chat(
    messages: ChatMessage[],
    options?: {
      temperature?: number;
      json?: boolean;
      /** 轨迹用途标签；默认 chat_completions */
      purpose?: string;
    },
  ): Promise<OpenAiChatResult> {
    if (!this.isConfigured()) {
      throw new Error('未配置 OPENAI_API_KEY');
    }

    const wantJson = options?.json !== false && this.preferJsonMode();
    const purpose = options?.purpose ?? 'chat_completions';
    const started = Date.now();
    try {
      const result = await this.request(messages, {
        temperature: options?.temperature ?? 0.2,
        json: wantJson,
      });
      await this.traceLlm({
        purpose,
        messages,
        result,
        temperature: options?.temperature ?? 0.2,
        json: wantJson,
        durationMs: Date.now() - started,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 代理不支持 json_object 时自动降级再试一次
      if (wantJson && /response_format|json_object|invalid/i.test(msg)) {
        this.logger.warn(`JSON mode 不被支持，降级重试：${msg}`);
        const result = await this.request(messages, {
          temperature: options?.temperature ?? 0.2,
          json: false,
        });
        await this.traceLlm({
          purpose: `${purpose}/json_fallback`,
          messages,
          result,
          temperature: options?.temperature ?? 0.2,
          json: false,
          durationMs: Date.now() - started,
        });
        return result;
      }
      await this.traceLlm({
        purpose,
        messages,
        temperature: options?.temperature ?? 0.2,
        json: wantJson,
        durationMs: Date.now() - started,
        error: msg,
      });
      throw err;
    }
  }

  private async traceLlm(params: {
    purpose: string;
    messages: ChatMessage[];
    result?: OpenAiChatResult;
    temperature: number;
    json: boolean;
    durationMs: number;
    error?: string;
  }): Promise<void> {
    if (!this.traces || !getRuntimeTraceStore()) return;
    await this.traces.recordLlmCall({
      purpose: params.purpose,
      model: params.result?.model ?? this.getModel(),
      messages: params.messages,
      response: params.result?.content,
      temperature: params.temperature,
      json: params.json,
      usage: params.result?.usage,
      durationMs: params.durationMs,
      error: params.error,
    });
  }

  private async request(
    messages: ChatMessage[],
    options: { temperature: number; json: boolean },
  ): Promise<OpenAiChatResult> {
    const body: Record<string, unknown> = {
      model: this.getModel(),
      messages,
      temperature: options.temperature,
    };
    if (options.json) {
      body.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.getTimeoutMs());

    try {
      const url = `${this.getBaseUrl()}/chat/completions`;
      this.logger.debug(
        `OpenAI POST ${url} model=${this.getModel()} json=${options.json}`,
      );

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.getApiKey()}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }

      if (!res.ok) {
        const detail =
          typeof data === 'object' &&
          data &&
          'error' in data &&
          typeof (data as { error?: { message?: string } }).error?.message ===
            'string'
            ? (data as { error: { message: string } }).error.message
            : text || res.statusText;
        throw new Error(`OpenAI 请求失败 ${res.status}: ${detail}`);
      }

      const choice = (
        data as {
          choices?: Array<{ message?: { content?: string } }>;
          model?: string;
          usage?: OpenAiChatResult['usage'];
        }
      )?.choices?.[0]?.message?.content;

      if (!choice || typeof choice !== 'string') {
        throw new Error('OpenAI 返回空内容');
      }

      return {
        content: choice,
        model: (data as { model?: string }).model || this.getModel(),
        usage: (data as { usage?: OpenAiChatResult['usage'] }).usage,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        this.logger.warn('OpenAI 请求超时');
        throw new Error(`OpenAI 请求超时（${this.getTimeoutMs()}ms）`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}
