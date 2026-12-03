-- 平台知识库（文档 / 分块 / 任务 / 草稿图 / 已发布知识包）
-- 对应 packages/agent-server/src/knowledge/entities/*
-- 禁止外键：表间只用普通字段 + 索引，删除/一致性由业务层维护

CREATE TABLE IF NOT EXISTS knowledge_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  filename        varchar(512) NOT NULL,
  mime            varchar(128) NOT NULL,
  "sizeBytes"     int NOT NULL,
  "storagePath"   text NOT NULL,
  "sourceKind"    varchar(32) NOT NULL DEFAULT 'product_doc',
  -- requirement | tech；存量库需手动 ALTER 或临时 TYPEORM_SYNC
  "documentRole"  varchar(16) NULL DEFAULT 'requirement',
  -- 可选抽取提示词；空表示无
  "extractHint"   text NULL,
  -- 上次成功抽取时使用的角色/提示词快照（用于 needsReextract）
  "extractedDocumentRole" varchar(16) NULL,
  "extractedExtractHint"  text NULL,
  "parseStatus"   varchar(32) NOT NULL DEFAULT 'pending',
  "parsedText"    text NULL,
  error           text NULL,
  -- 最近一次成功抽取相对合并前草稿的贡献（DocumentExtractImpact JSON）
  "lastExtractImpact" jsonb NULL,
  "uploadedAt"    timestamptz NOT NULL DEFAULT now(),
  "updatedAt"     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_platform
  ON knowledge_documents ("platformId");

COMMENT ON TABLE knowledge_documents IS '知识库上传文档元数据与解析文本';

-- 存量库（按需执行）：
-- ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS "documentRole" varchar(16) NULL DEFAULT 'requirement';
-- ALTER TABLE knowledge_documents ADD COLUMN IF NOT EXISTS "extractHint" text NULL;
-- 抽取参数快照见 006_knowledge_extract_snapshot.sql

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL,
  -- 不使用外键；删除文档时由业务层同步清理 chunks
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

COMMENT ON TABLE knowledge_chunks IS '文档分块，供抽取 evidence 与未来问答';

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
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"    varchar(128) NOT NULL UNIQUE,
  graph           jsonb NOT NULL,
  "pageMentions"  jsonb NOT NULL DEFAULT '[]',
  "sourceDocumentIds" jsonb NOT NULL DEFAULT '[]',
  "chunkIds"      jsonb NOT NULL DEFAULT '[]',
  "updatedAt"     timestamptz NOT NULL DEFAULT now()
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
