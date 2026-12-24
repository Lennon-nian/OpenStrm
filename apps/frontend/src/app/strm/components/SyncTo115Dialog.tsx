"use client";

import { useEffect, useState } from "react";
import { ArrowLeftRight, ChevronRight, Folder, FolderOpen, Loader2, TriangleAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";

/** 清单里最多列这么多条，剩下的只说个数 */
export const SYNC_LIST_MAX = 5;

export interface SyncTargetDir {
  id: string;
  path: string;
}

/** [自定义] strm 页「同步到 115」确认弹框：两种模式（只同步 / 同步后删夸克原文件）+ 可指定 115 目标目录 */
export function SyncTo115Dialog({
  target,
  submitting,
  onCancel,
  onConfirm,
}: {
  /** null = 关着；labels 是给人看的路径；count 是一共几项 */
  target: { labels: string[]; count: number } | null;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: (deleteAfter: boolean, targetDir: SyncTargetDir) => void;
}) {
  const [deleteAfter, setDeleteAfter] = useState(false);
  const [targetDir, setTargetDir] = useState<SyncTargetDir>({ id: "0", path: "" });
  const [browseOpen, setBrowseOpen] = useState(false);
  const [crumb, setCrumb] = useState<Array<{ id: string; name: string }>>([]);
  const [folders, setFolders] = useState<Array<{ id: string; name: string }>>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState("");

  useEffect(() => {
    if (target == null) return;
    setDeleteAfter(false);
    setBrowseOpen(false);
    setBrowseError("");
    // 打开弹框时拉取 115 任务挂载目录作为默认落点
    api.crossdrive
      .defaultTarget()
      .then((r) => setTargetDir({ id: r.targetDirId || "0", path: r.targetPath || "" }))
      .catch(() => setTargetDir({ id: "0", path: "" }));
  }, [target]);

  const loadFolders = async (parent: string) => {
    setBrowseLoading(true);
    setBrowseError("");
    try {
      const r = await api.crossdrive.folders(parent);
      setFolders(r.folders || []);
    } catch (err) {
      setBrowseError(err instanceof Error ? err.message : "读取 115 目录失败");
      setFolders([]);
    } finally {
      setBrowseLoading(false);
    }
  };

  const openBrowse = () => {
    setCrumb([]);
    setBrowseOpen(true);
    void loadFolders("0");
  };

  const enterFolder = (f: { id: string; name: string }) => {
    setCrumb((prev) => [...prev, f]);
    void loadFolders(f.id);
  };

  const goUp = () => {
    const next = crumb.slice(0, -1);
    setCrumb(next);
    void loadFolders(next.length ? next[next.length - 1].id : "0");
  };

  const pickCurrent = () => {
    setTargetDir({ id: crumb.length ? crumb[crumb.length - 1].id : "0", path: crumb.map((c) => c.name).join("/") });
    setBrowseOpen(false);
  };

  return (
    <AlertDialog open={target != null} onOpenChange={(open) => !open && !submitting && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>同步到 115</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3">
              <p>把夸克网盘上的对应资源复制一份到 115，优先秒传，未命中再分段下载上传。进度可在「跨盘复制」页查看。</p>
              <ul className="space-y-0.5 font-mono text-xs text-foreground">
                {(target?.labels ?? []).map((p) => (
                  <li key={p} className="break-all">
                    {p}
                  </li>
                ))}
                {target && target.count > target.labels.length && <li className="text-muted-foreground">…等 {target.count} 项</li>}
              </ul>

              {/* 目标目录：默认 115 任务挂载目录，可浏览改选 */}
              <div className="space-y-1.5 rounded-md border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">保存到 115 的目录</span>
                  <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={() => (browseOpen ? setBrowseOpen(false) : openBrowse())}>
                    {browseOpen ? "收起" : "更改目录"}
                  </Button>
                </div>
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <FolderOpen className="size-3.5 shrink-0" />
                  <span className="break-all font-mono text-foreground">{targetDir.path ? targetDir.path : "115 网盘根目录"}</span>
                </div>

                {browseOpen && (
                  <div className="space-y-1.5 rounded-md bg-muted/50 p-2">
                    <div className="flex flex-wrap items-center gap-1 text-xs">
                      <button type="button" className="underline-offset-2 hover:underline" onClick={() => { setCrumb([]); void loadFolders("0"); }}>
                        根目录
                      </button>
                      {crumb.map((c, i) => (
                        <span key={c.id} className="flex items-center gap-1">
                          <ChevronRight className="size-3 opacity-60" />
                          <button
                            type="button"
                            className="underline-offset-2 hover:underline"
                            onClick={() => {
                              const next = crumb.slice(0, i + 1);
                              setCrumb(next);
                              void loadFolders(c.id);
                            }}
                          >
                            {c.name}
                          </button>
                        </span>
                      ))}
                    </div>
                    <div className="max-h-40 space-y-0.5 overflow-y-auto rounded border bg-background p-1">
                      {browseLoading ? (
                        <div className="flex items-center gap-1.5 p-2 text-xs text-muted-foreground">
                          <Loader2 className="size-3.5 animate-spin" /> 读取中…
                        </div>
                      ) : browseError ? (
                        <div className="p-2 text-xs text-destructive">{browseError}</div>
                      ) : folders.length === 0 ? (
                        <div className="p-2 text-xs text-muted-foreground">此目录下没有子文件夹</div>
                      ) : (
                        folders.map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-muted"
                            onClick={() => enterFolder(f)}
                          >
                            <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="truncate">{f.name}</span>
                          </button>
                        ))
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {crumb.length > 0 && (
                        <Button type="button" variant="ghost" size="sm" onClick={goUp}>
                          返回上级
                        </Button>
                      )}
                      <Button type="button" size="sm" onClick={pickCurrent}>
                        保存到{crumbLabel(crumb)}
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              <div className="space-y-2 pt-1">
                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2 rounded-md border p-3 transition-colors",
                    !deleteAfter ? "border-brand/50 bg-brand/5" : "hover:bg-muted/60",
                  )}
                >
                  <input
                    type="radio"
                    name="sync-to-115-mode"
                    className="mt-0.5"
                    checked={!deleteAfter}
                    onChange={() => setDeleteAfter(false)}
                    disabled={submitting}
                  />
                  <span className="space-y-0.5">
                    <span className="block text-sm font-medium">仅同步到 115（保留夸克资源）</span>
                    <span className="block text-xs text-muted-foreground">只在 115 补一份，夸克网盘上的原文件不动。</span>
                  </span>
                </label>

                <label
                  className={cn(
                    "flex cursor-pointer items-start gap-2 rounded-md border p-3 transition-colors",
                    deleteAfter ? "border-destructive/50 bg-destructive/5" : "hover:bg-muted/60",
                  )}
                >
                  <input
                    type="radio"
                    name="sync-to-115-mode"
                    className="mt-0.5"
                    checked={deleteAfter}
                    onChange={() => setDeleteAfter(true)}
                    disabled={submitting}
                  />
                  <span className="space-y-0.5">
                    <span className="block text-sm font-medium">同步完成后删除夸克原文件</span>
                    <span className="block text-xs text-muted-foreground">等 115 复制成功后，再删除夸克上的对应原文件；同步失败则不会删。</span>
                  </span>
                </label>
              </div>

              {deleteAfter && (
                <p className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-xs font-medium text-destructive">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                  夸克原文件会在同步成功后被删除（可进回收站）。多个 strm 指向同一网盘文件时只删那一个文件，请确认选择无误。
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                按 strm 内容精确定位网盘文件，不按文件名猜；找不到或已被删除的会跳过，不影响其它条目。本地 strm 和 Emby 配置不受影响。
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-2">
          <AlertDialogCancel disabled={submitting}>取消</AlertDialogCancel>
          <AlertDialogAction
            variant={deleteAfter ? "destructive" : "default"}
            onClick={(e) => {
              e.preventDefault();
              onConfirm(deleteAfter, targetDir);
            }}
            disabled={submitting}
          >
            {submitting ? <Loader2 className="size-4 animate-spin" /> : <ArrowLeftRight className="size-4" />}
            {deleteAfter ? "开始同步并删除夸克原文件" : "开始同步"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function crumbLabel(crumb: Array<{ id: string; name: string }>): string {
  return crumb.length ? `「${crumb[crumb.length - 1].name}」` : "根目录";
}
