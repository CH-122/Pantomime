import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  if (!process.env.OPENAI_API_KEY?.trim()) {
    throw new Error(
      '必须配置 OPENAI_API_KEY：智能体决策依赖 LLM，已不再提供规则/剧本回退',
    );
  }
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  const port = Number(process.env.PORT ?? 8787);
  await app.listen(port);
  console.log(`agent-server 已监听端口 :${port}`);
  console.log(
    `智能体决策：OpenAI 已启用（model=${process.env.OPENAI_MODEL || 'gpt-4o-mini'}）`,
  );
}

void bootstrap();
