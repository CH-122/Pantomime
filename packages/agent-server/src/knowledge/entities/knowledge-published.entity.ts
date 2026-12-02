import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';
import type { PlatformKnowledgePackage } from '@pantomime/agent-protocol';

@Entity({ name: 'knowledge_graphs_published' })
@Index(['platformId', 'versionNumber'])
export class KnowledgePublishedEntity {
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

  @Column({ type: 'jsonb' })
  package!: PlatformKnowledgePackage;

  @CreateDateColumn({ type: 'timestamptz' })
  insertedAt!: Date;
}
