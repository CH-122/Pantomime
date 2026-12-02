import {
  Column,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type {
  KnowledgeFeatureGraph,
  KnowledgePageMention,
} from '@pantomime/agent-protocol';

@Entity({ name: 'knowledge_graph_drafts' })
export class KnowledgeGraphDraftEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128, unique: true })
  platformId!: string;

  @Column({ type: 'jsonb' })
  graph!: KnowledgeFeatureGraph;

  @Column({ type: 'jsonb', default: [] })
  pageMentions!: KnowledgePageMention[];

  @Column({ type: 'jsonb', default: [] })
  sourceDocumentIds!: string[];

  @Column({ type: 'jsonb', default: [] })
  chunkIds!: string[];

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
