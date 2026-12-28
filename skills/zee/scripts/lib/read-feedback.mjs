import { createHash } from "node:crypto";
import { changeRanges } from "./change-ranges.mjs";

const hash = s => createHash("sha256").update(s).digest("hex");
const unverified = reason => ({ ok: false, status: "UNVERIFIED", reason });
const split = text => text ? text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : [];

// 首行从 1 开始，end 也包含在内。分页摘要同时绑定两稿和上下文大小。
export function readChanges(before, current, { context = 2, from = 1, limit = 120, digest = "" } = {}) {
  if (![before, current].every(s => typeof s === "string" && Buffer.byteLength(s) <= 512 * 1024 && !/[\0\uFFFD]/.test(s))) return unverified("size_or_encoding");
  if (!Number.isInteger(context) || context < 0 || context > 12 || !Number.isSafeInteger(from) || from < 1 ||
    !Number.isInteger(limit) || limit < 1 || limit > 120) return unverified("invalid_range");
  const stamp = hash(context + "\0" + before + "\0" + current);
  if ((digest || from > 1) && digest !== stamp) return unverified("stale_range");
  const a = split(before), b = split(current);
  if (Math.max(a.length, b.length) > 50000) return unverified("line_limit");
  if (from > Math.max(1, b.length)) return unverified("invalid_range");
  const diff = changeRanges(a, b, context);
  const out = { ok: true, status: "PASS", digest: stamp, totalLines: b.length, changed: before !== current,
    lineEndingsOnly: before !== current && !diff.ranges.length && !diff.deleted, deleted: diff.deleted, ranges: [], nextLine: null };
  let n = 0, bytes = 0;
  for (const range of diff.ranges) {
    const start = Math.max(from, range.start);
    if (start > range.end) continue;
    const lines = [];
    for (let k = start; k <= range.end; k++) {
      const text = b[k - 1], size = Buffer.byteLength(JSON.stringify(text)) + 1;
      if (size > 16000) return unverified("line_too_long");
      if (n >= limit || bytes + size > 16000) { out.nextLine = k; break; }
      n++;
      lines.push(text);
      bytes += size;
    }
    if (lines.length) out.ranges.push({ start, end: start + lines.length - 1, lines });
    if (out.nextLine) break;
  }
  return out;
}

// 只记本会话实际返回过的行摘要。先查再记，同一批次内的重叠不算先前读过。
export function createReadHistory() {
  const seen = new Set();
  function observe(rows) {
    const batch = [];
    let repeated = 0;
    for (const row of rows) {
      if (batch.length >= 4096) break;
      if (!row || typeof row.file !== "string" || typeof row.text !== "string" || !Number.isSafeInteger(row.line) || row.line < 1) continue;
      const key = hash(JSON.stringify([row.file, row.line, row.text]));
      if (seen.has(key)) repeated++;
      batch.push(key);
    }
    for (const key of batch) {
      seen.delete(key);
      seen.add(key);
      if (seen.size > 16384) seen.delete(seen.values().next().value);
    }
    const hint = repeated ? "重复读取 " + repeated + "/" + batch.length + " 行。需要回看可继续，核对修改时优先读改动范围。" : "";
    return { repeated, hint };
  }
  return { observe, clear: () => seen.clear() };
}
