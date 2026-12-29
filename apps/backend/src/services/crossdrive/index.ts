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
import { getTask, listTasks } from "../../db/repositories/tasks.js";
import { providerForTask } from "../drive/registry.js";
import { normalizePath } from "../drive/types.js";
import { notify } from "../notify.js";
import { finishDeleteIntent, getPendingDeleteIntent, listPendingDeleteIntentJobIds, pendingDeleteIntentJobIds, type DeleteIntent } from "./intents.js";
import {
  hubCreateJob,
  hubGetJob,
  hubListJobs,
  hubCancelJob,
  hubPauseJob,
  hubResumeJob,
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

/** 按账号名精确取某个网盘的 cookie；没给账号名时回退到该类型第一个有 cookie 的账号（兼容老调用） */
export function cookieOfAccount(accountName?: string, accountType?: "quark" | "115"): string | undefined {
  const all = listAccounts();
  if (accountName) {
    const acc = all.find((a) => a.name === accountName && (!accountType || a.accountType === accountType));
    const cookie = (acc as { cookie?: string } | undefined)?.cookie;
    if (cookie) return cookie;
    log.warn({ accountName, accountType }, "跨盘复制找不到指定账号的 cookie，将回退默认账号");
  }
  for (const acc of all) {
    if (accountType && acc.accountType !== accountType) continue;
    const cookie = (acc as { cookie?: string }).cookie;
    if (cookie) return cookie;
  }
  return undefined;
}

/** 从 OpenStrm 账号表取两个网盘的 cookie，供同步到 hub 的全局 settings 兜底（hub 自身 UI 用） */
export function currentDriveCookies(): { quark?: string; "115"?: string } {
  return {
    quark: cookieOfAccount(undefined, "quark"),
    "115": cookieOfAccount(undefined, "115"),
  };
}

export async function ensureCookiesSynced(force = false): Promise<boolean> {
  try {
    return await syncCookiesToHub(currentDriveCookies(), force);
  } catch (err) {
    log.warn({ err }, "同步 cookie 到 115-media-hub 失败（不影响转存）");
    return false;
  }
}

/** 115 任务（originPath 例如「115 音影」）。多盘时按 taskId / account 精确选择，不再默认取第一个 */
function find115Task(taskId?: string, account?: string) {
  const tasks = listTasks().filter((t) => t.accountType === "115");
  if (taskId) return tasks.find((t) => t.id === taskId) ?? null;
  if (account) return tasks.find((t) => t.account === account) ?? null;
  return tasks[0] ?? null;
}

/**
 * [自定义] 列出「任务管理里已配置挂载目录的 115 任务」，作为跨盘同步的可选目标。
 * 只有正式建了 115 任务、挂了 originPath，同步过去才能被 115 任务监控扫到并生成 strm。
 */
export async function list115Targets(): Promise<
  Array<{ taskId: string; account: string; originPath: string; targetDirId: string; targetPath: string; ready: boolean; reason?: string }>
> {
  const tasks = listTasks().filter((t) => t.accountType === "115");
  const out: Array<{ taskId: string; account: string; originPath: string; targetDirId: string; targetPath: string; ready: boolean; reason?: string }> = [];
  for (const task of tasks) {
    const path = normalizePath(task.originPath).replace(/^\/+/, "");
    const item = { taskId: task.id, account: task.account, originPath: task.originPath, targetDirId: "0", targetPath: "", ready: false, reason: undefined as string | undefined };
    if (!path) {
      item.reason = "任务未设置挂载目录";
      out.push(item);
      continue;
    }
    try {
      const node = await providerForTask(task).resolvePath(path);
      if (node?.isDir && node.id && node.id !== "0") {
        item.targetDirId = String(node.id);
        item.targetPath = path;
        item.ready = true;
      } else {
        item.reason = "挂载目录在 115 网盘上不存在";
      }
    } catch (err) {
      item.reason = `解析挂载目录失败：${err instanceof Error ? err.message : String(err)}`;
    }
    out.push(item);
  }
  return out;
}

/**
 * [自定义] 跨盘复制的默认落点：115 任务配置的 originPath（如「115 音影」）对应的真实目录 id。
 * 这样同步过去就在媒体库目录里，能被 115 任务的监控扫到、生成 strm，而不是散落在 115 根目录。
 * 解析不到时退回根目录 "0"，绝不静默猜一个目录。
 */
export async function default115Target(taskId?: string): Promise<{ targetDirId: string; targetPath: string }> {
  const task = find115Task(taskId);
  if (!task) return { targetDirId: "0", targetPath: "" };
  const path = normalizePath(task.originPath).replace(/^\/+/, "");
  if (!path) return { targetDirId: "0", targetPath: "" };
  try {
    const node = await providerForTask(task).resolvePath(path);
    if (node?.isDir && node.id && node.id !== "0") {
      return { targetDirId: String(node.id), targetPath: path };
    }
  } catch (err) {
    log.warn({ err, path }, "解析 115 默认目标目录失败，回退根目录");
  }
  return { targetDirId: "0", targetPath: "" };
}

/** [自定义] 列出 115 网盘某目录下的子文件夹，供「同步到 115」弹框选择落点；按指定 115 任务账号操作 */
export async function list115Folders(parentId = "0", taskId?: string): Promise<Array<{ id: string; name: string }>> {
  const task = find115Task(taskId);
  if (!task) throw new Error("没有配置 115 网盘任务，无法列出目标目录");
  const entries = await providerForTask(task).listDir(parentId || "0", undefined, { fresh: true });
  return entries.filter((e) => e.isDir).map((e) => ({ id: e.id, name: e.name }));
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
  /** 源夸克账号名（精确取该账号 cookie，多夸克盘时必填） */
  sourceAccount?: string;
  /** 目标 115 任务 id（精确取该任务的挂载目录与账号 cookie，多 115 盘时必填） */
  targetTaskId?: string;
  /** 目标 115 账号名（精确取该账号 cookie） */
  targetAccount?: string;
  /** 来源标记 */
  origin?: string;
  originRef?: string;
}

/**
 * 提交一个夸克 → 115 的跨盘复制任务。先同步全局兜底 cookie，再按源/目标账号精确取 cookie
 * 随任务传给 hub（任务级 cookie，多夸克 × 多 115 互不串味），最后建任务并加入轮询。
 * 返回 hub 的 job_id；失败抛错由调用方决定怎么提示（转存主流程不该被它带崩）。
 */
export async function enqueueQuarkTo115(input: EnqueueCrossDriveInput): Promise<number> {
  await ensureCookiesSynced();
  // 没指定目标目录时，默认落到所选 115 任务（或第一个 115 任务）挂载的目录，与媒体库保持一致
  const fallback = input.targetDirId ? null : await default115Target(input.targetTaskId);
  const targetDirId = input.targetDirId || fallback!.targetDirId;
  const targetPath = input.targetPath || fallback!.targetPath;
  const sourceCookie = cookieOfAccount(input.sourceAccount, "quark");
  // 目标账号优先用显式 targetAccount，其次按 targetTaskId 找对应任务的账号
  const targetTask = input.targetTaskId ? find115Task(input.targetTaskId) : null;
  const targetCookie = cookieOfAccount(input.targetAccount || targetTask?.account, "115");
  const payload: CreateHubJobPayload = {
    source_provider: "quark",
    target_provider: "115",
    source_file_id: input.sourceFileId,
    source_is_dir: input.isDir,
    source_path: input.sourcePath,
    filename: input.filename,
    title: input.title,
    // hub 把 file_size=0 当成「已知大小 0」，会在下载完后报「下载不完整（N/0 字节）」；
    // 不知道大小时传 -1，让 hub 从源端元信息探测真实大小
    file_size: input.fileSize && input.fileSize > 0 ? input.fileSize : -1,
    target_dir_id: targetDirId,
    target_savepath: targetPath,
    origin: input.origin || "openstrm",
    origin_ref: input.originRef || "",
    source_cookie: sourceCookie,
    target_cookie: targetCookie,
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
  task: { originPath: string; targetPath: string; account?: string };
  subPath: string;
  items: Array<{ id: string; name: string; isDir: boolean; size?: number }>;
  origin?: string;
  originRef?: string;
  targetTaskId?: string;
  targetAccount?: string;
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
        sourceAccount: opts.task.account,
        targetTaskId: opts.targetTaskId,
        targetAccount: opts.targetAccount,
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

/**
 * [自定义] hub 任务是否「全部成功」：只有 status=completed 且结果里没有部分失败（partial / files_failed / dir_failed）
 * 才算成功。hub 的文件夹任务有文件失败时仍会回 completed + result_json.status=partial，只看 status 会误判成功，
 * 进而把夸克源目录整棵删掉（2026-12-29 线上 强风吹拂 #23 事故）。任何失败都不允许动夸克网盘文件。
 */
export function crossDriveResultOk(job: Pick<HubJob, "status" | "result_json">): boolean {
  if (!job || job.status !== "completed") return false;
  const result = parseResultJson(job.result_json);
  const resultStatus = String(result.status || "").toLowerCase();
  const failed = Number(result.files_failed || 0) + Number(result.dir_failed || 0);
  return resultStatus !== "partial" && resultStatus !== "failed" && failed === 0;
}

function parseResultJson(raw: unknown): Record<string, unknown> {
  try {
    const v = JSON.parse(String(raw || "{}"));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * [自定义] 只有 hub 任务真正完成后，才按保存的 fid 精确删除夸克原文件。
 * 删除前再 resolvePath 比对一次 id：文件已不在（另一个 strm 已删）就跳过；路径换成了别的文件就拒删。
 */
async function executeDeleteIntent(intent: DeleteIntent): Promise<{ deleted: number; skipped: number; errors: string[]; detail: string }> {
  // 二次兜底：执行删源前再向 hub 确认任务确实全部成功；任何失败/部分失败都不碰夸克原文件
  try {
    const { job: latest } = await hubGetJob(intent.jobId);
    if (!crossDriveResultOk(latest)) {
      const detail = "同步未完成（有文件失败），已跳过删除夸克原文件，夸克网盘文件未做任何改动";
      finishDeleteIntent(intent.jobId, "failed", detail);
      return { deleted: 0, skipped: 0, errors: [detail], detail };
    }
  } catch (err) {
    const detail = `无法向跨盘复制服务确认结果，已跳过删除夸克原文件：${err instanceof Error ? err.message : String(err)}`;
    finishDeleteIntent(intent.jobId, "failed", detail);
    return { deleted: 0, skipped: 0, errors: [detail], detail };
  }
  const task = getTask(intent.taskId);
  if (!task) {
    const detail = `同步任务 ${intent.taskId} 不存在，未删除夸克原文件`;
    finishDeleteIntent(intent.jobId, "failed", detail);
    return { deleted: 0, skipped: 0, errors: [detail], detail };
  }
  const provider = providerForTask(task, "write");
  let deleted = 0;
  let skipped = 0;
  const errors: string[] = [];
  for (const item of intent.items) {
    try {
      const node = await provider.resolvePath(item.path);
      if (!node) {
        skipped++;
        log.info({ jobId: intent.jobId, path: item.path }, "同步后删源：夸克上已无此文件，跳过");
        continue;
      }
      if (String(node.id) !== String(item.id)) {
        skipped++;
        log.warn({ jobId: intent.jobId, path: item.path, expected: item.id, actual: node.id }, "同步后删源：节点已变更，拒绝删除");
        errors.push(`${item.path} 对应的网盘节点已变更，已跳过删除`);
        continue;
      }
      await provider.write!.remove({ id: node.id, path: item.path, isDir: item.isDir });
      deleted++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 删除报错后再解析一次：已不存在就当成功（并发/其它 strm 已删）
      const still = await provider.resolvePath(item.path).catch(() => null);
      if (still) errors.push(`${item.path}：${msg}`);
      else skipped++;
    }
  }
  const done = errors.length === 0;
  const detail = done
    ? `已同步到 115，并删除夸克原文件 ${deleted} 项${skipped ? `（已不存在跳过 ${skipped} 项）` : ""}`
    : `已同步到 115，但删除夸克原文件失败：${errors.join("；")}`;
  finishDeleteIntent(intent.jobId, done ? "done" : "failed", detail);
  return { deleted, skipped, errors, detail };
}

async function processTerminalJob(job: HubJob, meta: { title: string; source: string; target: string }): Promise<void> {
  const ok = crossDriveResultOk(job);
  const detail = job.status_detail || job.result_json || "";
  const result = parseResultJson(job.result_json);
  const failures = Array.isArray(result.failures) ? (result.failures as Array<{ rel_path?: string; message?: string }>) : [];
  const firstFailure = failures[0] ? `${failures[0].rel_path || ""}：${failures[0].message || ""}` : "";
  const intent = getPendingDeleteIntent(job.id);
  let notifyType: "crossdrive-done" | "crossdrive-failed" = ok ? "crossdrive-done" : "crossdrive-failed";
  let notifyDetail = typeof detail === "string" ? detail.slice(0, 300) : "";

  if (intent) {
    if (ok) {
      const res = await executeDeleteIntent(intent);
      notifyType = res.errors.length > 0 ? "crossdrive-failed" : "crossdrive-done";
      notifyDetail = res.detail;
    } else {
      // 部分失败 / 失败：夸克原文件一律不动，删源意图标失败并写明原因
      const failed = Number(result.files_failed || 0) + Number(result.dir_failed || 0);
      const reason =
        failed > 0
          ? `同步部分完成（${failed} 个文件失败），已跳过删除夸克原文件，夸克网盘文件未做任何改动`
          : "同步未完成，已跳过删除夸克原文件，夸克网盘文件未做任何改动";
      finishDeleteIntent(job.id, "failed", reason);
      notifyDetail = firstFailure ? `${reason}；第一个失败：${firstFailure}` : reason;
      notifyType = "crossdrive-failed";
    }
  } else if (!ok && firstFailure) {
    notifyDetail = `${typeof detail === "string" ? detail.slice(0, 220) : ""}；失败原因：${firstFailure}`.slice(0, 300);
  }
  log.info({ jobId: job.id, status: job.status, resultStatus: result.status, ok, intent: Boolean(intent), detail: notifyDetail.slice(0, 200) }, "跨盘复制任务结束");
  await notify({
    type: notifyType,
    title: meta.title,
    source: meta.source,
    target: meta.target,
    detail: notifyDetail,
  });
}

async function pollOnce(): Promise<void> {
  if (watched.size === 0) return;
  for (const [id, meta] of [...watched]) {
    try {
      const { job } = await hubGetJob(id);
      if (!TERMINAL.has(job.status)) continue;
      watched.delete(id);
      await processTerminalJob(job, meta);
    } catch (err) {
      log.warn({ err, jobId: id }, "轮询跨盘任务状态失败");
    }
  }
}

/** 进程启动时把 hub 里还在跑的任务、以及「同步后删源」的待办任务都接上（重启后仍能完成删除与通知） */
export async function resumeWatchingActiveJobs(): Promise<void> {
  try {
    const { jobs } = await hubListJobs(50);
    const seen = new Set<number>();
    const metaOf = (job: HubJob) => ({
      title: job.title || job.filename || `任务 #${job.id}`,
      source: job.source_provider === "quark" ? "夸克网盘" : job.source_provider,
      target: job.target_provider === "115" ? "115 网盘" : job.target_provider,
    });
    for (const job of jobs) {
      seen.add(job.id);
      if (!TERMINAL.has(job.status)) watched.set(job.id, metaOf(job));
    }
    for (const jobId of listPendingDeleteIntentJobIds()) {
      if (seen.has(jobId) || watched.has(jobId)) continue;
      try {
        const { job } = await hubGetJob(jobId);
        if (TERMINAL.has(job.status)) await processTerminalJob(job, metaOf(job));
        else watched.set(jobId, metaOf(job));
      } catch (err) {
        log.warn({ err, jobId }, "恢复同步后删源任务失败");
      }
    }
    if (watched.size > 0) startPolling();
  } catch {
    /* hub 没起来，等下次提交任务时再连接 */
  }
}

export { hubListJobs, hubCancelJob, hubPauseJob, hubResumeJob, hubRetryJob, hubDeleteJob, hubCapabilities, pendingDeleteIntentJobIds };
export type { HubJob };
