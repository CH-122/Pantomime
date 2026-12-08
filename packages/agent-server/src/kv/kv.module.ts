import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { KV_STORE, type KvStore } from './kv.types';
import { RedisKvStore } from './redis-kv.store';

const REDIS_CLIENT = Symbol('REDIS_CLIENT');

@Injectable()
class RedisLifecycle implements OnModuleDestroy {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async onModuleDestroy() {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}

async function createRedisClient(config: ConfigService): Promise<Redis> {
  const logger = new Logger('KvModule');
  const url = config.get<string>('REDIS_URL')?.trim();
  if (!url) {
    throw new Error(
      '必须配置 REDIS_URL（跨页 checkpoint / 对话摘要缓存依赖 Redis）',
    );
  }

  const redis = new Redis(url, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  try {
    await redis.connect();
    const pong = await redis.ping();
    if (pong !== 'PONG') {
      throw new Error(`unexpected ping: ${pong}`);
    }
    logger.log(`Redis 已连接：${maskRedisUrl(url)}`);
    return redis;
  } catch (err) {
    try {
      redis.disconnect();
    } catch {
      /* ignore */
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Redis 连接失败（REDIS_URL=${maskRedisUrl(url)}）：${detail}`,
    );
  }
}

function maskRedisUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return 'redis://***';
  }
}

@Global()
@Module({
  providers: [
    {
      provide: REDIS_CLIENT,
      inject: [ConfigService],
      useFactory: createRedisClient,
    },
    {
      provide: KV_STORE,
      inject: [REDIS_CLIENT],
      useFactory: (redis: Redis): KvStore => new RedisKvStore(redis),
    },
    RedisLifecycle,
  ],
  exports: [KV_STORE],
})
export class KvModule {}
