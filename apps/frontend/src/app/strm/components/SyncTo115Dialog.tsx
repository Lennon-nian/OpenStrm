"use client";

import { useEffect, useState } from "react";
import { ArrowLeftRight, Loader2, TriangleAlert } from "lucide-react";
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
import { cn } from "@/lib/utils";

/** 清单里最多列这么多条，剩下的只说个数 */
export const SYNC_LIST_MAX = 5;

/** [自定义] strm 页「同步到 115」确认弹框：两种模式（只同步 / 同步后删夸克原文件） */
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
  onConfirm: (deleteAfter: boolean) => void;
}) {
  const [deleteAfter, setDeleteAfter] = useState(false);
  useEffect(() => {
    if (target != null) setDeleteAfter(false);
  }, [target]);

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
              onConfirm(deleteAfter);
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
