/**
 * 删 strm 时勾「同时删除云盘原文件」：删的是目录、且网盘上目录里的视频都在待删清单里时，连目录整棵删掉
 * （夸克和 115 一样），不留「只剩图片 / 广告图」的空壳文件夹；目录里还有清单外的视频就退回逐文件删、目录留着。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/strm/cloud-delete.itest.ts
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import type { AccountInfo, AppSettings, TaskDefinition } from "@openstrm/shared";
import { DATA_DIR } from "../../paths.js";
import { readAppSettings, replaceAppSettings } from "../../db/repositories/settings.js";
import { replaceAccounts } from "../../db/repositories/accounts.js";
import { listTasks, replaceTasks } from "../../db/repositories/tasks.js";
import { setDriveProviderFactory } from "../drive/registry.js";
import { FakeDrive } from "../../test/fake-drive.js";
import { deletePaths } from "./manage.js";

const acc: AccountInfo = { accountType: "quark", name: "qacc", cookie: "c" };
const task: TaskDefinition = {
  id: "q-main",
  account: "qacc",
  accountType: "quark",
  originPath: "我的备份/音影",
  targetPath: "strm-test/quark",
  strmPrefix: "/mnt/pan",
};
const PAN = "/我的备份/音影";
const ROOT = path.join(DATA_DIR, "strm-test", "quark");
const at = (rel: string) => path.join(ROOT, ...rel.split("/"));
const write = (rel: string, content: string) => {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), content);
};
const exists = (rel: string) => fs.existsSync(at(rel));

const drive = new FakeDrive("quark", acc);
let baseline: { tasks: TaskDefinition[]; settings: AppSettings };

before(() => {
  baseline = { tasks: listTasks(), settings: readAppSettings() };
  replaceAccounts([acc]);
  replaceTasks([task]);
  replaceAppSettings({ ...baseline.settings, strmExtensions: [".mkv", ".mp4"], downloadExtensions: [".nfo", ".jpg"] });
  setDriveProviderFactory((a) => (a.name === "qacc" ? drive : null));
  fs.rmSync(path.join(DATA_DIR, "strm-test"), { recursive: true, force: true });
});

after(() => {
  setDriveProviderFactory(null);
  replaceTasks(baseline.tasks);
  replaceAppSettings(baseline.settings);
  fs.rmSync(path.join(DATA_DIR, "strm-test"), { recursive: true, force: true });
});

test("删目录：云盘目录里的视频都在待删清单里就连目录整棵删掉（图片 / 广告图一起），不留空壳文件夹", async () => {
  const dir = `${PAN}/剧/某片 [tmdbid=459592]`;
  drive.tree.addFile(`${dir}/某片 (2017) - 1080p.mp4`);
  drive.tree.addFile(`${dir}/流量变现居家办公.jpg`);
  drive.tree.addFile(`${dir}/免费资源大合集.png`);
  write("剧/某片 [tmdbid=459592]/某片 (2017) - 1080p.strm", `/mnt/pan${dir}/某片 (2017) - 1080p.mp4`);

  const r = await deletePaths(task, ["剧/某片 [tmdbid=459592]"], true);
  assert.equal(r.deleted, 1);
  assert.deepEqual(r.failed, []);
  assert.equal(drive.tree.get(dir), undefined, "云盘目录整棵没了");
  assert.equal(drive.tree.get(`${dir}/流量变现居家办公.jpg`), undefined, "目录里的图片跟着目录一起删");
  assert.ok(drive.log.includes(`remove ${dir}`), "删的是目录，不是只删里面的视频");
  assert.equal(exists("剧/某片 [tmdbid=459592]"), false, "本地目录也删掉");
});

test("删目录：云盘目录里还有清单外的视频时退回逐文件删，目录和别的视频留着", async () => {
  const dir = `${PAN}/剧/两片`;
  drive.tree.addFile(`${dir}/两片A.mp4`);
  drive.tree.addFile(`${dir}/两片B.mp4`);
  write("剧/两片/两片A.strm", `/mnt/pan${dir}/两片A.mp4`);

  const r = await deletePaths(task, ["剧/两片"], true);
  assert.equal(r.deleted, 1);
  assert.deepEqual(r.failed, []);
  assert.equal(drive.tree.get(`${dir}/两片A.mp4`), undefined, "清单里的视频删了");
  assert.ok(drive.tree.get(`${dir}/两片B.mp4`), "清单外的视频留着");
  assert.ok(drive.tree.get(dir), "目录还在");
  assert.ok(drive.log.includes(`remove ${dir}/两片A.mp4`), "是逐文件删");
  assert.equal(exists("剧/两片"), false, "本地目录照删");
});
