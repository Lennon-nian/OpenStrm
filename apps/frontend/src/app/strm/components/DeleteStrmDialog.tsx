"use client";

import { useEffect, useState } from "react";
import { Loader2, TriangleAlert } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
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

/** 清单里最多列这么多条，剩下的只说个数 */
export const DELETE_LIST_MAX = 5;

/** 页面级的删除确认：五个入口（选择栏 / 行 / 详情 / 体检 / 校验）共用这一个 */
export function DeleteStrmDialog({
  target,
  deleting,
  onCancel,
  onConfirm,
}: {
  /** label 是标题里那半句（「所选 3 项」）；paths 是清单的前几条，写成给人看的路径；count 是一共几项。null = 关着 */
  target: { label: string; paths: string[]; count: number } | null;
  deleting: boolean;
  onCancel: () => void;
  /** deleteCloud：是否连带删除网盘里的视频原文件 */
  onConfirm: (deleteCloud: boolean) => void;
}) {
  // [自定义] 删除云盘勾选项：每次弹框打开都重置为「不勾」，避免上次的选择残留导致误删
  const [deleteCloud, setDeleteCloud] = useState(false);
  useEffect(() => {
    if (target != null) setDeleteCloud(false);
  }, [target]);

  return (
    <AlertDialog open={target != null} onOpenChange={(open) => !open && !deleting && onCancel()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="break-all">删除{target?.label}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>会从本地目录里删除（目录连同里面的内容一起删），网盘里的文件默认不受影响。</p>
              <ul className="space-y-0.5 font-mono text-xs text-foreground">
                {(target?.paths ?? []).map((p) => (
                  <li key={p} className="break-all">
                    {p}
                  </li>
                ))}
                {target && target.count > target.paths.length && <li className="text-muted-foreground">…等 {target.count} 项</li>}
              </ul>

              {/* [自定义] 连带删除网盘资源的勾选框 */}
              <label className="mt-3 flex cursor-pointer items-start gap-2 rounded-md border p-3">
                <Checkbox
                  id="delete-cloud"
                  className="mt-0.5"
                  checked={deleteCloud}
                  onCheckedChange={(v) => setDeleteCloud(v === true)}
                  disabled={deleting}
                />
                <span className="space-y-1">
                  <span className="block text-sm font-medium">同时删除网盘里的视频原文件</span>
                  <span className="block text-xs text-muted-foreground">按 strm 内容定位网盘文件，115 / 夸克会进回收站；指向同一网盘文件的多个 strm 只会删那一个文件。</span>
                </span>
              </label>

              {deleteCloud && (
                <p className="flex items-start gap-2 rounded-md bg-destructive/10 p-2 text-xs font-medium text-destructive">
                  <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                  将连带删除网盘上的原文件，操作不可撤销（网盘回收站除外）。请确认这些 strm 指向的正是你要删的资源。
                </p>
              )}

              <p className="font-medium text-destructive">此操作无法撤销。</p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="gap-2">
          <AlertDialogCancel disabled={deleting}>取消</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={(e) => {
              e.preventDefault();
              onConfirm(deleteCloud);
            }}
            disabled={deleting}
          >
            {deleting ? <Loader2 className="size-4 animate-spin" /> : "删除"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
