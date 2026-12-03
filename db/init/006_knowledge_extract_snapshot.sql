-- 文档抽取参数快照：用于判定「类型/提示词已改但未重抽」
-- 禁止外键；仅 ALTER + 回填

ALTER TABLE knowledge_documents
  ADD COLUMN IF NOT EXISTS "extractedDocumentRole" varchar(16) NULL;

ALTER TABLE knowledge_documents
  ADD COLUMN IF NOT EXISTS "extractedExtractHint" text NULL;

-- 已就绪文档用当前元数据回填，避免存量全部误标「待抽取」
UPDATE knowledge_documents
SET
  "extractedDocumentRole" = COALESCE("documentRole", 'requirement'),
  "extractedExtractHint" = "extractHint"
WHERE "parseStatus" = 'draft_ready'
  AND "extractedDocumentRole" IS NULL;

COMMENT ON COLUMN knowledge_documents."extractedDocumentRole" IS '上次成功抽取使用的 documentRole';
COMMENT ON COLUMN knowledge_documents."extractedExtractHint" IS '上次成功抽取使用的 extractHint';
