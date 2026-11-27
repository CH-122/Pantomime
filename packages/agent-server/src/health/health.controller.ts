import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** 健康检查：进程存活 + 可选数据库探测 */
@Controller()
export class HealthController {
  constructor(private readonly dataSource: DataSource) {}

  @Get('health')
  async health() {
    let db = false;
    try {
      await this.dataSource.query('SELECT 1');
      db = true;
    } catch {
      db = false;
    }
    return { ok: true, db };
  }
}
