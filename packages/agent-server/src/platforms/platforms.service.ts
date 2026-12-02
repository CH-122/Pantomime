import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type {
  ConnectedPlatform,
  CreatePlatformInput,
  UpdatePlatformInput,
} from '@pantomime/agent-protocol';
import { PlatformEntity } from './entities/platform.entity';

const ID_RE = /^[a-z][a-z0-9_-]{0,127}$/;

@Injectable()
export class PlatformsService {
  constructor(
    @InjectRepository(PlatformEntity)
    private readonly platforms: Repository<PlatformEntity>,
  ) {}

  async list(): Promise<ConnectedPlatform[]> {
    const rows = await this.platforms.find({
      order: { updatedAt: 'DESC' },
    });
    return rows.map((r) => this.toDto(r));
  }

  async get(id: string): Promise<ConnectedPlatform | null> {
    const row = await this.platforms.findOne({ where: { id } });
    return row ? this.toDto(row) : null;
  }

  async create(input: CreatePlatformInput): Promise<ConnectedPlatform> {
    const id = String(input.id || '')
      .trim()
      .toLowerCase();
    const name = String(input.name || '').trim();
    if (!ID_RE.test(id)) {
      throw new BadRequestException(
        'platformId 须为小写字母开头，仅含 a-z / 0-9 / _ / -，最长 128',
      );
    }
    if (!name) {
      throw new BadRequestException('名称不能为空');
    }

    const exists = await this.platforms.exist({ where: { id } });
    if (exists) {
      throw new ConflictException(`平台 ${id} 已存在`);
    }

    const entity = this.platforms.create({
      id,
      name,
      baseUrl: normalizeOptional(input.baseUrl),
      description: normalizeOptional(input.description),
    });
    const saved = await this.platforms.save(entity);
    return this.toDto(saved);
  }

  async update(
    id: string,
    input: UpdatePlatformInput,
  ): Promise<ConnectedPlatform> {
    const row = await this.platforms.findOne({ where: { id } });
    if (!row) throw new NotFoundException(`平台 ${id} 不存在`);

    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) throw new BadRequestException('名称不能为空');
      row.name = name;
    }
    if (input.baseUrl !== undefined) {
      row.baseUrl =
        input.baseUrl === null ? null : normalizeOptional(input.baseUrl);
    }
    if (input.description !== undefined) {
      row.description =
        input.description === null
          ? null
          : normalizeOptional(input.description);
    }

    const saved = await this.platforms.save(row);
    return this.toDto(saved);
  }

  async remove(id: string): Promise<void> {
    const result = await this.platforms.delete({ id });
    if (!result.affected) {
      throw new NotFoundException(`平台 ${id} 不存在`);
    }
  }

  private toDto(row: PlatformEntity): ConnectedPlatform {
    return {
      id: row.id,
      name: row.name,
      baseUrl: row.baseUrl ?? undefined,
      description: row.description ?? undefined,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}

function normalizeOptional(value: string | undefined | null): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed ? trimmed : null;
}
