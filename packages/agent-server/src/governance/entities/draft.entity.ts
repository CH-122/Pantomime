import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { ManifestFeature, FullDraft } from '@pantomime/agent-protocol';

/** 草稿表：人工或扫描产生的待审核 Manifest */
@Entity({ name: 'drafts' })
@Index(['platformId', 'draftId'], { unique: true })
export class DraftEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'varchar', length: 128 })
  draftId!: string;

  @Column({ type: 'varchar', length: 128 })
  scanId!: string;

  @Column({ type: 'timestamptz' })
  createdAt!: Date;

  @Column({ type: 'jsonb' })
  features!: ManifestFeature[];

  @Column({ type: 'jsonb', nullable: true })
  artifacts!: FullDraft['artifacts'] | null;

  @CreateDateColumn({ type: 'timestamptz' })
  insertedAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
