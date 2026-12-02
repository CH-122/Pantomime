import {
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import type {
  CreatePlatformInput,
  UpdatePlatformInput,
} from '@pantomime/agent-protocol';
import { PlatformsService } from './platforms.service';

@Controller('v1/platforms')
export class PlatformsController {
  constructor(private readonly platforms: PlatformsService) {}

  @Get()
  list() {
    return this.platforms.list();
  }

  @Get(':platformId/meta')
  async getMeta(@Param('platformId') platformId: string) {
    const row = await this.platforms.get(platformId);
    if (!row) throw new NotFoundException(`平台 ${platformId} 不存在`);
    return row;
  }

  @Post()
  create(@Body() body: CreatePlatformInput) {
    return this.platforms.create(body);
  }

  @Put(':platformId')
  update(
    @Param('platformId') platformId: string,
    @Body() body: UpdatePlatformInput,
  ) {
    return this.platforms.update(platformId, body);
  }

  @Delete(':platformId')
  async remove(@Param('platformId') platformId: string) {
    await this.platforms.remove(platformId);
    return { ok: true };
  }
}
