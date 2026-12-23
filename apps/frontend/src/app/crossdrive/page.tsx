"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, RefreshCw, RotateCcw, Trash2, XCircle, AlertTriangle, CheckCircle2, Loader2, Link2 } from "lucide-react";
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

function statusBadge(job: CrossDriveJob) {
  const s = job.status;
  if (s === "completed") return <Badge variant="outline" className="border-green-500/40 text-green-600"><CheckCircle2 className="mr-1 size-3" />完成</Badge>;
  if (s === "failed") return <Badge variant="outline" className="border-destructive/40 text-destructive"><AlertTriangle className="mr-1 size-3" />失败</Badge>;
  if (s === "cancelled") return <Badge variant="secondary">已取消</Badge>;
  if (s === "paused") return <Badge variant="secondary">已暂停</Badge>;
  return <Badge variant="outline" className="border-brand/40 text-brand"><Loader2 className="mr-1 size-3 animate-spin" />{s === "pending" || s === "queued" ? "排队中" : "进行中"}</Badge>;
}

export default function CrossDrivePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [jobs, setJobs] = useState<CrossDriveJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);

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

  const activeCount = useMemo(() => jobs.filter((j) => ACTIVE.has(j.status)).length, [jobs]);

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
                return (
                  <TableRow key={job.id}>
                    <TableCell className="max-w-xs">
                      <div className="truncate font-medium" title={job.title || job.filename}>{job.title || job.filename || `#${job.id}`}</div>
                      <div className="truncate text-xs text-muted-foreground" title={job.source_path}>{job.source_path}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {job.delete_after && <Badge variant="outline" className="border-destructive/40 text-[10px] text-destructive">同步后删夸克</Badge>}
                        {job.status_detail && <span className="truncate text-xs text-muted-foreground">{job.status_detail}</span>}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs">
                      {job.source_provider} → {job.target_provider}
                    </TableCell>
                    <TableCell className="min-w-[160px]">
                      <div className="mb-1">{statusBadge(job)}</div>
                      {ACTIVE.has(job.status) && (
                        <div className="flex items-center gap-2">
                          <ProgressBar percent={pct} running className="w-28" />
                          <span className="text-xs tabular-nums text-muted-foreground">{pct}%</span>
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{formatSize(job.file_size)}</TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-1">
                        {ACTIVE.has(job.status) ? (
                          <Button variant="ghost" size="icon" title="取消" disabled={busy} onClick={() => void act(job.id, api.crossdrive.cancel, "取消")}>
                            <XCircle className="size-4" />
                          </Button>
                        ) : job.status === "failed" || job.status === "cancelled" ? (
                          <Button variant="ghost" size="icon" title="重试" disabled={busy} onClick={() => void act(job.id, api.crossdrive.retry, "重试")}>
                            <RotateCcw className="size-4" />
                          </Button>
                        ) : null}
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
    </div>
  );
}
