/**
 * .torrent → 磁力链接（115 云下载的 add_task_urls 只收链接，不收文件）。
 *
 * 只做只读解析：按 bencode 读出根字典和 info 字典，对 info 的**原始字节**做 SHA-1
 * 得到 v1 info hash，再拼成 magnet:?xt=urn:btih:<hash>&dn=<名称>&tr=<tracker>。
 * 115 拿到磁力后按 info hash 走 DHT / tracker 取元数据和资源，和直接贴磁力完全等价。
 *
 * 纯 v2 种子（没有 pieces，只有 file tree）的 info hash 不是 SHA-1，115 的磁力通道不认，
 * 这里明确拒绝并说明原因，不生成一个下不了的链接。
 */
import { createHash } from "node:crypto";
import { HttpError } from "../../lib/http-error.js";

export const MAX_TORRENT_BYTES = 4 * 1024 * 1024;
const MAX_DEPTH = 32;
const MAX_TRACKERS = 20;

type BenNode =
  | { type: "int"; value: number; start: number; end: number }
  | { type: "str"; value: Buffer; start: number; end: number }
  | { type: "list"; value: BenNode[]; start: number; end: number }
  | { type: "dict"; entries: { key: Buffer; value: BenNode }[]; start: number; end: number };

export interface TorrentMagnet {
  name: string;
  infoHash: string;
  magnet: string;
  size: number;
  fileCount: number;
  trackerCount: number;
  private: boolean;
}

function bad(message: string): HttpError {
  return new HttpError(400, message, { code: "INVALID_TORRENT" });
}

/** 前端用 btoa 传来的是标准 base64；顺手兼容 URL-safe 和带空白的写法 */
export function decodeTorrentBase64(input: unknown): Buffer {
  if (typeof input !== "string")
    throw bad("缺少种子文件内容");
  const cleaned = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!cleaned)
    throw bad("种子文件是空的");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1)
    throw bad("种子文件内容不是有效的 base64");
  const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + "=".repeat(4 - (cleaned.length % 4));
  const buf = Buffer.from(padded, "base64");
  if (buf.length === 0)
    throw bad("种子文件是空的");
  if (buf.length > MAX_TORRENT_BYTES)
    throw bad("种子文件太大（最多 4 MB）");
  return buf;
}

/**
 * 解出一个 bencode 节点：{ type, value, start, end }。
 * start/end 是它在原始 buffer 里的字节范围，dict 的 info 要按这个范围算哈希。
 */
function parseBencode(buf: Buffer): BenNode {
  let pos = 0;
  let depth = 0;
  function parse(): BenNode {
    if (pos >= buf.length)
      throw bad("种子文件不完整");
    if (++depth > MAX_DEPTH)
      throw bad("种子文件结构过深");
    try {
      const c = buf[pos];
      if (c === 0x69) { // i<整数>e
        const end = buf.indexOf(0x65, pos + 1);
        if (end < 0)
          throw bad("种子文件数字格式错误");
        const raw = buf.toString("latin1", pos + 1, end);
        if (!/^-?(?:0|[1-9]\d*)$/.test(raw))
          throw bad("种子文件数字格式错误");
        const value = Number(raw);
        if (!Number.isSafeInteger(value))
          throw bad("种子文件数字超出范围");
        const node: BenNode = { type: "int", value, start: pos, end: end + 1 };
        pos = end + 1;
        return node;
      }
      if (c === 0x6c) { // l<元素>e
        const start = pos++;
        const items: BenNode[] = [];
        while (pos < buf.length && buf[pos] !== 0x65)
          items.push(parse());
        if (pos >= buf.length)
          throw bad("种子文件列表没有结束");
        pos++;
        return { type: "list", value: items, start, end: pos };
      }
      if (c === 0x64) { // d<键><值>e
        const start = pos++;
        const entries: { key: Buffer; value: BenNode }[] = [];
        while (pos < buf.length && buf[pos] !== 0x65) {
          const key = parse();
          if (key.type !== "str")
            throw bad("种子文件字典的键不是字符串");
          entries.push({ key: key.value, value: parse() });
        }
        if (pos >= buf.length)
          throw bad("种子文件字典没有结束");
        pos++;
        return { type: "dict", entries, start, end: pos };
      }
      if (c >= 0x30 && c <= 0x39) { // <长度>:<字节>
        const colon = buf.indexOf(0x3a, pos);
        if (colon < 0)
          throw bad("种子文件字符串格式错误");
        const lenRaw = buf.toString("latin1", pos, colon);
        if (!/^(?:0|[1-9]\d*)$/.test(lenRaw))
          throw bad("种子文件字符串长度格式错误");
        const len = Number(lenRaw);
        const start = pos;
        const bodyStart = colon + 1;
        if (!Number.isSafeInteger(len) || bodyStart + len > buf.length)
          throw bad("种子文件字符串超出文件长度");
        const value = buf.subarray(bodyStart, bodyStart + len);
        pos = bodyStart + len;
        return { type: "str", value, start, end: pos };
      }
      throw bad("不是有效的种子文件（bencode 开头不对）");
    }
    finally {
      depth--;
    }
  }
  const root = parse();
  if (pos !== buf.length)
    throw bad("种子文件末尾有多余内容");
  return root;
}

function dictOf(node: BenNode | undefined): Map<string, BenNode> {
  const map = new Map<string, BenNode>();
  if (node?.type !== "dict")
    return map;
  for (const { key, value } of node.entries)
    map.set(key.toString("latin1"), value);
  return map;
}

function textOf(node: BenNode | undefined): string {
  if (node?.type !== "str")
    return "";
  // 去掉控制字符（含换行、制表符）：名字 / tracker 里带这些会把文本框和磁力参数搅乱
  let out = "";
  for (const ch of node.value.toString("utf8")) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f)
      out += ch;
  }
  return out.trim();
}

function collectTrackers(rootMap: Map<string, BenNode>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (node: BenNode | undefined) => {
    if (node?.type !== "str")
      return;
    const tracker = textOf(node);
    if (!tracker || tracker.length > 1000 || /[\s"<>\\^`{|}]/.test(tracker))
      return;
    if (!/^(?:https?|udp|wss?):\/\//i.test(tracker))
      return;
    const key = tracker.toLowerCase();
    if (seen.has(key) || out.length >= MAX_TRACKERS)
      return;
    seen.add(key);
    out.push(tracker);
  };
  add(rootMap.get("announce"));
  const tiers = rootMap.get("announce-list");
  if (tiers?.type === "list") {
    for (const tier of tiers.value) {
      if (tier.type === "list") {
        for (const item of tier.value)
          add(item);
      }
      else {
        add(tier);
      }
    }
  }
  return out;
}

function magnetOf(infoHash: string, name: string, trackers: string[]): string {
  const parts = [`xt=urn:btih:${infoHash}`];
  if (name)
    parts.push(`dn=${encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
  for (const tracker of trackers)
    parts.push(`tr=${encodeURIComponent(tracker)}`);
  return `magnet:?${parts.join("&")}`;
}

/**
 * 解析 .torrent 的 base64 内容并转成磁力链接。
 * 返回 { name, infoHash, magnet, size, fileCount, trackerCount, private }。
 */
export function torrentToMagnet(data: unknown, filename = ""): TorrentMagnet {
  const buf = decodeTorrentBase64(data);
  const root = parseBencode(buf);
  const rootMap = dictOf(root);
  const info = rootMap.get("info");
  if (info?.type !== "dict")
    throw bad("不是有效的种子文件：缺少 info");
  const infoMap = dictOf(info);
  const pieceLength = infoMap.get("piece length");
  if (pieceLength?.type !== "int" || pieceLength.value <= 0)
    throw bad("种子文件缺少分片信息（piece length）");
  const pieces = infoMap.get("pieces");
  const hasV1Pieces = pieces?.type === "str" && pieces.value.length > 0 && pieces.value.length % 20 === 0;
  if (!hasV1Pieces) {
    if (infoMap.has("file tree") || infoMap.has("meta version"))
      throw bad("这是纯 v2 种子，115 的磁力下载不认；请改用带 v1 信息的种子或直接填磁力链接");
    throw bad("种子文件缺少 pieces 信息，无法计算 info hash");
  }
  const infoHash = createHash("sha1").update(buf.subarray(info.start, info.end)).digest("hex");
  const fallbackName = String(filename).replace(/^.*[\\/]/, "").replace(/\.torrent$/i, "").trim();
  const name = (textOf(infoMap.get("name.utf-8")) || textOf(infoMap.get("name")) || fallbackName).slice(0, 200);
  let size = 0;
  let fileCount = 0;
  const files = infoMap.get("files");
  if (files?.type === "list" && files.value.length > 0) {
    for (const fileNode of files.value) {
      const fm = dictOf(fileNode);
      const len = fm.get("length");
      if (len?.type === "int" && len.value > 0)
        size += len.value;
      fileCount++;
    }
  }
  else {
    const len = infoMap.get("length");
    if (len?.type === "int" && len.value > 0)
      size = len.value;
    fileCount = 1;
  }
  const trackers = collectTrackers(rootMap);
  const privNode = infoMap.get("private");
  const isPrivate = privNode?.type === "int" && privNode.value === 1;
  return {
    name: name || "未命名种子",
    infoHash,
    magnet: magnetOf(infoHash, name, trackers),
    size,
    fileCount,
    trackerCount: trackers.length,
    private: isPrivate,
  };
}
