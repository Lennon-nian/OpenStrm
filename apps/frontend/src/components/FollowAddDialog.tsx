"use client";

/**
 * [自定义] 「加入追更」弹框：不先转存，只把分享现在的内容记为已知，之后新增的文件自动转存到所选任务目录并生成 strm。
 * 资源搜索结果行的「加入追更」、分享详情弹框里的「只加入追更」共用这个弹框。
 * 已经转存到 Strm 管理里的现有文件不会重复转存、也不会被改动。
 */
import { useEffect, useMemo, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ChevronRight, FolderOpen } from "lucide-react";
import type { ShareFollowSummary } from "@openstrm/shared";
import { api, type DirectoryNode, type DriveKind } from "@/lib/api";
import { DRIVE_FULL_LABEL, accountLabel } from "@/lib/drive";
import { DEFAULT_FOLLOW_INTERVAL, FOLLOW_INTERVALS, followCaveat } from "@/lib/follow";
import { apiErrorMessage } from "@/lib/axios";
import { toast } from "sonner";
import type { TaskOption } from "@/components/SaveToDriveDialog";

interface FollowAddDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  shareUrl: string;
  /** 分享提取码（搜索结果带的；已经拼在链接里的不用再给） */
  receiveCode?: string;
  /** 分享是哪家网盘的：只列同类账号的任务 */
  kind?: DriveKind;
  /** 追更盯的目录：分享里的当前目录 id（根目录是 "0"）与展示路径 */
  watchCid?: string;
  watchPath?: string;
  /** 订阅名 */
  name?: string;
  onAdded?: (follow: ShareFollowSummary) => void;
}

export function FollowAddDialog({
  open,
  onOpenChange,
  shareUrl,
  receiveCode,
  kind,
  watchCid,
  watchPath,
  name,
  onAdded,
}: FollowAddDialogProps) {
  const [tasks, setTasks] = useState<TaskOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [subSegments, setSubSegments] = useState<string[]>([]);
  const [subdirs, setSubdirs] = useState<DirectoryNode[]>([]);
  const [subdirLoading, setSubdirLoading] = useState(false);
  const [interval, setIntervalMinutes] = useState(String(DEFAULT_FOLLOW_INTERVAL));
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setSubSegments([]);
    api.tasks
      .list()
      .then((rows) => {
        if (cancelled) return;
        const list: TaskOption[] = (Array.isArray(rows) ? rows : []).filter((t) => !kind || !t.accountType || t.accountType === kind);
        setTasks(list);
        setSelectedTaskId((prev) => (prev && list.some((t) => t.id === prev) ? prev : (list[0]?.id ?? "")));
      })
      .catch(() => {
        if (!cancelled) toast.error("加载任务列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, kind]);

  const selectedTask = useMemo(() => tasks.find((t) => t.id === selectedTaskId), [tasks, selectedTaskId]);
  const taskInvalid = Boolean(selectedTask && (!selectedTask.targetPath || !selectedTask.strmPrefix));
  const taskAccount = selectedTask?.account;
  const taskOriginPath = selectedTask?.originPath;

  useEffect(() => {
    if (!open || !selectedTaskId || taskAccount == null || taskOriginPath == null) return;
    let cancelled = false;
    const fullPath = subSegments.length ? `${taskOriginPath}/${subSegments.join("/")}` : taskOriginPath;
    setSubdirLoading(true);
    api.directory
      .remote(taskAccount, fullPath)
      .then((dirs) => {
        if (!cancelled) setSubdirs(dirs ?? []);
      })
      .catch(() => {
        if (!cancelled) setSubdirs([]);
      })
      .finally(() => {
        if (!cancelled) setSubdirLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedTaskId, taskAccount, taskOriginPath, subSegments]);

  const handleSelectTask = (id: string) => {
    setSelectedTaskId(id);
    setSubSegments([]);
  };

  const handleConfirm = async () => {
    if (!selectedTaskId || taskInvalid || submitting) return;
    setSubmitting(true);
    try {
      const created = await api.follow.create({
        shareUrl,
        ...(receiveCode ? { receiveCode } : {}),
        watchCid: watchCid || "0",
        watchPath: watchPath || "",
        taskId: selectedTaskId,
        subPath: subSegments.join("/"),
        intervalMinutes: Number(interval),
        name: name || "",
      });
      toast.success("已加入追更：现有内容不会重复转存，之后新增自动转到所选任务目录并生成 strm");
      onAdded?.(created);
      onOpenChange(false);
    } catch (err) {
      toast.error(apiErrorMessage(err, "加入追更失败"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] flex-col">
        <DialogHeader>
          <DialogTitle>加入追更</DialogTitle>
          <DialogDescription>不用先转存：把分享里现有内容记为已知，之后新增文件自动转存到所选任务目录并生成 strm。</DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto min-h-0 space-y-4 py-2">
          <div className="rounded-md border border-brand/30 bg-brand/5 p-3 text-xs text-muted-foreground">
            Strm 管理里已经转存的文件不会动，也不会重复转存现有内容；只有分享之后新增的文件会被自动转存并生成 strm。
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium">追更到哪个任务</label>
            {loading ? (
              <div className="text-sm text-muted-foreground">加载中...</div>
            ) : tasks.length === 0 ? (
              <div className="text-sm text-muted-foreground">
                {kind
                  ? `没有${DRIVE_FULL_LABEL[kind]}账号的任务，请先到首页用同类账号创建一个指向目标目录的任务。`
                  : "暂无任务，请先到首页创建一个指向你希望保存到的网盘目录的任务。"}
              </div>
            ) : (
              <Select value={selectedTaskId} onValueChange={handleSelectTask}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="选择任务" />
                </SelectTrigger>
                <SelectContent>
                  {tasks.map((t) => (
                    <SelectItem key={t.id} value={t.id}>
                      {accountLabel(t.account, t.accountType)} · {t.originPath} → {t.targetPath || "(未配置)"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {taskInvalid && <div className="text-xs text-destructive">所选任务缺少 targetPath 或 strmPrefix</div>}
          </div>

          {selectedTask && !taskInvalid && (
            <div className="space-y-2">
              <label className="text-sm font-medium">追更落点（可进入子目录）</label>
              <div className="border rounded-md overflow-hidden">
                <div className="flex items-center gap-1 px-3 py-2 text-xs bg-muted/40 border-b flex-wrap min-w-0">
                  <button
                    type="button"
                    onClick={() => setSubSegments([])}
                    className={`hover:text-foreground truncate max-w-[240px] ${
                      subSegments.length === 0 ? "font-medium text-foreground cursor-default" : "underline cursor-pointer"
                    }`}
                    title={selectedTask.originPath}
                  >
                    {selectedTask.originPath}
                  </button>
                  {subSegments.map((seg, idx) => (
                    <span key={idx} className="flex items-center gap-1 min-w-0">
                      <ChevronRight className="h-3 w-3 shrink-0" />
                      <button
                        type="button"
                        onClick={() => setSubSegments((prev) => prev.slice(0, idx + 1))}
                        className={`hover:text-foreground truncate max-w-[120px] ${
                          idx === subSegments.length - 1 ? "font-medium text-foreground cursor-default" : "underline cursor-pointer"
                        }`}
                        title={seg}
                      >
                        {seg}
                      </button>
                    </span>
                  ))}
                </div>
                <div className="max-h-[180px] overflow-auto">
                  {subdirLoading ? (
                    <div className="p-3 text-center text-xs text-muted-foreground">加载中...</div>
                  ) : subdirs.length === 0 ? (
                    <div className="p-3 text-center text-xs text-muted-foreground">此目录下没有子文件夹</div>
                  ) : (
                    <ul className="py-1">
                      {subdirs.map((d) => (
                        <li key={d.id}>
                          <button
                            type="button"
                            onClick={() => setSubSegments((prev) => [...prev, d.name])}
                            className="w-full flex items-center gap-2 px-3 py-1.5 hover:bg-accent text-left text-sm"
                          >
                            <FolderOpen className="h-4 w-4 text-warning shrink-0" />
                            <span className="truncate">{d.name}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">检查间隔</span>
            <Select value={interval} onValueChange={setIntervalMinutes}>
              <SelectTrigger size="sm" className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {FOLLOW_INTERVALS.map((o) => (
                  <SelectItem key={o.value} value={String(o.value)}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {followCaveat(kind) && <div className="rounded-md border border-warning/40 bg-warning/5 p-3 text-xs text-warning">{followCaveat(kind)}</div>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button onClick={() => void handleConfirm()} disabled={!selectedTaskId || taskInvalid || loading || submitting}>
            {submitting ? "加入中..." : "确认加入追更"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
