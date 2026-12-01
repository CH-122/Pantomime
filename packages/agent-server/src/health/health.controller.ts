import { Controller, Get, Inject } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { KV_STORE, type KvStore } from '../kv/kv.types';

/** 健康检查：进程存活 + DB / Redis */
@Controller()
export class HealthController {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(KV_STORE) private readonly kv: KvStore,
  ) {}

  @Get('health')
  async health() {
    let db = false;
    try {
      await this.dataSource.query('SELECT 1');
      db = true;
    } catch {
      db = false;
    }

    const redis = (await this.kv.ping()) ? 'up' : 'down';
    return { ok: db && redis === 'up', db, redis };
  }
}
