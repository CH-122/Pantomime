-- 若已执行过带外键的 003_knowledge.sql，在已有库上跑本脚本去掉 FK。
-- 约定：本项目禁止数据库外键，关联完整性由业务层维护。

ALTER TABLE knowledge_chunks
  DROP CONSTRAINT IF EXISTS knowledge_chunks_documentId_fkey;

-- 若约束名不同，可先查：
-- SELECT conname FROM pg_constraint
-- WHERE conrelid = 'knowledge_chunks'::regclass AND contype = 'f';
