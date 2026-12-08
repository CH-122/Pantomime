import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdir, writeFile, unlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

@Injectable()
export class KnowledgeStorageService {
  constructor(private readonly config: ConfigService) {}

  rootDir(): string {
    const configured = this.config.get<string>('KNOWLEDGE_UPLOAD_DIR')?.trim();
    return configured || join(process.cwd(), 'data', 'knowledge-uploads');
  }

  async saveUpload(
    platformId: string,
    originalName: string,
    buffer: Buffer,
  ): Promise<{ storagePath: string; absolutePath: string }> {
    const dir = join(this.rootDir(), platformId);
    await mkdir(dir, { recursive: true });
    const safe = originalName
      .replace(/[^\w.\u4e00-\u9fff-]+/g, '_')
      .slice(0, 120);
    const filename = `${Date.now()}-${randomUUID().slice(0, 8)}-${safe}`;
    const absolutePath = join(dir, filename);
    await writeFile(absolutePath, buffer);
    const storagePath = join(platformId, filename);
    return { storagePath, absolutePath };
  }

  resolveAbsolute(storagePath: string): string {
    return join(this.rootDir(), storagePath);
  }

  async readBytes(storagePath: string): Promise<Buffer> {
    return readFile(this.resolveAbsolute(storagePath));
  }

  async remove(storagePath: string): Promise<void> {
    try {
      await unlink(this.resolveAbsolute(storagePath));
    } catch {
      /* ignore missing */
    }
  }
}
