/**
 * node --test 的前置模块，package.json 的 test 脚本用 --import 挂上。
 * 每个测试文件跑在独立进程里，所以这里的逻辑对每个文件各执行一次。
 *
 * - 没指定 CONFIG_DIR / DATA_DIR 直接拒绝：多数用例会改写 settings / auth 表、
 *   会往 DATA_DIR 里建删目录，跑在开发者真实的库和 strm 目录上会把它们改掉。
 * - 在指定目录下再给每个进程开一个临时子目录：每个测试文件拿到一个全新的库和数据目录，
 *   互相不留残留（以前整套用例共用一个库，path_cache / tasks 里堆着别的文件留下的行，
 *   结果依赖执行顺序），退出时删掉。
 * - 建库跑迁移：用例直接读表，库没建好会以 "no such table" 失败。
 * - 日志默认静音，只看 reporter 的输出。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

const cleanupDirs: string[] = [];
for (const name of ["CONFIG_DIR", "DATA_DIR"]) {
  const base = process.env[name];
  if (!base) {
    throw new Error(`拒绝在默认 ${name} 上运行测试：请把 CONFIG_DIR / DATA_DIR 指到临时目录`);
  }
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "run-"));
  process.env[name] = dir;
  cleanupDirs.push(dir);
}
process.env.LOG_LEVEL ??= "silent";

// 动态导入：LOG_LEVEL 和目录必须在 paths / logger 模块求值之前设好
const { initDb } = await import("../db/migrate.js");
const { sqlite } = await import("../db/client.js");
await initDb();

// Windows 上 better-sqlite3 的 WAL 句柄会锁住 openstrm.db，进程退出时若直接 rmSync 会抛 EBUSY。
// 先关库释放句柄再删目录；任一步失败都吞掉——临时目录留在系统 temp 里无妨，但不能让 exit
// handler 抛未捕获异常污染测试结果（CI 的 Linux 上本来就能删掉打开的文件）。
process.on("exit", () => {
  try {
    sqlite.close();
  } catch {
    /* 已经关过 */
  }
  for (const dir of cleanupDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时目录删不掉无妨 */
    }
  }
});

export {};
