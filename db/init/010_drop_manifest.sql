-- 去掉能力剧本（Manifest）：草稿与已发布表
-- 存量库执行本文件；新环境以 001_schema.sql 为准（已不含这两张表）

DROP TABLE IF EXISTS drafts;
DROP TABLE IF EXISTS published_manifests;
