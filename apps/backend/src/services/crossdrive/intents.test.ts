import assert from "node:assert/strict";
import { test } from "node:test";
import { finishDeleteIntent, getPendingDeleteIntent, listPendingDeleteIntentJobIds, pendingDeleteIntentJobIds, saveDeleteIntent } from "./intents.js";

test("同步后删源意图：保存、查询、完成后不再待办", () => {
  const items = [{ id: "fid-1", path: "/影视/某剧/ep01.mkv", isDir: false }];
  saveDeleteIntent(1001, "task-1", items);
  assert.equal(listPendingDeleteIntentJobIds().includes(1001), true);
  assert.equal(pendingDeleteIntentJobIds().has(1001), true);
  const found = getPendingDeleteIntent(1001);
  assert.deepEqual(found?.items, items);
  assert.equal(found?.taskId, "task-1");

  finishDeleteIntent(1001, "done", "已删除夸克原文件 1 项");
  assert.equal(getPendingDeleteIntent(1001), null);
  assert.equal(pendingDeleteIntentJobIds().has(1001), false);
});
