-- 文档最近一次抽取贡献（相对合并前草稿的增量）
-- 禁止外键；仅 ALTER

ALTER TABLE knowledge_documents
  ADD COLUMN IF NOT EXISTS "lastExtractImpact" jsonb NULL;

COMMENT ON COLUMN knowledge_documents."lastExtractImpact" IS '最近一次成功抽取的 DocumentExtractImpact JSON';
