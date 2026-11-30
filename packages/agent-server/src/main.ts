import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  const port = Number(process.env.PORT ?? 8787);
  await app.listen(port);
  const llmOn = Boolean(process.env.OPENAI_API_KEY?.trim());
  console.log(`agent-server 已监听端口 :${port}`);
  console.log(
    llmOn
      ? `智能体决策：OpenAI 已启用（model=${process.env.OPENAI_MODEL || 'gpt-4o-mini'}）`
      : '智能体决策：未配置 OPENAI_API_KEY，当前仅规则引擎（稍后可填 key 后重启）',
  );
}

void bootstrap();
