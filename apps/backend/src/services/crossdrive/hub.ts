/**
 * 115-media-hub 跨盘复制服务的 HTTP 客户端。
 *
 * hub 是一个独立容器（默认 http://115-media-hub:18080，走 openstrm_default 内网），
 * 用 session cookie 鉴权（POST /login 拿 Set-Cookie）。这里把登录、任务增删查、
 * cookie 同步封装成 OpenStrm 后端的轻量桥接，不碰 hub 的业务代码。
 *
 * 环境变量：
 *   CROSSDRIVE_HUB_URL       hub 地址，默认 http://115-media-hub:18080
 *   CROSSDRIVE_HUB_USERNAME  登录用户名，默认 admin
 *   CROSSDRIVE_HUB_PASSWORD  登录密码，默认 admin123
 */
import { moduleLogger } from "../../lib/logger.js";

const log = moduleLogger("crossdrive");

export interface HubJob {
  id: number;
  title: string;
  source_provider: string;
  target_provider: string;
  source_file_id: string;
  source_is_dir?: boolean;
  source_path: string;
  target_path: string;
  filename: string;
  file_size: number;
  status: string;
  status_detail?: string;
  progress_percent?: number;
  phase?: string;
  result_json?: string;
  created_at?: string;
  updated_at?: string;
  [key: string]: unknown;
}

export interface HubCapabilities {
  ok: boolean;
  providers: Array<{ name: string; label: string; enabled: boolean; configured: boolean; can_be_source: boolean; can_be_target: boolean }>;
  combinations: Array<{ source: string; source_label: string; target: string; target_label: string; available: boolean }>;
}

export interface CreateHubJobPayload {
  source_provider: string;
  target_provider: string;
  source_file_id: string;
  source_is_dir?: boolean;
  source_path?: string;
  target_dir_id?: string;
  target_savepath?: string;
  target_path?: string;
  filename?: string;
  title?: string;
  file_size?: number;
  origin?: string;
  origin_ref?: string;
  /** 任务级源端 cookie（多夸克账号场景）：空则 hub 回退全局 settings */
  source_cookie?: string;
  /** 任务级目标端 cookie（多 115 账号场景）：空则 hub 回退全局 settings */
  target_cookie?: string;
}

export function hubBaseUrl(): string {
  return (process.env.CROSSDRIVE_HUB_URL || "http://115-media-hub:18080").replace(/\/+$/, "");
}

let sessionCookie = "";
let loggedInAt = 0;
const SESSION_TTL_MS = 10 * 60 * 1000;

async function ensureLogin(): Promise<string> {
  if (sessionCookie && Date.now() - loggedInAt < SESSION_TTL_MS) return sessionCookie;
  const user = process.env.CROSSDRIVE_HUB_USERNAME || "admin";
  const pass = process.env.CROSSDRIVE_HUB_PASSWORD || "admin123";
  const resp = await fetch(`${hubBaseUrl()}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: user, password: pass }),
    signal: AbortSignal.timeout(15_000),
  });
  const setCookie = resp.headers.get("set-cookie") || "";
  const m = setCookie.match(/(?:^|,\s*)(session=[^;]+)/);
  const body = (await resp.json().catch(() => ({}))) as { ok?: boolean; msg?: string };
  if (!resp.ok || !body.ok || !m) {
    throw new Error(`hub 登录失败：${body.msg || `HTTP ${resp.status}`}`);
  }
  sessionCookie = m[1];
  loggedInAt = Date.now();
  return sessionCookie;
}

/** 带 session 调 hub；401 自动重登一次 */
async function hubRequest<T>(path: string, init: RequestInit = {}, retry = true): Promise<T> {
  const cookie = await ensureLogin();
  const resp = await fetch(`${hubBaseUrl()}${path}`, {
    ...init,
    headers: {
      Cookie: cookie,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
    signal: init.signal ?? AbortSignal.timeout(30_000),
  });
  if (resp.status === 401 && retry) {
    sessionCookie = "";
    return hubRequest<T>(path, init, false);
  }
  const data = (await resp.json().catch(() => ({}))) as T & { ok?: boolean; msg?: string };
  if (!resp.ok) throw new Error(data.msg || `hub HTTP ${resp.status}`);
  return data;
}

export async function hubCapabilities(): Promise<HubCapabilities> {
  return hubRequest<HubCapabilities>("/cross_copy/capabilities");
}

export async function hubCreateJob(payload: CreateHubJobPayload): Promise<{ ok: boolean; job_id: number; msg?: string }> {
  return hubRequest<{ ok: boolean; job_id: number; msg?: string }>("/cross_copy/jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function hubGetJob(id: number): Promise<{ ok: boolean; job: HubJob }> {
  return hubRequest<{ ok: boolean; job: HubJob }>(`/cross_copy/jobs/${id}`);
}

export async function hubListJobs(limit = 50): Promise<{ ok: boolean; jobs: HubJob[]; counts?: Record<string, number> }> {
  return hubRequest<{ ok: boolean; jobs: HubJob[]; counts?: Record<string, number> }>(`/cross_copy/jobs?limit=${limit}`);
}

export async function hubCancelJob(id: number): Promise<{ ok: boolean; msg?: string }> {
  return hubRequest<{ ok: boolean; msg?: string }>(`/cross_copy/jobs/${id}/cancel`, { method: "POST" });
}

/** [自定义] 暂停运行中的任务（hub 保留断点，可从暂停处继续） */
export async function hubPauseJob(id: number): Promise<{ ok: boolean; msg?: string }> {
  return hubRequest<{ ok: boolean; msg?: string }>(`/cross_copy/jobs/${id}/pause`, { method: "POST" });
}

/** [自定义] 继续已暂停的任务，从断点续传 */
export async function hubResumeJob(id: number): Promise<{ ok: boolean; msg?: string }> {
  return hubRequest<{ ok: boolean; msg?: string }>(`/cross_copy/jobs/${id}/resume`, { method: "POST" });
}

export async function hubRetryJob(id: number): Promise<{ ok: boolean; msg?: string }> {
  return hubRequest<{ ok: boolean; msg?: string }>(`/cross_copy/jobs/${id}/retry`, { method: "POST" });
}

export async function hubDeleteJob(id: number): Promise<{ ok: boolean; msg?: string }> {
  return hubRequest<{ ok: boolean; msg?: string }>(`/cross_copy/jobs/${id}/delete`, { method: "POST" });
}

/**
 * 把 OpenStrm 当前两个网盘的 cookie 同步到 hub，避免用户在两处各配一次。
 * 只在 cookie 真的变了时才写，免得每次转存都触发 hub 的设置保存。
 */
let lastSyncedCookies = "";
export async function syncCookiesToHub(cookies: { quark?: string; "115"?: string }, force = false): Promise<boolean> {
  const sig = `${cookies.quark || ""}\n${cookies["115"] || ""}`;
  if (!force && sig === lastSyncedCookies) return false;
  const patch: Record<string, string> = {};
  if (cookies.quark) patch.cookie_quark = cookies.quark;
  if (cookies["115"]) patch.cookie_115 = cookies["115"];
  if (Object.keys(patch).length === 0) return false;
  await hubRequest("/save_settings", { method: "POST", body: JSON.stringify(patch) });
  lastSyncedCookies = sig;
  log.info("已将 OpenStrm 的网盘 cookie 同步到 115-media-hub");
  return true;
}
