-- Pantomime 完整库表（终态快照，便于空库一次建全）
-- 过程增量脚本仍保留在 db/init/001～010；Compose 首次建库仍按 init 目录顺序执行。
-- 本文件不挂入 docker-entrypoint-initdb.d，避免与过程脚本重复执行。
-- 用法示例：psql "$DATABASE_URL" -f db/schema_complete.sql
-- 禁止外键；表间关联用普通字段 + 索引。Entity 须与终态对齐。
-- 能力剧本表 drafts / published_manifests 已移除。

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- 对接平台台账
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS platforms (
  id            varchar(128) PRIMARY KEY,
  name          varchar(256) NOT NULL,
  "baseUrl"     varchar(512) NULL,
  description   text NULL,
  "createdAt"   timestamptz NOT NULL DEFAULT now(),
  "updatedAt"   timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE platforms IS '对接宿主平台台账；id 即 platformId';
COMMENT ON COLUMN platforms.id IS 'platformId，创建后不可修改';

-- ---------------------------------------------------------------------------
-- 知识库：文档 / 分块 / 任务 / 草稿图 / 已发布知识包
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS knowledge_documents (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"            varchar(128) NOT NULL,
  filename                varchar(512) NOT NULL,
  mime                    varchar(128) NOT NULL,
  "sizeBytes"             int NOT NULL,
  "storagePath"           text NOT NULL,
  "sourceKind"            varchar(32) NOT NULL DEFAULT 'product_doc',
  "documentRole"          varchar(16) NULL DEFAULT 'requirement',
  "extractHint"           text NULL,
  "extractedDocumentRole" varchar(16) NULL,
  "extractedExtractHint"  text NULL,
  "parseStatus"           varchar(32) NOT NULL DEFAULT 'pending',
  "parsedText"            text NULL,
  error                   text NULL,
  "lastExtractImpact"     jsonb NULL,
  "uploadedAt"            timestamptz NOT NULL DEFAULT now(),
  "updatedAt"             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_platform
  ON knowledge_documents ("platformId");

COMMENT ON TABLE knowledge_documents IS '知识库上传文档元数据与解析文本';
COMMENT ON COLUMN knowledge_documents."documentRole" IS 'requirement | tech';
COMMENT ON COLUMN knowledge_documents."extractHint" IS '可选抽取提示词；空表示无';
COMMENT ON COLUMN knowledge_documents."extractedDocumentRole" IS '上次成功抽取使用的 documentRole';
COMMENT ON COLUMN knowledge_documents."extractedExtractHint" IS '上次成功抽取使用的 extractHint';
COMMENT ON COLUMN knowledge_documents."lastExtractImpact" IS '最近一次成功抽取的 DocumentExtractImpact JSON';

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  "documentId"    uuid NOT NULL,
  "headingPath"   jsonb NOT NULL DEFAULT '[]',
  text            text NOT NULL,
  "order"         int NOT NULL DEFAULT 0,
  "insertedAt"    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_platform
  ON knowledge_chunks ("platformId");
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_document
  ON knowledge_chunks ("documentId");

COMMENT ON TABLE knowledge_chunks IS '文档分块；删除文档时由业务层同步清理';

CREATE TABLE IF NOT EXISTS knowledge_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  "documentId"    uuid NULL,
  type            varchar(32) NOT NULL,
  status          varchar(32) NOT NULL DEFAULT 'queued',
  error           text NULL,
  "createdAt"     timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_jobs_platform
  ON knowledge_jobs ("platformId");

CREATE TABLE IF NOT EXISTS knowledge_graph_drafts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"        varchar(128) NOT NULL UNIQUE,
  graph               jsonb NOT NULL,
  "pageMentions"      jsonb NOT NULL DEFAULT '[]',
  "sourceDocumentIds" jsonb NOT NULL DEFAULT '[]',
  "chunkIds"          jsonb NOT NULL DEFAULT '[]',
  "updatedAt"         timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE knowledge_graph_drafts IS '每平台一份可编辑知识草稿';

CREATE TABLE IF NOT EXISTS knowledge_graphs_published (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"     varchar(128) NOT NULL,
  version          varchar(64) NOT NULL,
  "versionNumber"  int NOT NULL,
  "publishedAt"    timestamptz NOT NULL,
  "publishedBy"    varchar(256) NOT NULL,
  package          jsonb NOT NULL,
  "insertedAt"     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_knowledge_published_platform_version UNIQUE ("platformId", version)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_published_platform_version_number
  ON knowledge_graphs_published ("platformId", "versionNumber" DESC);

COMMENT ON TABLE knowledge_graphs_published IS '已发布 PlatformKnowledgePackage 版本历史';

-- ---------------------------------------------------------------------------
-- 运行时：Chat 轨迹（观测 / 排障）
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS runtime_chat_turns (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  "sessionId"     varchar(128) NOT NULL,
  "taskId"        varchar(128) NULL,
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

CREATE INDEX IF NOT EXISTS idx_runtime_chat_turns_platform_task
  ON runtime_chat_turns ("platformId", "taskId", "startedAt" DESC);

COMMENT ON TABLE runtime_chat_turns IS '一次 Chat 请求（sync/stream）的汇总行';
COMMENT ON COLUMN runtime_chat_turns."taskId" IS
  '同一任务目标（observe-act 闭环）共用；空则列表按单 turn 视为独立任务';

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
