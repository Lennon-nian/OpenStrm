/**
 * 夸克 → 115 跨盘复制桥接（对接独立容器 115-media-hub）。
 *
 * 职责：
 *   - 转存完成后，把夸克网盘上刚转存出来的顶层条目（真实 fid）交给 hub 复制到 115；
 *   - 后台轮询 hub 任务状态，完成时通过 OpenStrm 的 notify 端口发站内/Telegram 通知；
 *   - 把 OpenStrm 两个网盘账号的 cookie 同步给 hub，用户只配一次。
 *
 * hub 负责 4.0 秒传签名、16MB 分段并发、断点续传、限流退避等重活；这里只做轻量编排，
 * 任何 hub 不可用都不影响 OpenStrm 的转存主流程（失败只记日志 + 提示）。
 */
import { moduleLogger } from "../../lib/logger.js";
import { listAccounts } from "../../db/repositories/accounts.js";
import { notify } from "../notify.js";
import {
  hubCreateJob,
  hubGetJob,
  hubListJobs,
  hubCancelJob,
  hubRetryJob,
  hubDeleteJob,
  hubCapabilities,
  syncCookiesToHub,
  type CreateHubJobPayload,
  type HubJob,
} from "./hub.js";

const log = moduleLogger("crossdrive");

/** 终态：这些状态不再轮询 */
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
/** 我们登记过、需要盯到终态并发通知的任务 */
const watched = new Map<number, { title: string; source: string; target: string }>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
const POLL_MS = 5000;

/** 从 OpenStrm 账号表取两个网盘的 cookie，供同步到 hub */
export function currentDriveCookies(): { quark?: string; "115"?: string } {
  const out: { quark?: string; "115"?: string } = {};
  for (const acc of listAccounts()) {
    const cookie = (acc as { cookie?: string }).cookie;
    if (!cookie) continue;
    if (acc.accountType === "quark") out.quark = cookie;
    if (acc.accountType === "115") out["115"] = cookie;
  }
  return out;
}

export async function ensureCookiesSynced(force = false): Promise<void> {
  try {
    await syncCookiesToHub(currentDriveCookies(), force);
  } catch (err) {
    log.warn({ err }, "同步 cookie 到 115-media-hub 失败（不影响转存）");
  }
}

export interface EnqueueCrossDriveInput {
  /** 夸克网盘上的真实文件/目录 fid */
  sourceFileId: string;
  isDir: boolean;
  /** 网盘内路径（展示用） */
  sourcePath: string;
  /** 文件名 */
  filename: string;
  /** 标题（通知里显示） */
  title: string;
  /** 文件大小（字节） */
  fileSize?: number;
  /** 115 目标目录 id，默认根目录 "0" */
  targetDirId?: string;
  /** 115 目标展示路径 */
  targetPath?: string;
  /** 来源标记 */
  origin?: string;
  originRef?: string;
}

/**
 * 提交一个夸克 → 115 的跨盘复制任务。先同步 cookie，再建任务并加入轮询。
 * 返回 hub 的 job_id；失败抛错由调用方决定怎么提示（转存主流程不该被它带崩）。
 */
export async function enqueueQuarkTo115(input: EnqueueCrossDriveInput): Promise<number> {
  await ensureCookiesSynced();
  const payload: CreateHubJobPayload = {
    source_provider: "quark",
    target_provider: "115",
    source_file_id: input.sourceFileId,
    source_is_dir: input.isDir,
    source_path: input.sourcePath,
    filename: input.filename,
    title: input.title,
    file_size: input.fileSize || 0,
    target_dir_id: input.targetDirId || "0",
    target_path: input.targetPath || "",
    origin: input.origin || "openstrm",
    origin_ref: input.originRef || "",
  };
  const res = await hubCreateJob(payload);
  if (!res.ok || !res.job_id) throw new Error(res.msg || "hub 创建跨盘任务失败");
  watched.set(res.job_id, {
    title: input.title || input.filename,
    source: "夸克网盘",
    target: "115 网盘",
  });
  startPolling();
  log.info({ jobId: res.job_id, title: input.title, sourcePath: input.sourcePath }, "已提交夸克→115 跨盘复制任务");
  return res.job_id;
}

/** 转存成功后为这批顶层条目各排一个复制任务；单个条目失败只记日志，不影响其它 */
export async function enqueueTransferTo115(opts: {
  task: { originPath: string; targetPath: string };
  subPath: string;
  items: Array<{ id: string; name: string; isDir: boolean; size?: number }>;
  origin?: string;
  originRef?: string;
}): Promise<number[]> {
  const jobs: number[] = [];
  const dir = opts.subPath ? `${opts.task.originPath}/${opts.subPath}` : opts.task.originPath;
  for (const item of opts.items) {
    if (!item.id) continue;
    try {
      const id = await enqueueQuarkTo115({
        sourceFileId: item.id,
        isDir: item.isDir,
        sourcePath: `${dir}/${item.name}`,
        filename: item.name,
        title: item.name,
        fileSize: item.size,
        origin: opts.origin || "transfer",
        originRef: opts.originRef,
      });
      jobs.push(id);
    } catch (err) {
      log.warn({ err, name: item.name }, "提交跨盘复制任务失败");
    }
  }
  return jobs;
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void pollOnce();
  }, POLL_MS);
  pollTimer.unref?.();
}

async function pollOnce(): Promise<void> {
  if (watched.size === 0) return;
  for (const [id, meta] of [...watched]) {
    try {
      const { job } = await hubGetJob(id);
      if (!TERMINAL.has(job.status)) continue;
      watched.delete(id);
      const ok = job.status === "completed";
      const detail = job.status_detail || job.result_json || "";
      log.info({ jobId: id, status: job.status, detail: detail.slice(0, 200) }, "跨盘复制任务结束");
      await notify({
        type: ok ? "crossdrive-done" : "crossdrive-failed",
        title: meta.title,
        source: meta.source,
        target: meta.target,
        detail: typeof detail === "string" ? detail.slice(0, 300) : "",
      });
    } catch (err) {
      log.warn({ err, jobId: id }, "轮询跨盘任务状态失败");
    }
  }
}

/** 进程启动时把 hub 里还在跑的任务也纳入轮询（重启后仍能收到完成通知） */
export async function resumeWatchingActiveJobs(): Promise<void> {
  try {
    const { jobs } = await hubListJobs(50);
    for (const job of jobs) {
      if (!TERMINAL.has(job.status)) {
        watched.set(job.id, {
          title: job.title || job.filename || `任务 #${job.id}`,
          source: job.source_provider === "quark" ? "夸克网盘" : job.source_provider,
          target: job.target_provider === "115" ? "115 网盘" : job.target_provider,
        });
      }
    }
    if (watched.size > 0) startPolling();
  } catch {
    /* hub 没起来，等下次提交任务时再连接 */
  }
}

export { hubListJobs, hubCancelJob, hubRetryJob, hubDeleteJob, hubCapabilities };
export type { HubJob };
