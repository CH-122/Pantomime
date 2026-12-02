import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type {
  KnowledgeJobStatus,
  KnowledgeJobType,
} from '@pantomime/agent-protocol';

@Entity({ name: 'knowledge_jobs' })
@Index(['platformId'])
export class KnowledgeJobEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'uuid', nullable: true })
  documentId!: string | null;

  @Column({ type: 'varchar', length: 32 })
  type!: KnowledgeJobType;

  @Column({ type: 'varchar', length: 32, default: 'queued' })
  status!: KnowledgeJobStatus;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
