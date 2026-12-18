# 云下载加任务：上传 / 拖拽 .torrent 种子

> 2026-12-18 起草并实施。

## 起因

用户反馈云下载的加任务对话框只能贴链接，不能像 115 网页版一样上传 `.torrent` 种子文件；希望支持把种子文件拖进来、或点按上传，解析后填入链接框，再照常提交。

## 方案

- 后端新增只读解析服务 `services/cloud-115/torrent.ts`：纯 bencode 解码（无第三方依赖，`node:crypto` 算 SHA-1），按 `info` 的原始字节算 v1 info hash，读出名称（优先 `name.utf-8`）、分片、文件数 / 体积、tracker 列表（去重、最多 20 个、只收 http(s)/udp/ws(s)）、私有标记，拼成 `magnet:?xt=urn:btih:…&dn=…&tr=…`。纯 v2 种子（没有 `pieces`）明确返回 400，不生成 115 不认的磁力。异常统一 `HttpError(400, …, { code: "INVALID_TORRENT" })`。
- 路由 `POST /api/115/offline/torrent`（`routes/cloud/offline.ts`）：登录鉴权，正文 `{ filename?, data }`，`data` 是种子的标准 base64，限制解码后 4 MB（路由 bodyLimit 6 MB、zod 上限 6,000,000 字符），不访问 115。
- 前端 API `lib/api.ts` 增加 `offline.parseTorrent()` 和 `OfflineTorrentResult` 类型。
- 纯函数放 `lib/offline.ts`：`isTorrentFile`、`fileToBase64`（分块）、`appendOfflineLinks`（保留原行、只去重完全相同的整行、空行不计重复）。
- 对话框 `AddOfflineTaskDialog.tsx`（云下载页与搜索页共用）：
  - 链接框下方增加虚线上传区：点击选文件（多选）、把文件拖到对话框任意位置都能解析；也接受把链接文字拖到上传区（按 `splitOfflineText` 拆）。
  - 解析结果追加到链接框并去重，提交前仍可编辑；解析期间禁用提交和再次上传。
  - 单个文件超过 4 MB、空文件、非 `.torrent`、解析失败逐个 toast 提示；私有种子（PT）额外提醒 tracker 里的 passkey 会随磁力交给 115；种子不带 tracker 时提示走 DHT。

### 不做

- 不做纯 v2 种子（BTMH）的转换：115 云下载走 v1 磁力通道，genesis 换 hash 也不保证能下。
- 不做只下载种子内部分文件：115 磁力任务不提供文件勾选。
- 不让前端直接解析：避免把解析逻辑和校验分散在两端，也方便后端单点收紧限制。

## 测试

- 后端单测 `torrent.test.ts`：单文件 / 多文件、`name.utf-8`、info hash 与原始字节一致、tracker 过滤去重与 20 个上限、混合种子、纯 v2 拒绝、base64 URL-safe / 空白 / 坏输入、截断 / 尾部多余字节 / 缺 pieces / 缺 piece length、4 MB 上限。
- 后端接口测试 `offline.itest.ts`：`/api/115/offline/torrent` 正常解析返回磁力、未登录 401、坏种子 400 + `INVALID_TORRENT`、缺字段 400、全过程不调用 115 transport。
- 前端单测 `offline-torrent.test.ts`：`isTorrentFile`、`fileToBase64` 7 万字节往返与空文件、`appendOfflineLinks` 去重计数、拖入文字拆链接。

## 进度

- [x] 后端解析服务 + 路由 + 单测 + 接口测试
- [x] 前端 API、纯函数、对话框上传 / 拖拽 UI + 单测
- [x] 本机 typecheck / lint / 目标用例

## 实施记录（2026-12-18）

- 新文件：`apps/backend/src/services/cloud-115/torrent.ts`、`apps/backend/src/services/cloud-115/torrent.test.ts`、`apps/frontend/src/lib/offline-torrent.test.ts`。
- 改动：`routes/cloud/offline.ts`、`routes/cloud/offline.itest.ts`、`frontend/src/lib/api.ts`、`frontend/src/lib/offline.ts`、`frontend/src/app/offline/components/AddOfflineTaskDialog.tsx`。
- 本机验证（Windows，Node 22.23.4）：`pnpm -r typecheck` 通过；`pnpm -r lint` 通过；`torrent.test.ts` 6/6 通过；`offline.test.ts` 12/12、`offline.itest.ts` 13/13 断言通过；`offline-torrent.test.ts` 4/4 通过。注：本机 Node 22 与仓库要求的 >=24 不一致，且 Windows 下 `test/setup.ts` 退出时清理临时 sqlite 报 EBUSY（既有测试框架问题，不是断言失败）。
