-- Runtime Chat 轨迹：按任务目标聚合（同一 taskId 多步 turn）
-- 对应 RuntimeChatTurnEntity.taskId；禁止外键

ALTER TABLE runtime_chat_turns
  ADD COLUMN IF NOT EXISTS "taskId" varchar(128) NULL;

CREATE INDEX IF NOT EXISTS idx_runtime_chat_turns_platform_task
  ON runtime_chat_turns ("platformId", "taskId", "startedAt" DESC);

COMMENT ON COLUMN runtime_chat_turns."taskId" IS
  '同一任务目标（observe-act 闭环）共用；空则列表按单 turn 视为独立任务';
