/**
 * 上传 / 拖拽 .torrent 的纯函数：文件识别、base64、追加链接去重。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendOfflineLinks,
  fileToBase64,
  isTorrentFile,
  MAX_TORRENT_UPLOAD_BYTES,
  splitOfflineText,
} from "./offline.js";

test("isTorrentFile：看扩展名或 MIME，大小写都认", () => {
  assert.equal(isTorrentFile({ name: "movie.torrent" }), true);
  assert.equal(isTorrentFile({ name: " MOVIE.TORRENT " }), true);
  assert.equal(isTorrentFile({ name: "noext", type: "application/x-bittorrent" }), true);
  assert.equal(isTorrentFile({ name: "movie.mkv", type: "video/x-matroska" }), false);
  assert.equal(isTorrentFile({ name: "torrent", type: "" }), false);
  assert.equal(MAX_TORRENT_UPLOAD_BYTES, 4 * 1024 * 1024);
});

test("fileToBase64：分块转换，二进制原样往返", async () => {
  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
  const encoded = await fileToBase64(new Blob([bytes]));
  assert.equal(encoded, Buffer.from(bytes).toString("base64"));
  assert.equal(Buffer.from(encoded, "base64").equals(Buffer.from(bytes)), true);
  assert.equal(await fileToBase64(new Blob([])), "");
});

test("appendOfflineLinks：保留原有行，去重、去空行，返回新增和重复条数", () => {
  const first = "magnet:?xt=urn:btih:aaa";
  let res = appendOfflineLinks("", [first, " magnet:?xt=urn:btih:bbb "]);
  assert.deepEqual(res, { text: `${first}\nmagnet:?xt=urn:btih:bbb`, added: 2, duplicates: 0 });

  res = appendOfflineLinks(res.text, ["magnet:?xt=urn:btih:bbb", "magnet:?xt=urn:btih:ccc", ""]);
  assert.equal(res.text, `${first}\nmagnet:?xt=urn:btih:bbb\nmagnet:?xt=urn:btih:ccc`);
  assert.equal(res.added, 1);
  assert.equal(res.duplicates, 1);

  // 原文本里的空行、行首尾空白被整理
  res = appendOfflineLinks(`  ${first}  \n\n`, [first]);
  assert.deepEqual(res, { text: first, added: 0, duplicates: 1 });
});

test("拖进来的文字走 splitOfflineText 拆链接，说明文字不会混进去", () => {
  const dragged = "沙丘2 magnet:?xt=urn:btih:AAA 大小：2.1G\nhttps://example.com/a.mkv";
  assert.deepEqual(splitOfflineText(dragged).links, ["magnet:?xt=urn:btih:AAA", "https://example.com/a.mkv"]);
});
