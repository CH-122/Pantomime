import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { ManifestFeature } from '@pantomime/agent-protocol';

/** 已发布 Manifest 历史表；运行时只读最新版本 */
@Entity({ name: 'published_manifests' })
@Index(['platformId', 'version'], { unique: true })
export class PublishedManifestEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'varchar', length: 64 })
  version!: string;

  @Column({ type: 'int' })
  versionNumber!: number;

  @Column({ type: 'timestamptz' })
  publishedAt!: Date;

  @Column({ type: 'varchar', length: 256 })
  publishedBy!: string;

  @Column({ type: 'varchar', length: 128, nullable: true })
  basedOnScanId!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  basedOnPatchId!: string | null;

  @Column({ type: 'jsonb' })
  features!: ManifestFeature[];

  @CreateDateColumn({ type: 'timestamptz' })
  insertedAt!: Date;
}
