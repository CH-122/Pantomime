-- 初始化库表（仅在 Postgres 数据卷首次创建时执行）
-- 对应 Entity：drafts / published_manifests
-- 若需重建：docker compose down -v && docker compose up -d

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 草稿：人工或扫描产生的待审核 Manifest
CREATE TABLE IF NOT EXISTS drafts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"  varchar(128) NOT NULL,
  "draftId"     varchar(128) NOT NULL,
  "scanId"      varchar(128) NOT NULL,
  "createdAt"   timestamptz NOT NULL,
  features      jsonb NOT NULL,
  artifacts     jsonb NULL,
  "insertedAt"  timestamptz NOT NULL DEFAULT now(),
  "updatedAt"   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_drafts_platform_draft UNIQUE ("platformId", "draftId")
);

CREATE INDEX IF NOT EXISTS idx_drafts_platform_id ON drafts ("platformId");

COMMENT ON TABLE drafts IS '治理域草稿 Manifest';
COMMENT ON COLUMN drafts.features IS 'ManifestFeature[] JSON';
COMMENT ON COLUMN drafts.artifacts IS '可选扫描产物引用';

-- 已发布 Manifest 历史；运行时读取最新 versionNumber
CREATE TABLE IF NOT EXISTS published_manifests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "platformId"     varchar(128) NOT NULL,
  version          varchar(64) NOT NULL,
  "versionNumber"  int NOT NULL,
  "publishedAt"    timestamptz NOT NULL,
  "publishedBy"    varchar(256) NOT NULL,
  "basedOnScanId"  varchar(128) NULL,
  "basedOnPatchId" varchar(128) NULL,
  features         jsonb NOT NULL,
  "insertedAt"     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_published_platform_version UNIQUE ("platformId", version)
);

CREATE INDEX IF NOT EXISTS idx_published_platform_version_number
  ON published_manifests ("platformId", "versionNumber" DESC);

COMMENT ON TABLE published_manifests IS '已发布 Manifest 版本历史';
COMMENT ON COLUMN published_manifests."versionNumber" IS '整数版本，便于取最新';
COMMENT ON COLUMN published_manifests.features IS '仅包含 enabled=true 的 Feature';
