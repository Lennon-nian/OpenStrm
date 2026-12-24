/**
 * 整理执行完把源目录腾空后，删空目录那一步紧接着列目录检查；夸克 / 115 的目录列表都有延迟
 * （刚挪走的文件可能还显示在里面），当次会判成「目录不是空的」跳过，旧文件夹就留下来了。
 * 这里在整理收尾后按网盘类型延迟再去看几轮，目录空了就删掉并把这一项补成 done，
 * 省得旧文件夹一直留着等下一次整理才清掉。
 */
import { getTask } from "../../db/repositories/tasks.js";
import { getRun, listItems, listUnits, updateItem, updateRun } from "../../db/repositories/organize.js";
import { readAppSettings } from "../../db/repositories/settings.js";
import { moduleLogger } from "../../lib/logger.js";
import { providerForTask } from "../drive/registry.js";
import { scheduleMountRefresh } from "../mount-cache/refresh.js";
import { mirrorRmdir } from "../strm/mirror.js";
import { accountTasks, beginOp, assertNoOps, computeStats, jobs } from "./run-state.js";

const log = moduleLogger("organize");

/** 每种网盘的复查间隔（毫秒）：夸克列表延迟一般几秒就过去，115 的目录信息有几分钟缓存 */
const RETRY_DELAYS_MS: Record<string, number[]> = {
  quark: [15_000, 60_000],
  "115": [180_000, 360_000],
};

const timers = new Map<string, ReturnType<typeof setTimeout>>();

export function scheduleRmdirRetry(runId: string, providerKind: string, round = 0): void {
  const delay = RETRY_DELAYS_MS[providerKind]?.[round];
  if (delay === undefined || timers.has(runId)) return;
  const timer = setTimeout(() => {
    timers.delete(runId);
    void retrySkippedRmdirs(runId, providerKind, round);
  }, delay);
  // 定时器不阻止进程退出
  timer.unref?.();
  timers.set(runId, timer);
}

/** 仅供测试：清掉还没到点的复查定时器 */
export function __test_resetRmdirRetry(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

/**
 * 再看一眼上次因为「目录不是空的」跳过的 rmdir 项：还空着就删掉（并把本地空目录、统计补上），
 * 非空就留给下一轮。返回这次删掉了几个。
 */
export async function retrySkippedRmdirs(runId: string, providerKind?: string, round = 0): Promise<number> {
  const run = getRun(runId);
  // 只在正常的执行收尾后补做：正在执行 / 已开始撤销 / 已取消都不碰
  if (!run || run.stage !== "apply" || run.status !== "done" || jobs.has(runId)) return 0;
  try {
    assertNoOps(runId);
  } catch {
    return 0;
  }
  const end = beginOp(runId);
  try {
    const task = getTask(run.taskId);
    if (!task) return 0;
    const provider = providerForTask(task, "write");
    const write = provider.write;
    if (!write) return 0;
    const kind = providerKind ?? provider.kind;
    const skipped = () => listItems(runId).filter((it) => it.action === "rmdir" && it.status === "skipped" && it.errorKind === "transient");
    const items = skipped();
    if (items.length === 0) return 0;

    const removed: string[] = [];
    for (const it of items) {
      try {
        // fresh：别人可能已经把目录删了 / 改名了，别拿缓存里的旧 fid 当「还在」
        const node = await provider.resolvePath(it.srcPath, undefined, { fresh: true });
        if (!node || !node.isDir) {
          updateItem(it.id, { status: "skipped", error: "目录已不存在", errorKind: "stale" });
          continue;
        }
        if (!(await write.rmdirIfEmpty({ id: node.id, path: it.srcPath, isDir: true }))) continue;
        updateItem(it.id, { status: "done", nodeId: node.id, finishedAt: Math.floor(Date.now() / 1000), error: "", errorKind: "" });
        removed.push(it.srcPath);
        try {
          await mirrorRmdir(it.srcPath, { tasks: accountTasks(provider.account.name), settings: readAppSettings() });
        } catch {
          /* 本地空目录没删掉不影响网盘上已经删了 */
        }
      } catch (err) {
        log.warn({ err, runId, path: it.srcPath }, "延迟清理空目录失败");
      }
    }

    if (removed.length > 0) {
      const stats = computeStats(listUnits(runId), listItems(runId), "apply");
      const line = `[${new Date().toISOString()}] 延迟清理腾空目录：${removed.length} 个`;
      updateRun(runId, { stats, log: [...run.log, line] });
      scheduleMountRefresh(provider.account.name, [], { removed });
      log.info({ runId, removed: removed.length }, "延迟清理腾空目录完成");
    }
    if (skipped().length > 0) scheduleRmdirRetry(runId, kind, round + 1);
    return removed.length;
  } finally {
    end();
  }
}
