"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  RefreshCw,
  RotateCcw,
  Trash2,
  XCircle,
  Pause,
  Play,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Link2,
  FileWarning,
} from "lucide-react";
import { toast } from "sonner";
import { api, type CrossDriveJob } from "@/lib/api";
import { apiErrorMessage } from "@/lib/axios";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ProgressBar } from "@/components/progress-bar";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { usePolling } from "@/hooks/use-polling";

type Status = { available: boolean; quarkReady: boolean; target115Ready: boolean; reason?: string };

const ACTIVE = new Set(["pending", "running", "queued", "paused"]);

function formatSize(n?: number): string {
  if (!n || n <= 0) return "-";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

/** 是否「部分完成」：hub 文件夹任务有文件失败时 status 仍是 completed，但 result 里标了 partial / 有失败计数 */
function isPartial(job: CrossDriveJob): boolean {
  const resultStatus = String(job.result?.status ?? "").toLowerCase();
  return Boolean(job.partial || resultStatus === "partial" || Number(job.failure_count ?? 0) > 0);
}

function hasFailures(job: CrossDriveJob): boolean {
  return Boolean((job.failures && job.failures.length > 0) || Number(job.failure_count ?? 0) > 0 || job.status === "failed" || job.error_message);
}

/** 把上游原始错误翻成「原因 + 为什么 + 怎么办」，弹窗里直接看明白 */
function explainFailure(message?: string): { reason: string; hint: string } {
  const t = String(message || "");
  if (/下载不完整|分段下载不完整|下载地址|文件可能已被清理|404|41004|不存在|已删除|已失效/.test(t)) {
    return {
      reason: "夸克源文件已不存在或直链失效",
      hint: "夸克网盘上可能已经没有这个文件（被删除、替换或分享已失效），清单里记录的大小对不上。请先到夸克网盘确认文件还在不在；若已不在，重新转存新分享后再同步，不必反复重试。",
    };
  }
  if (/登录已失效|Cookie|require login|未登录|32011/i.test(t)) {
    return { reason: "夸克登录态失效", hint: "到「账户」页更新 Cookie，或点右上角「同步 Cookie」后重试。" };
  }
  if (/频繁|风控|安全验证|429/.test(t)) {
    return { reason: "夸克限流 / 风控", hint: "稍后再试，避免短时间内连续触发风控。" };
  }
  if (/空间不足|磁盘|No space/i.test(t)) {
    return { reason: "暂存磁盘空间不足", hint: "清理跨盘复制暂存目录所在磁盘的空间后再重试。" };
  }
  return { reason: "上游返回错误", hint: "请查看下方原始错误；若夸克上已没有该文件，重新转存后再同步。" };
}

function StatusBadge({ job }: { job: CrossDriveJob }) {
  if (isPartial(job) && job.status === "completed") {
    return (
      <Badge variant="outline" className="border-warning/40 text-warning">
        <AlertTriangle className="mr-1 size-3" />部分完成
      </Badge>
    );
  }
  const s = job.status;
  if (s === "completed") return <Badge variant="outline" className="border-green-500/40 text-green-600"><CheckCircle2 className="mr-1 size-3" />完成</Badge>;
  if (s === "failed") return <Badge variant="outline" className="border-destructive/40 text-destructive"><AlertTriangle className="mr-1 size-3" />失败</Badge>;
  if (s === "cancelled") return <Badge variant="secondary">已取消</Badge>;
  if (s === "paused") return <Badge variant="secondary">已暂停</Badge>;
  return <Badge variant="outline" className="border-brand/40 text-brand"><Loader2 className="mr-1 size-3 animate-spin" />{s === "pending" || s === "queued" ? "排队中" : "进行中"}</Badge>;
}

function FailureDialog({ job, onClose }: { job: CrossDriveJob; onClose: () => void }) {
  const failures = job.failures ?? [];
  const first = failures[0];
  const count = job.failure_count || failures.length;
  const sourceNote =
    job.delete_intent?.detail
      ? `夸克源文件处理：${job.delete_intent.detail}`
      : job.delete_after
        ? "任务仍在进行，完成后才会判断是否删源；有失败时不会动夸克文件。"
        : "本任务未开启同步后删夸克原文件，夸克网盘文件未动。";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="max-h-[80vh] w-full max-w-2xl space-y-4 overflow-y-auto rounded-xl border bg-background p-6 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="flex items-center gap-2 text-lg font-semibold text-destructive">
              <FileWarning className="size-5" />查看失败原因
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">{job.title || job.filename || `#${job.id}`}</p>
          </div>
          <Button variant="ghost" size="sm" onClick={onClose}>关闭</Button>
        </div>

        <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm">
          {job.status_detail || job.error_message || "同步未完成"}
        </div>

        {failures.length > 0 && first && (
          <div className="space-y-1 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm">
            <div className="font-medium text-warning">判断原因：{explainFailure(first.message).reason}</div>
            <div className="text-muted-foreground">为什么失败：{explainFailure(first.message).hint}</div>
          </div>
        )}

        <div className="space-y-2">
          <div className="text-sm font-medium">失败文件明细（共 {count || failures.length} 个）</div>
          {failures.length === 0 ? (
            <div className="rounded-lg border p-3 text-sm text-muted-foreground">
              {job.status_detail || job.error_message || "上游没有返回具体失败文件明细"}
            </div>
          ) : (
            <div className="divide-y rounded-lg border">
              {failures.map((f, idx) => (
                <div key={idx} className="space-y-1 p-3 text-sm">
                  <div className="font-mono text-xs break-all">{idx + 1}. {f.rel_path || "(未知路径)"}</div>
                  <div className="break-all text-destructive">{f.message || "无详细错误"}</div>
                  <div className="text-xs text-muted-foreground">原因：{explainFailure(f.message).reason}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-lg border bg-muted/40 p-3 text-xs text-muted-foreground">{sourceNote}</div>

        <div className="flex justify-end">
          <Button variant="outline" size="sm" onClick={onClose}>我知道了</Button>
        </div>
      </div>
    </div>
  );
}

export default function CrossDrivePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [jobs, setJobs] = useState<CrossDriveJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [detailJob, setDetailJob] = useState<CrossDriveJob | null>(null);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [st, js] = await Promise.all([api.crossdrive.status(), api.crossdrive.jobs(50)]);
      setStatus(st);
      setJobs(js.jobs || []);
    } catch (err) {
      if (!silent) toast.error(apiErrorMessage(err, "加载跨盘复制状态失败"));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);
  usePolling(() => void load(true), 5000);

  const activeCount = useMemo(() => jobs.filter((j) => ACTIVE.has(j.status) && j.status !== "paused").length, [jobs]);
  const pausedCount = useMemo(() => jobs.filter((j) => j.status === "paused").length, [jobs]);

  const act = async (id: number, fn: (id: number) => Promise<{ ok: boolean; msg?: string }>, label: string) => {
    setBusyId(id);
    try {
      const r = await fn(id);
      if (!r.ok) toast.error(r.msg || `${label}失败`);
      else toast.success(`${label}成功`);
      await load(true);
    } catch (err) {
      toast.error(apiErrorMessage(err, `${label}失败`));
    } finally {
      setBusyId(null);
    }
  };

  const syncCookies = async () => {
    setSyncing(true);
    try {
      await api.crossdrive.syncCookies();
      toast.success("已把 OpenStrm 的网盘 Cookie 同步到跨盘复制服务");
      await load(true);
    } catch (err) {
      toast.error(apiErrorMessage(err, "同步 Cookie 失败"));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="跨盘复制"
        icon={ArrowLeftRight}
        description="把夸克网盘的资源补一份到 115 网盘：优先秒传（零流量），未命中再分段下载上传。可在「strm 管理」里点「同步到 115」（可选同步后删夸克原文件），也可转存夸克资源时勾选「同时复制到 115」自动排入。"
        actions={
          <>
            <Button variant="outline" size="sm" onClick={() => void syncCookies()} disabled={syncing || !status?.available}>
              <Link2 className="mr-1 size-4" />{syncing ? "同步中…" : "同步 Cookie"}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              <RefreshCw className="mr-1 size-4" />刷新
            </Button>
          </>
        }
      />

      {status && !status.available && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <div className="flex items-center gap-2 font-medium text-destructive"><AlertTriangle className="size-4" />跨盘复制服务未就绪</div>
          <p className="mt-1 text-muted-foreground">{status.reason || "115-media-hub 容器未启动"}。转存和 strm 生成不受影响，只是「同时复制到 115」暂不可用。</p>
        </div>
      )}
      {status?.available && (!status.quarkReady || !status.target115Ready) && (
        <div className="rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
          夸克源可用：{status.quarkReady ? "是" : "否"}；115 目标可用：{status.target115Ready ? "是" : "否"}。可点「同步 Cookie」后再试，或到「账户」页确认两个网盘账号已登录。
        </div>
      )}

      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span>任务总数 {jobs.length}</span>
        <span>·</span>
        <span>进行中 {activeCount}</span>
        {pausedCount > 0 && (
          <>
            <span>·</span>
            <span>已暂停 {pausedCount}</span>
          </>
        )}
      </div>

      <div className="rounded-lg border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>资源</TableHead>
              <TableHead>方向</TableHead>
              <TableHead>状态 / 进度</TableHead>
              <TableHead>大小</TableHead>
              <TableHead className="text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow><TableCell colSpan={5} className="py-8 text-center text-muted-foreground">加载中…</TableCell></TableRow>
            ) : jobs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-12 text-center text-muted-foreground">
                  还没有跨盘复制任务。转存夸克资源时勾选「同时复制到 115」即可自动排入。
                </TableCell>
              </TableRow>
            ) : (
              jobs.map((job) => {
                const pct = job.progress_percent ?? (job.status === "completed" ? 100 : 0);
                const busy = busyId === job.id;
                const partial = isPartial(job) && job.status === "completed";
                return (
                  <TableRow key={job.id}>
                    <TableCell className="max-w-xs">
                      <div className="truncate font-medium" title={job.title || job.filename}>{job.title || job.filename || `#${job.id}`}</div>
                      <div className="truncate text-xs text-muted-foreground" title={job.source_path}>{job.source_path}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {job.delete_after && <Badge variant="outline" className="border-destructive/40 text-[10px] text-destructive">同步后删夸克</Badge>}
                        {job.status_detail && (
                          <span className={`truncate text-xs ${partial ? "text-destructive" : "text-muted-foreground"}`} title={job.status_detail}>{job.status_detail}</span>
                        )}
                        {hasFailures(job) && (
                          <button
                            type="button"
                            className="shrink-0 text-xs text-destructive underline underline-offset-2 hover:opacity-80"
                            onClick={() => setDetailJob(job)}
                          >
                            查看失败原因{job.failure_count ? ` (${job.failure_count})` : ""}
                          </button>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {job.source_provider} → {job.target_provider}
                    </TableCell>
                    <TableCell className="min-w-[160px]">
                      <div className="mb-1"><StatusBadge job={job} /></div>
                      {ACTIVE.has(job.status) && (
                        <div className="flex items-center gap-2">
                          <ProgressBar percent={pct} running={job.status !== "paused"} className="w-28" />
                          <span className="text-xs tabular-nums text-muted-foreground">{pct}%</span>
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{formatSize(job.file_size)}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        {ACTIVE.has(job.status) && job.status !== "paused" ? (
                          <>
                            <Button variant="ghost" size="sm" title="暂停（保留断点，可继续）" disabled={busy} onClick={() => void act(job.id, api.crossdrive.pause, "暂停")}>
                              <Pause className="mr-1 size-3.5" />暂停
                            </Button>
                            <Button variant="ghost" size="icon" title="取消" disabled={busy} onClick={() => void act(job.id, api.crossdrive.cancel, "取消")}>
                              <XCircle className="size-4" />
                            </Button>
                          </>
                        ) : job.status === "paused" ? (
                          <>
                            <Button variant="outline" size="sm" className="border-emerald-500/40 text-emerald-600" title="继续（从断点续传）" disabled={busy} onClick={() => void act(job.id, api.crossdrive.resume, "继续")}>
                              <Play className="mr-1 size-3.5" />继续
                            </Button>
                            <Button variant="ghost" size="icon" title="取消" disabled={busy} onClick={() => void act(job.id, api.crossdrive.cancel, "取消")}>
                              <XCircle className="size-4" />
                            </Button>
                          </>
                        ) : job.status === "failed" || job.status === "cancelled" ? (
                          <Button variant="ghost" size="icon" title="重试" disabled={busy} onClick={() => void act(job.id, api.crossdrive.retry, "重试")}>
                            <RotateCcw className="size-4" />
                          </Button>
                        ) : null}
                        {hasFailures(job) && (
                          <Button variant="outline" size="sm" className="border-destructive/40 text-destructive" onClick={() => setDetailJob(job)}>
                            <FileWarning className="mr-1 size-4" />查看失败原因
                          </Button>
                        )}
                        <Button variant="ghost" size="icon" title="删除记录" disabled={busy} onClick={() => void act(job.id, api.crossdrive.remove, "删除记录")}>
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      {detailJob && <FailureDialog job={detailJob} onClose={() => setDetailJob(null)} />}
    </div>
  );
}
