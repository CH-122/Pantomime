import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  const port = Number(process.env.PORT ?? 8787);
  await app.listen(port);
  console.log(`agent-server 已监听端口 :${port}`);
}

void bootstrap();
