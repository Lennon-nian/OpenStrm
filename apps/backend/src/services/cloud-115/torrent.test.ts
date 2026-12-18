/**
 * .torrent → 磁力链接的纯函数测试：bencode 解码、info hash、名称与 tracker 提取。
 *
 *   CONFIG_DIR=... DATA_DIR=... pnpm test:file src/services/cloud-115/torrent.test.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { decodeTorrentBase64, MAX_TORRENT_BYTES, torrentToMagnet } from "./torrent.js";

/** 测试用的最小 bencode 编码器 */
function enc(v: unknown): Buffer {
  if (typeof v === "number") return Buffer.from(`i${v}e`);
  if (typeof v === "string") return Buffer.concat([Buffer.from(`${Buffer.byteLength(v)}:`), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`), v]);
  if (v instanceof Uint8Array) return Buffer.concat([Buffer.from(`${v.length}:`), Buffer.from(v)]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from("l"), ...v.map((x) => enc(x)), Buffer.from("e")]);
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return Buffer.concat([Buffer.from("d"), ...keys.flatMap((k) => [enc(k), enc(obj[k])]), Buffer.from("e")]);
}

const b64 = (v: unknown) => (Buffer.isBuffer(v) ? v : enc(v)).toString("base64");
const PIECES = Buffer.alloc(40, 7);
const info = (over: Record<string, unknown> = {}) => ({
  name: "movie.mkv",
  "piece length": 262144,
  pieces: PIECES,
  length: 1024,
  ...over,
});
const sha1 = (b: Buffer) => createHash("sha1").update(b).digest("hex");
const parseError = (fn: () => unknown): { status: number; message: string; code?: unknown } => {
  try {
    fn();
  }
  catch (err) {
    const e = err as { status?: number; message?: string; extra?: { code?: unknown } };
    return { status: e.status ?? 0, message: e.message ?? "", code: e.extra?.code };
  }
  throw new Error("expected torrent parse to fail");
};

test("单文件种子：info hash 按 info 原始字节算，名称取 name.utf-8，tracker 去重保序", () => {
  const infoNode = info({ name: "fallback name", "name.utf-8": "测试 影片.2026.mkv", private: 1 });
  const infoBytes = enc(infoNode);
  const root = {
    announce: "udp://tracker.example.com:1337/announce",
    "announce-list": [
      ["udp://tracker.example.com:1337/announce"],
      ["https://t2.example.org/announce", "not a tracker", "ftp://ignore.example.com/a"],
    ],
    comment: "ignored",
    info: infoNode,
  };
  const res = torrentToMagnet(b64(root), "seed.torrent");
  assert.equal(res.infoHash, sha1(infoBytes));
  assert.equal(res.name, "测试 影片.2026.mkv");
  assert.equal(res.size, 1024);
  assert.equal(res.fileCount, 1);
  assert.equal(res.private, true);
  assert.equal(res.trackerCount, 2);
  assert.equal(
    res.magnet,
    `magnet:?xt=urn:btih:${res.infoHash}&dn=${encodeURIComponent(res.name)}&tr=${encodeURIComponent("udp://tracker.example.com:1337/announce")}&tr=${encodeURIComponent("https://t2.example.org/announce")}`,
  );
  // 多一个 tracker 不改变 info hash
  const changed = torrentToMagnet(b64({ announce: "http://other.example.com/a", info: infoNode }));
  assert.equal(changed.infoHash, res.infoHash);
});

test("多文件种子：体积按 files 累加，名称回退到 name / 文件名", () => {
  const root = {
    info: {
      name: "",
      "name.utf-8": "",
      "piece length": 262144,
      pieces: PIECES,
      files: [
        { length: 100, path: ["a.mkv"] },
        { length: 200, path: ["sub", "b.srt"] },
        { path: ["zero.txt"] },
      ],
    },
  };
  const res = torrentToMagnet(b64(root), "My Seed.TORRENT");
  assert.equal(res.fileCount, 3);
  assert.equal(res.size, 300);
  assert.equal(res.name, "My Seed");
  assert.equal(res.trackerCount, 0);
  assert.equal(res.magnet, `magnet:?xt=urn:btih:${res.infoHash}&dn=My%20Seed`);
});

test("v1+v2 混合种子按 v1 的 pieces 解析；纯 v2 种子明确拒绝", () => {
  const hybrid = { info: info({ "meta version": 2, "file tree": { "a.mkv": {} } }) };
  assert.equal(torrentToMagnet(b64(hybrid)).fileCount, 1);
  const pureV2 = { info: { name: "x.mkv", "piece length": 16384, "meta version": 2, "file tree": { "x.mkv": {} } } };
  const err = parseError(() => torrentToMagnet(b64(pureV2)));
  assert.equal(err.status, 400);
  assert.equal(err.code, "INVALID_TORRENT");
  assert.match(err.message, /纯 v2/);
});

test("base64 兼容 URL-safe、换行；坏输入和损坏结构报 400", () => {
  const raw = enc({ info: info() });
  const std = raw.toString("base64");
  const urlSafe = std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assert.equal(decodeTorrentBase64(urlSafe).equals(raw), true);
  assert.equal(decodeTorrentBase64(` \n${std.slice(0, 8)}\n${std.slice(8)} `).equals(raw), true);
  assert.equal(decodeTorrentBase64(std).length, raw.length);

  for (const bad of ["", "abcde", "not base64!!", "ab=c", "===="]) {
    assert.throws(() => decodeTorrentBase64(bad), (e: { status?: number }) => e.status === 400);
  }
  assert.throws(() => decodeTorrentBase64(undefined), (e: { status?: number }) => e.status === 400);
  // 合法 base64 但不是 bencode / 种子截断
  const notTorrent = parseError(() => torrentToMagnet("aGVsbG8="));
  assert.equal(notTorrent.status, 400);
  assert.equal(notTorrent.code, "INVALID_TORRENT");

  const cases: { root: Buffer; msg: RegExp }[] = [
    { root: raw.subarray(0, 12), msg: /超出文件长度|不完整|格式/ },
    { root: Buffer.concat([raw, Buffer.from("junk")]), msg: /末尾有多余内容/ },
    { root: raw.subarray(0, raw.length - 1), msg: /没有结束|不完整/ },
    { root: Buffer.from("i123e"), msg: /缺少 info/ },
    { root: enc({ info: info({ "piece length": 0 }) }), msg: /piece length/ },
    { root: enc({ info: info({ pieces: Buffer.alloc(19) }) }), msg: /缺少 pieces/ },
    { root: enc({ info: { name: "x", "piece length": 16384 } }), msg: /缺少 pieces/ },
    { root: Buffer.from("d4:infod4:name1:xee"), msg: /缺少分片信息|缺少 pieces/ },
  ];
  for (const c of cases) {
    const err = parseError(() => torrentToMagnet(b64(c.root)));
    assert.equal(err.status, 400);
    assert.equal(err.code, "INVALID_TORRENT");
    assert.match(err.message, c.msg);
  }
});

test("tracker 最多保留 20 个；解码后超过 4 MB 拒绝", () => {
  const announceList = Array.from({ length: 25 }, (_, i) => [`udp://t${i}.example.com:80/announce`]);
  const res = torrentToMagnet(b64({ "announce-list": announceList, info: info() }));
  assert.equal(res.trackerCount, 20);
  assert.equal(res.magnet.includes("t20.example.com"), false);

  const big = Buffer.alloc(MAX_TORRENT_BYTES + 1);
  assert.throws(() => torrentToMagnet(big.toString("base64")), (e: { message?: string }) => /太大/.test(e.message ?? ""));
});
