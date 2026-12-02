-- 对接平台台账（Console 可增删改）
-- 已有库请手动执行本文件；新建卷若只挂 001，需一并执行 003/004
-- 禁止外键：不与 drafts / knowledge_* 建 REFERENCES，关联靠 platformId 业务约定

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
