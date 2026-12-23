"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { api } from "@/lib/api";
import { usePolling } from "./use-polling";

const REFRESH_MS = 15_000;
const ACTIVE = new Set(["pending", "running", "queued", "paused"]);

/** 侧栏「跨盘复制」的角标：正在跑的任务数 */
export function useCrossDriveAttentionCount(): number {
  const pathname = usePathname();
  const [count, setCount] = useState(0);

  const load = useCallback(
    () =>
      api.crossdrive
        .jobs(50)
        .then((r) => setCount((r.jobs || []).filter((j) => ACTIVE.has(j.status)).length))
        .catch(() => {
          /* hub 没起来就不显示角标 */
        }),
    [],
  );

  useEffect(() => {
    void load();
  }, [pathname, load]);
  usePolling(load, REFRESH_MS);

  return count;
}
