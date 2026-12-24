/**
 * 删空目录的延迟复查：整理执行时刚把文件挪走，网盘目录列表可能还显示旧内容（判成「目录不是空的」跳过），
 * 收尾后延迟再看几轮，目录真的空了就删掉、把 rmdir 项补成 done 并更新统计；仍然非空的留给下一轮。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/organize/rmdir-retry.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type { AccountInfo, AppSettings, TaskDefinition } from "@openstrm/shared";
import { listAccounts, replaceAccounts } from "../../db/repositories/accounts.js";
import { __test_resetOrganize, getRun, insertRun, listItems, replaceItems, updateItem, updateRun } from "../../db/repositories/organize.js";
import { readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { DATA_DIR } from "../../paths.js";
import { setDriveProviderFactory } from "../drive/registry.js";
import { FakeDrive } from "../../test/fake-drive.js";
import { __test_resetRmdirRetry, retrySkippedRmdirs } from "./rmdir-retry.js";

const account: AccountInfo = { accountType: "quark", name: "acc", cookie: "c" };
const task: TaskDefinition = { id: "t1", account: "acc", accountType: "quark", originPath: "tv", targetPath: "rmdir-retry-itest/tv", strmPrefix: "/mnt" };
const LOCAL = path.join(DATA_DIR, "rmdir-retry-itest", "tv");

let baseline: { tasks: TaskDefinition[]; accounts: AccountInfo[]; settings: AppSettings };
let drive: FakeDrive;

function seed(): void {
  drive = new FakeDrive("quark", account);
  drive.tree.addDir("/tv/旧目录");
  drive.tree.addDir("/tv/旧目录2");
  drive.tree.addFile("/tv/旧目录2/还剩的视频.mkv");
  fs.rmSync(LOCAL, { recursive: true, force: true });
  fs.mkdirSync(path.join(LOCAL, "旧目录"), { recursive: true });
  fs.mkdirSync(path.join(LOCAL, "旧目录2"), { recursive: true });
  setDriveProviderFactory((a) => (a.name === "acc" ? drive : null));
}

function seedRun(): string {
  const runId = "r1";
  insertRun({ id: runId, taskId: "t1", accountName: "acc", scopePath: "", scopePaths: [], mode: "manual", trigger: "manual" });
  updateRun(runId, { status: "done", stage: "apply" });
  const dir1 = drive.tree.get("/tv/旧目录")!;
  const dir2 = drive.tree.get("/tv/旧目录2")!;
  replaceItems(runId, [
    { id: "rm1", unitKey: "", seq: 0, kind: "dir", action: "rmdir", srcPath: "/tv/旧目录", dstPath: "/tv/旧目录", nodeId: dir1.id, reason: "", status: "skipped", error: "目录不是空的" },
    { id: "rm2", unitKey: "", seq: 1, kind: "dir", action: "rmdir", srcPath: "/tv/旧目录2", dstPath: "/tv/旧目录2", nodeId: dir2.id, reason: "", status: "skipped", error: "目录不是空的" },
  ]);
  updateItem("rm1", { errorKind: "transient" });
  updateItem("rm2", { errorKind: "transient" });
  return runId;
}

before(() => {
  baseline = { tasks: listTasks(), accounts: listAccounts(), settings: readAppSettings() };
  replaceAccounts([account]);
  replaceTasks([task]);
  replaceAppSettings({ ...baseline.settings, tmdb: { apiKey: "x", language: "zh-CN" } });
});

beforeEach(() => {
  __test_resetOrganize();
  __test_resetRmdirRetry();
  replaceTasks([task]);
  replaceAccounts([account]);
  seed();
});

after(() => {
  __test_resetRmdirRetry();
  setDriveProviderFactory(null);
  __test_resetOrganize();
  replaceTasks(baseline.tasks);
  replaceAccounts(baseline.accounts);
  replaceAppSettings(baseline.settings);
  fs.rmSync(path.join(DATA_DIR, "rmdir-retry-itest"), { recursive: true, force: true });
});

test("延迟复查：已腾空的旧目录删掉并补成 done，还有文件的留着", async () => {
  const runId = seedRun();
  const removed = await retrySkippedRmdirs(runId, "quark", 0);
  assert.equal(removed, 1);
  assert.equal(drive.tree.get("/tv/旧目录"), undefined, "网盘上空目录删掉了");
  assert.ok(drive.tree.get("/tv/旧目录2/还剩的视频.mkv"), "还有东西的目录不动");
  assert.equal(drive.tree.get("/tv/旧目录2") !== undefined, true);
  assert.equal(listItems(runId).find((i) => i.id === "rm1")!.status, "done");
  assert.equal(listItems(runId).find((i) => i.id === "rm2")!.status, "skipped");
  assert.equal(listItems(runId).find((i) => i.id === "rm2")!.error, "目录不是空的");
  assert.equal(getRun(runId)!.stats.done, 1, "统计补上了");
  assert.equal(fs.existsSync(path.join(LOCAL, "旧目录")), false, "本地空目录也跟着删掉");
  assert.equal(fs.existsSync(path.join(LOCAL, "旧目录2")), true, "本地还有东西的目录留着");
});

test("延迟复查：已经撤销 / 不是执行完的 run 不碰", async () => {
  const runId = seedRun();
  updateRun(runId, { status: "reverted" });
  assert.equal(await retrySkippedRmdirs(runId, "quark", 0), 0);
  assert.ok(drive.tree.get("/tv/旧目录"), "没删");
  updateRun(runId, { status: "done", stage: "revert" });
  assert.equal(await retrySkippedRmdirs(runId, "quark", 0), 0);
  assert.ok(drive.tree.get("/tv/旧目录"), "撤销阶段的 run 不碰");
});
