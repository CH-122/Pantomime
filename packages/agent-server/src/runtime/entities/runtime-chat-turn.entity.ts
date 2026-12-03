import {
  Column,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

@Entity({ name: 'runtime_chat_turns' })
@Index(['platformId', 'startedAt'])
@Index(['sessionId', 'startedAt'])
@Index(['platformId', 'taskId', 'startedAt'])
export class RuntimeChatTurnEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', length: 128 })
  platformId!: string;

  @Column({ type: 'varchar', length: 128 })
  sessionId!: string;

  /** 同一任务目标多步共用；可空（旧数据 / 未带 taskId 的客户端） */
  @Column({ type: 'varchar', length: 128, nullable: true })
  taskId!: string | null;

  @Column({ type: 'varchar', length: 16, default: 'sync' })
  channel!: string;

  @Column({ type: 'text', default: '' })
  message!: string;

  @Column({ type: 'varchar', length: 128, nullable: true })
  engine!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  intent!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  decisionType!: string | null;

  @Column({ type: 'text', nullable: true })
  reply!: string | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ type: 'timestamptz' })
  startedAt!: Date;

  @Column({ type: 'timestamptz', nullable: true })
  finishedAt!: Date | null;

  @Column({ type: 'int', nullable: true })
  durationMs!: number | null;
}
