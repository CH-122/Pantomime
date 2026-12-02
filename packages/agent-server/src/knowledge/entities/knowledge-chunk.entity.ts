import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

@Entity({ name: 'knowledge_chunks' })
@Index(['platformId'])
@Index(['documentId'])
export class KnowledgeChunkEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'uuid' })
  documentId!: string;

  @Column({ type: 'jsonb', default: [] })
  headingPath!: string[];

  @Column({ type: 'text' })
  text!: string;

  @Column({ type: 'int', default: 0 })
  order!: number;

  @CreateDateColumn({ type: 'timestamptz' })
  insertedAt!: Date;
}
