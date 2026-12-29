/**
 * 夸克 → 115 跨盘复制路由（对接独立容器 115-media-hub）。
 *
 * - GET  /api/crossdrive/status             hub 可用性与能力矩阵
 * - GET  /api/crossdrive/115-targets        列任务管理里已挂载的 115 目标任务（账号+挂载目录），供选择同步目标
 * - GET  /api/crossdrive/default-target     115 默认落点（115 任务挂载目录）
 * - GET  /api/crossdrive/115-folders        列 115 网盘子目录，供选择同步目标
 * - GET  /api/crossdrive/jobs               任务列表
 * - POST /api/crossdrive/jobs               手动从夸克网盘路径提交复制任务
 * - POST /api/crossdrive/sync-from-strm     从 strm 管理页按条目同步夸克资源到 115，可选同步后删夸克原文件
 * - POST /api/crossdrive/jobs/:id/cancel    取消
 * - POST /api/crossdrive/jobs/:id/pause     暂停（保留断点）
 * - POST /api/crossdrive/jobs/:id/resume    继续（断点续传）
 * - POST /api/crossdrive/jobs/:id/retry     重试
 * - POST /api/crossdrive/jobs/:id/delete    删除任务记录
 * - POST /api/crossdrive/sync-cookies       把 OpenStrm 的网盘 cookie 同步到 hub
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HttpError } from "../../lib/http-error.js";
import { parse } from "../../lib/validate.js";
import { sqlite } from "../../db/client.js";
import { listAccounts } from "../../db/repositories/accounts.js";
import { getTask } from "../../db/repositories/tasks.js";
import { providerForTask } from "../../services/drive/registry.js";
import {
  default115Target,
  ensureCookiesSynced,
  enqueueQuarkTo115,
  list115Targets,
  list115Folders,
  hubCapabilities,
  hubCancelJob,
  hubPauseJob,
  hubResumeJob,
  hubDeleteJob,
  hubListJobs,
  hubRetryJob,
  pendingDeleteIntentJobIds,
} from "../../services/crossdrive/index.js";
import { syncStrmRefsTo115 } from "../../services/crossdrive/strm.js";

const idParams = z.object({ id: z.coerce.number().int().positive() });
const createBody = z.object({
  /** 夸克任务 id（用来定位账号与解析网盘路径）；直接给 fileId 时可省 */
  taskId: z.string().trim().optional(),
  /** 夸克网盘上文件/目录的 fid；不给就按 taskId + path 解析 */
  sourceFileId: z.string().trim().optional(),
  /** 相对任务 originPath 的路径 */
  path: z.string().optional(),
  isDir: z.boolean().optional(),
  /** 115 目标目录 id，不填则默认 115 任务挂载目录 */
  targetDirId: z.string().optional(),
  targetPath: z.string().optional(),
  /** 目标 115 任务 id / 账号（多 115 盘时精确选择） */
  targetTaskId: z.string().optional(),
  targetAccount: z.string().optional(),
  title: z.string().trim().optional(),
});

export default async function (fastify: FastifyInstance) {
  fastify.get("/api/crossdrive/status", { preHandler: [fastify.authenticate] }, async () => {
    try {
      const caps = await hubCapabilities();
      const q = caps.providers.find((p) => p.name === "quark");
      const m115 = caps.providers.find((p) => p.name === "115");
      return {
        ok: true,
        available: true,
        quarkReady: Boolean(q?.can_be_source),
        target115Ready: Boolean(m115?.can_be_target),
        providers: caps.providers,
      };
    } catch (err) {
      return {
        ok: true,
        available: false,
        quarkReady: false,
        target115Ready: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  });

  /** 任务管理里已配置挂载目录的 115 目标任务（账号 + 远程路径），供「同步到 115」选择目标 */
  fastify.get("/api/crossdrive/115-targets", { preHandler: [fastify.authenticate] }, async () => {
    try {
      return { ok: true, targets: await list115Targets() };
    } catch (err) {
      throw new HttpError(502, `获取 115 目标任务失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  /** 115 默认落点（来自 115 任务挂载目录，如「115 音影」） */
  fastify.get("/api/crossdrive/default-target", { preHandler: [fastify.authenticate] }, async (request) => {
    const q = request.query as { taskId?: string };
    try {
      return { ok: true, ...(await default115Target(q.taskId)) };
    } catch (err) {
      throw new HttpError(502, `获取 115 默认目标目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  /** 列 115 网盘某目录下的子文件夹，供同步弹框选择具体落点 */
  fastify.get("/api/crossdrive/115-folders", { preHandler: [fastify.authenticate] }, async (request) => {
    const q = request.query as { parent?: string; taskId?: string };
    try {
      const folders = await list115Folders(q.parent || "0", q.taskId);
      return { ok: true, parent: q.parent || "0", folders };
    } catch (err) {
      throw new HttpError(502, `列出 115 目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  fastify.get("/api/crossdrive/jobs", { preHandler: [fastify.authenticate] }, async (request) => {
    const q = request.query as { limit?: string };
    const limit = Math.max(1, Math.min(200, Number(q.limit) || 50));
    try {
      const res = await hubListJobs(limit);
      const pending = pendingDeleteIntentJobIds();
      // [自定义] 把 result_json 解析成结构化字段：失败明细 / 是否部分完成 / 删源意图处理结果，
      // 供跨盘复制页「查看失败原因」弹窗与「部分完成」徽标使用
      let intents = new Map<number, { status: string; detail: string }>();
      try {
        intents = new Map(
          (sqlite.prepare("SELECT job_id, status, detail FROM crossdrive_delete_intents").all() as Array<{ job_id: number; status: string; detail: string }>).map(
            (r) => [Number(r.job_id), { status: String(r.status || ""), detail: String(r.detail || "") }],
          ),
        );
      } catch {
        /* 意图表还没建好时不影响列表 */
      }
      return {
        ...res,
        jobs: (res.jobs || []).map((j) => {
          let result: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(String(j.result_json || "{}"));
            if (parsed && typeof parsed === "object") result = parsed as Record<string, unknown>;
          } catch {
            result = {};
          }
          const failures = Array.isArray(result.failures) ? result.failures : [];
          const failedCount = Number(result.files_failed || 0) + Number(result.dir_failed || 0);
          const partial = String(result.status || "").toLowerCase() === "partial" || failedCount > 0;
          return {
            ...j,
            result,
            partial,
            failures,
            failure_count: Math.max(failures.length, failedCount),
            delete_after: pending.has(Number(j.id)),
            delete_intent: intents.get(Number(j.id)) || null,
          };
        }),
      };
    } catch (err) {
      throw new HttpError(502, `跨盘复制服务不可用：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  /** strm 管理页「同步到 115」：按 strm 内容 / 目录精确映射夸克网盘节点，deleteAfter 时同步成功后再删夸克原文件 */
  fastify.post("/api/crossdrive/sync-from-strm", { preHandler: [fastify.authenticate] }, async (request) => {
    const body = parse(
      z.object({
        refs: z.array(z.object({ taskId: z.string().trim().min(1), path: z.string().min(1).max(4096) })).min(1, "refs is required").max(100),
        deleteAfter: z.boolean().optional().default(false),
        targetDirId: z.string().trim().optional(),
        targetPath: z.string().trim().optional(),
        /** 目标 115 任务 id（来自任务管理里已挂载的目录） */
        targetTaskId: z.string().trim().optional(),
        targetAccount: z.string().trim().optional(),
      }),
      request.body,
      "body",
    );
    try {
      return await syncStrmRefsTo115(body.refs, body.deleteAfter, {
        targetDirId: body.targetDirId,
        targetPath: body.targetPath,
        targetTaskId: body.targetTaskId,
        targetAccount: body.targetAccount,
      });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `提交同步到 115 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  fastify.post("/api/crossdrive/jobs", { preHandler: [fastify.authenticate] }, async (request) => {
    const body = parse(createBody, request.body, "body");
    let sourceFileId = body.sourceFileId || "";
    let isDir = Boolean(body.isDir);
    let filename = body.title || "";
    let sourcePath = body.path || "";
    let sourceAccount = "";
    const fileSize = -1;

    if (!sourceFileId) {
      if (!body.taskId) throw new HttpError(400, "需要 sourceFileId 或 taskId + path");
      const task = getTask(body.taskId);
      if (!task) throw new HttpError(404, `任务不存在：${body.taskId}`);
      if (task.accountType !== "quark") throw new HttpError(400, "跨盘复制的源目前只支持夸克网盘");
      sourceAccount = task.account;
      const provider = providerForTask(task);
      const full = body.path ? `${task.originPath}/${body.path.replace(/^\/+/, "")}` : task.originPath;
      const node = await provider.resolvePath(full);
      if (!node) throw new HttpError(404, `夸克网盘上找不到：${full}`);
      sourceFileId = node.id;
      isDir = node.isDir;
      filename = body.title || body.path?.split("/").pop() || task.originPath.split("/").pop() || "跨盘复制";
      sourcePath = full;
    }

    try {
      const jobId = await enqueueQuarkTo115({
        sourceFileId,
        isDir,
        sourcePath,
        filename,
        title: body.title || filename,
        fileSize,
        sourceAccount,
        targetTaskId: body.targetTaskId,
        targetAccount: body.targetAccount,
        targetDirId: body.targetDirId,
        targetPath: body.targetPath,
        origin: "manual",
      });
      return { ok: true, job_id: jobId };
    } catch (err) {
      throw new HttpError(502, `提交跨盘复制失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });

  for (const [action, fn] of [
    ["cancel", hubCancelJob],
    ["pause", hubPauseJob],
    ["resume", hubResumeJob],
    ["retry", hubRetryJob],
    ["delete", hubDeleteJob],
  ] as const) {
    fastify.post(`/api/crossdrive/jobs/:id/${action}`, { preHandler: [fastify.authenticate] }, async (request) => {
      const { id } = parse(idParams, request.params, "params");
      try {
        return await fn(id);
      } catch (err) {
        throw new HttpError(502, `跨盘复制服务${action}失败：${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  fastify.post("/api/crossdrive/sync-cookies", { preHandler: [fastify.authenticate] }, async () => {
    try {
      const changed = await ensureCookiesSynced(true);
      const names = listAccounts().map((a) => a.name);
      return { ok: true, changed, accounts: names };
    } catch (err) {
      throw new HttpError(502, `同步 cookie 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  });
}
