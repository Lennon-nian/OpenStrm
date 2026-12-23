/**
 * [自定义] 「同步到 115 后删除夸克原文件」的持久化意图表。
 *
 * 意图按 hub 的 job_id 存：只有 hub 任务真正 completed 之后才会执行删除；
 * 失败/取消/服务重启都不会提前删源，也不会因为重启丢掉「同步完要删」这件事。
 */
import { sqlite } from "../../db/client.js";

export interface DeleteIntentItem {
  /** 夸克网盘上的节点 fid，删除前会再解析一次比对，防止路径被换成别的文件 */
  id: string;
  /** 夸克网盘绝对路径 */
  path: string;
  isDir: boolean;
}

export interface DeleteIntent {
  jobId: number;
  taskId: string;
  items: DeleteIntentItem[];
  status: string;
  detail: string;
}

function nowText(): string {
  return new Date().toISOString();
}

export function saveDeleteIntent(jobId: number, taskId: string, items: DeleteIntentItem[]): void {
  const now = nowText();
  sqlite
    .prepare(
      `INSERT INTO crossdrive_delete_intents (job_id, task_id, items_json, status, detail, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', '', ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET task_id = excluded.task_id, items_json = excluded.items_json,
         status = 'pending', detail = '', updated_at = excluded.updated_at`,
    )
    .run(jobId, taskId, JSON.stringify(items), now, now);
}

function rowToIntent(row: Record<string, unknown>): DeleteIntent {
  let items: DeleteIntentItem[] = [];
  try {
    const parsed = JSON.parse(String(row.items_json || "[]"));
    if (Array.isArray(parsed)) items = parsed as DeleteIntentItem[];
  } catch {
    items = [];
  }
  return {
    jobId: Number(row.job_id),
    taskId: String(row.task_id || ""),
    items,
    status: String(row.status || "pending"),
    detail: String(row.detail || ""),
  };
}

export function getPendingDeleteIntent(jobId: number): DeleteIntent | null {
  const row = sqlite.prepare(`SELECT * FROM crossdrive_delete_intents WHERE job_id = ? AND status = 'pending'`).get(jobId) as
    | Record<string, unknown>
    | undefined;
  return row ? rowToIntent(row) : null;
}

export function listPendingDeleteIntentJobIds(): number[] {
  const rows = sqlite.prepare(`SELECT job_id FROM crossdrive_delete_intents WHERE status = 'pending'`).all() as Array<{ job_id: number }>;
  return rows.map((r) => Number(r.job_id));
}

/** 给任务列表加「同步后删夸克」标记用 */
export function pendingDeleteIntentJobIds(): Set<number> {
  return new Set(listPendingDeleteIntentJobIds());
}

export function finishDeleteIntent(jobId: number, status: "done" | "failed", detail: string): void {
  sqlite
    .prepare(`UPDATE crossdrive_delete_intents SET status = ?, detail = ?, updated_at = ? WHERE job_id = ?`)
    .run(status, detail.slice(0, 500), nowText(), jobId);
}
