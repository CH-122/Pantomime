-- 初始化库表（仅在 Postgres 数据卷首次创建时执行）
-- 历史：本文件曾创建 drafts / published_manifests（能力剧本）；已于 010_drop_manifest.sql 移除。
-- 若需重建：docker compose down -v && docker compose up -d

CREATE EXTENSION IF NOT EXISTS pgcrypto;
