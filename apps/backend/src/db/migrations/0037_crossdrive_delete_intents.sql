-- [自定义] 夸克→115 跨盘复制「同步完成后删除夸克原文件」的意图表。
-- 按 hub 的 job_id 存精确的夸克网盘节点（id + 路径 + 是否目录），只有 hub 任务成功完成后才执行删除；
-- 进程重启后仍能凭 job_id 恢复，避免同步成功却漏删或提前误删。
CREATE TABLE IF NOT EXISTS `crossdrive_delete_intents` (
  `job_id` INTEGER PRIMARY KEY,
  `task_id` TEXT NOT NULL,
  `items_json` TEXT NOT NULL,
  `status` TEXT NOT NULL DEFAULT 'pending',
  `detail` TEXT NOT NULL DEFAULT '',
  `created_at` TEXT NOT NULL DEFAULT '',
  `updated_at` TEXT NOT NULL DEFAULT ''
);
