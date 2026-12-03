import {
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type {
  DocumentExtractImpact,
  KnowledgeDocumentMeta,
  KnowledgeDocumentRole,
} from '@pantomime/agent-protocol';

@Entity({ name: 'knowledge_documents' })
@Index(['platformId'])
export class KnowledgeDocumentEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'varchar', length: 512 })
  filename!: string;

  @Column({ type: 'varchar', length: 128 })
  mime!: string;

  @Column({ type: 'int' })
  sizeBytes!: number;

  @Column({ type: 'text' })
  storagePath!: string;

  @Column({ type: 'varchar', length: 32, default: 'product_doc' })
  sourceKind!: KnowledgeDocumentMeta['sourceKind'];

  @Column({ type: 'varchar', length: 16, default: 'requirement' })
  documentRole!: KnowledgeDocumentRole;

  @Column({ type: 'text', nullable: true })
  extractHint!: string | null;

  /** 上次成功抽取使用的角色；null 表示尚无成功抽取快照 */
  @Column({ type: 'varchar', length: 16, nullable: true })
  extractedDocumentRole!: KnowledgeDocumentRole | null;

  /** 上次成功抽取使用的提示词；null/空与当前 extractHint 比较时按空串 */
  @Column({ type: 'text', nullable: true })
  extractedExtractHint!: string | null;

  @Column({ type: 'varchar', length: 32, default: 'pending' })
  parseStatus!: KnowledgeDocumentMeta['parseStatus'];

  @Column({ type: 'text', nullable: true })
  parsedText!: string | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  /** 最近一次成功抽取贡献；null 表示尚无或已清空 */
  @Column({ type: 'jsonb', nullable: true })
  lastExtractImpact!: DocumentExtractImpact | null;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  uploadedAt!: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt!: Date;
}
