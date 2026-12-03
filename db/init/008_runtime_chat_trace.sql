-- Runtime Chat 运行日志（观测 / 排障）
-- 对应 packages/agent-server/src/runtime/entities/runtime-chat-*.entity.ts
-- 禁止外键：turn / event 用普通字段 + 索引关联

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS runtime_chat_turns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  "sessionId"     varchar(128) NOT NULL,
  channel         varchar(16) NOT NULL DEFAULT 'sync',
  message         text NOT NULL DEFAULT '',
  engine          varchar(128) NULL,
  intent          varchar(64) NULL,
  "decisionType"  varchar(32) NULL,
  reply           text NULL,
  error           text NULL,
  "startedAt"     timestamptz NOT NULL DEFAULT now(),
  "finishedAt"    timestamptz NULL,
  "durationMs"    int NULL
);

CREATE INDEX IF NOT EXISTS idx_runtime_chat_turns_platform_started
  ON runtime_chat_turns ("platformId", "startedAt" DESC);

CREATE INDEX IF NOT EXISTS idx_runtime_chat_turns_session
  ON runtime_chat_turns ("sessionId", "startedAt" DESC);

COMMENT ON TABLE runtime_chat_turns IS '一次 Chat 请求（sync/stream）的汇总行；同任务多步用 taskId 关联（见 009）';

CREATE TABLE IF NOT EXISTS runtime_chat_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "turnId"        uuid NOT NULL,
  "platformId"    varchar(128) NOT NULL,
  seq             int NOT NULL,
  kind            varchar(32) NOT NULL,
  summary         varchar(512) NULL,
  payload         jsonb NOT NULL DEFAULT '{}',
  "createdAt"     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_runtime_chat_events_turn_seq
  ON runtime_chat_events ("turnId", seq);

CREATE INDEX IF NOT EXISTS idx_runtime_chat_events_platform_created
  ON runtime_chat_events ("platformId", "createdAt" DESC);

COMMENT ON TABLE runtime_chat_events IS 'Chat 轨迹事件：phase/intent/basis/snapshot/llm_call/decision/error';
COMMENT ON COLUMN runtime_chat_events.kind IS 'phase|intent|basis|snapshot|llm_call|decision|error|status';
COMMENT ON COLUMN runtime_chat_events.payload IS '详细载荷；超大字段可能带 truncated 标记';
