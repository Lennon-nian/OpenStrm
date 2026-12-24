/**
 * [自定义] 从 strm 管理页的条目（目录 / strm 文件）精确解析夸克网盘节点，
 * 提交「夸克 → 115」同步任务；可选在同步成功后删除夸克原文件。
 *
 * 精确映射原则（与删除云盘原文件一致）：
 *   - strm 文件按内容 inspectStrm 还原出网盘路径，绝不按文件名猜；
 *   - 目录按任务 originPath + 相对路径 resolvePath 拿目录 fid；
 *   - 解析不到 / 已不存在 / 指向别人任务的节点一律跳过；
 *   - 同一个网盘节点被多个 strm 引用时只提交一个任务，删源时也只删一次。
 */
import fsp from "node:fs/promises";
import type { TaskDefinition } from "@openstrm/shared";
import { getTask, listTasks } from "../../db/repositories/tasks.js";
import { HttpError } from "../../lib/http-error.js";
import { moduleLogger } from "../../lib/logger.js";
import { providerForTask } from "../drive/registry.js";
import { normalizePath } from "../drive/types.js";
import { collectRemoteFilesForDelete, foreignRootHit, foreignRootsOf, resolveManagedPath } from "../strm/manage.js";
import { enqueueQuarkTo115 } from "./index.js";
import { saveDeleteIntent, type DeleteIntentItem } from "./intents.js";

const log = moduleLogger("crossdrive");

export interface StrmSyncRef {
  taskId: string;
  path: string;
}

export interface StrmSyncTarget {
  taskId: string;
  taskAccount: string;
  nodeId: string;
  remotePath: string;
  isDir: boolean;
  title: string;
}

export interface StrmSyncResult {
  ok: boolean;
  jobs: number[];
  synced: Array<{ jobId: number; title: string; sourcePath: string; isDir: boolean; deleteAfter: boolean }>;
  skipped: Array<{ taskId: string; path: string; reason: string }>;
  deleteAfter: boolean;
}

const MAX_TARGETS = 100;

function basename(remote: string): string {
  return remote.split("/").filter(Boolean).pop() || remote;
}

function remoteDirOf(task: TaskDefinition, rel: string): string {
  const origin = normalizePath(task.originPath);
  const tail = rel.replace(/^\/+/, "");
  return normalizePath(`${origin === "/" ? "" : origin}/${tail}`);
}

/** 把引用同一个 netdisk 节点、或落在已选目录里面的重复目标去掉 */
function dedupeTargets(targets: StrmSyncTarget[]): StrmSyncTarget[] {
  const byId = new Map<string, StrmSyncTarget>();
  for (const t of targets) {
    if (!byId.has(t.nodeId)) byId.set(t.nodeId, t);
  }
  const list = [...byId.values()];
  const dirs = list.filter((t) => t.isDir).map((t) => t.remotePath);
  return list.filter((t) => !dirs.some((d) => d !== t.remotePath && t.remotePath.startsWith(`${d}/`)));
}

export async function syncStrmRefsTo115(
  refs: StrmSyncRef[],
  deleteAfter = false,
  target?: { targetDirId?: string; targetPath?: string; targetTaskId?: string; targetAccount?: string },
): Promise<StrmSyncResult> {
  const result: StrmSyncResult = { ok: true, jobs: [], synced: [], skipped: [], deleteAfter };
  const siblings = listTasks();
  const byTask = new Map<string, string[]>();
  for (const ref of refs) {
    const list = byTask.get(ref.taskId) ?? [];
    list.push(ref.path);
    byTask.set(ref.taskId, list);
  }

  const targets: StrmSyncTarget[] = [];
  for (const [taskId, paths] of byTask) {
    const task = getTask(taskId);
    if (!task) {
      for (const p of paths) result.skipped.push({ taskId, path: p, reason: "任务不存在" });
      continue;
    }
    if (task.accountType !== "quark") {
      for (const p of paths) result.skipped.push({ taskId, path: p, reason: "这个任务不是夸克网盘，暂不支持同步到 115" });
      continue;
    }
    const provider = providerForTask(task, deleteAfter ? "write" : undefined);
    if (deleteAfter && !provider.capabilities.write) {
      for (const p of paths) result.skipped.push({ taskId, path: p, reason: "夸克账号不支持删除原文件" });
      continue;
    }
    const roots = foreignRootsOf(task, siblings);

    for (const rel of paths) {
      let mp;
      try {
        mp = await resolveManagedPath(task, rel, { mustExist: true });
        if (!mp.rel) throw new HttpError(400, "不能同步任务根目录本身");
        const hit = foreignRootHit(mp.rel, roots);
        if (hit) throw new HttpError(400, `属于任务 ${hit.taskId} 的输出目录，请在那个任务下操作`);
      } catch (err) {
        result.skipped.push({ taskId, path: rel, reason: err instanceof Error ? err.message : String(err) });
        continue;
      }
      try {
        const st = await fsp.lstat(mp.full);
        if (st.isDirectory()) {
          const remote = remoteDirOf(task, mp.rel);
          if (remote === "/") throw new HttpError(400, "不能同步网盘根目录");
          const node = await provider.resolvePath(remote);
          if (!node || !node.isDir) throw new HttpError(404, `夸克网盘上找不到对应目录：${remote}`);
          targets.push({ taskId, taskAccount: task.account, nodeId: String(node.id), remotePath: remote, isDir: true, title: basename(remote) });
        } else {
          const remotes = await collectRemoteFilesForDelete(task, mp.rel, siblings);
          if (remotes.length === 0) throw new HttpError(404, "这个 strm 看不出指向夸克网盘上的哪个文件");
          for (const remote of remotes) {
            const node = await provider.resolvePath(remote);
            if (!node) throw new HttpError(404, `夸克网盘上已无此文件：${remote}`);
            targets.push({ taskId, taskAccount: task.account, nodeId: String(node.id), remotePath: remote, isDir: false, title: basename(remote) });
          }
        }
      } catch (err) {
        result.skipped.push({ taskId, path: rel, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  const unique = dedupeTargets(targets);
  if (unique.length > MAX_TARGETS) throw new HttpError(400, `一次最多同步 ${MAX_TARGETS} 个网盘资源，请缩小选择范围`);

  for (const t of unique) {
    try {
      const jobId = await enqueueQuarkTo115({
        sourceFileId: t.nodeId,
        isDir: t.isDir,
        sourcePath: t.remotePath,
        filename: t.title,
        title: t.title,
        origin: "strm-sync",
        originRef: `strm:${t.taskId}`,
        sourceAccount: t.taskAccount,
        targetTaskId: target?.targetTaskId,
        targetAccount: target?.targetAccount,
        targetDirId: target?.targetDirId,
        targetPath: target?.targetPath,
      });
      if (deleteAfter) {
        const items: DeleteIntentItem[] = [{ id: t.nodeId, path: t.remotePath, isDir: t.isDir }];
        saveDeleteIntent(jobId, t.taskId, items);
      }
      result.jobs.push(jobId);
      result.synced.push({ jobId, title: t.title, sourcePath: t.remotePath, isDir: t.isDir, deleteAfter });
    } catch (err) {
      result.skipped.push({ taskId: t.taskId, path: t.remotePath, reason: `提交跨盘任务失败：${err instanceof Error ? err.message : String(err)}` });
    }
  }
  log.info({ jobs: result.jobs.length, skipped: result.skipped.length, deleteAfter }, "strm 页提交同步到 115 完成");
  return result;
}
