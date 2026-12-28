import fs from "node:fs";
import path from "node:path";

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const RETRY_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const appendPool = new Map();
let [tmpSeq, closeScheduled] = [0, false];

export const sleepSync = (ms) => Atomics.wait(SLEEP_ARRAY, 0, 0, Math.max(1, Math.min(2000, Math.round(ms))));
export const flushAppendPool = () => { for (const fd of appendPool.values()) try { fs.closeSync(fd); } catch {} appendPool.clear(); };
process.on("exit", flushAppendPool);

export function fastAppendFile(filePath, text) {
  const resolved = path.resolve(filePath);
  let fd = appendPool.get(resolved);
  if (fd !== undefined) {
    try { fs.writeSync(fd, text); return; } catch { try { fs.closeSync(fd); } catch {} appendPool.delete(resolved); }
  }
  if (appendPool.size >= 24) flushAppendPool();
  fd = fs.openSync(resolved, "a");
  appendPool.set(resolved, fd);
  fs.writeSync(fd, text);
  if (!closeScheduled) { closeScheduled = true; setImmediate(() => { closeScheduled = false; flushAppendPool(); }); }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try { process.kill(num, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

function tryAtomicReclaim(lockPath, expectedRaw) {
  const reclaimPath = `${lockPath}.reclaim.${process.pid}.${++tmpSeq}`;
  try { fs.renameSync(lockPath, reclaimPath); } catch (e) { return e?.code === "ENOENT"; }
  let freed = true;
  if (expectedRaw !== undefined) {
    let moved = null;
    try { moved = fs.readFileSync(reclaimPath, "utf8"); } catch {}
    if (moved !== null && moved !== expectedRaw) { try { fs.linkSync(reclaimPath, lockPath); } catch {} freed = false; }
  }
  try { fs.unlinkSync(reclaimPath); } catch {}
  return freed;
}

function tryReclaimStaleLock(lockPath, staleMs) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const data = JSON.parse(raw);
    const [ts, pid] = [Number(data?.ts) || 0, Number(data?.pid)];
    const age = ts > 0 ? Date.now() - ts : 0;
    return (pid > 0 ? !isPidAlive(pid) || age > Math.max(staleMs * 20, 300_000) : ts > 0 && age > staleMs) ? tryAtomicReclaim(lockPath, raw) : false;
  } catch (e) {
    if (e?.code === "ENOENT") return true;
    try { return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs ? tryAtomicReclaim(lockPath) : false; } catch (se) { return se?.code === "ENOENT"; }
  }
}

export function withFileLock(targetPath, fn, { timeoutMs = 5000, staleMs = 15000 } = {}) {
  const resolved = path.resolve(targetPath);
  const [lockPath, deadline, token] = [`${resolved}.lock`, Date.now() + Math.max(50, timeoutMs), `${process.pid}-${++tmpSeq}-${Math.random().toString(36).slice(2, 8)}`];
  let [dirEnsured, attempt] = [false, 0];
  while (true) {
    try { fs.writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, ts: Date.now(), token })}\n`, { flag: "wx" }); break; }
    catch (e) {
      if (e?.code === "ENOENT" && !dirEnsured) { fs.mkdirSync(path.dirname(resolved), { recursive: true }); dirEnsured = true; continue; }
      if (!e || !RETRY_CODES.has(e.code)) throw e;
      if (e.code === "EEXIST" && tryReclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) throw new Error(`获取文件锁超时 (${timeoutMs}ms): ${lockPath}`);
      sleepSync(Math.min(40, 1 + ++attempt * 2) + (attempt > 2 ? Math.floor(Math.random() * 6) : 0));
    }
  }
  try {
    const res = fn();
    if (res && typeof res.then === "function") throw new Error("withFileLock 仅支持同步回调，禁止传入返回 Promise 的异步函数");
    return res;
  } finally { try { if (JSON.parse(fs.readFileSync(lockPath, "utf8"))?.token === token) fs.unlinkSync(lockPath); } catch {} }
}

export function atomicWriteJson(filePath, obj, options) {
  return atomicWriteText(filePath, `${JSON.stringify(obj, null, 2)}\n`, options);
}

export function atomicWriteText(filePath, payload, { retries = 8 } = {}) {
  const resolved = path.resolve(filePath), tmp = `${resolved}.tmp.${process.pid}.${++tmpSeq}`;
  let [renamed, lastErr] = [false, null];
  try {
    try { fs.writeFileSync(tmp, payload, "utf8"); }
    catch (e) { if (e?.code !== "ENOENT") throw e; fs.mkdirSync(path.dirname(resolved), { recursive: true }); fs.writeFileSync(tmp, payload, "utf8"); }
    for (let i = 0; i <= retries; i++) {
      try { fs.renameSync(tmp, resolved); renamed = true; break; }
      catch (e) { if (!e || !RENAME_RETRY_CODES.has(e.code)) throw e; lastErr = e; sleepSync(15 + i * 15 + Math.floor(Math.random() * 15)); }
    }
    // 替换失败时保留上一份完整文件，不能退回原地截断写入。
    if (!renamed) throw lastErr || new Error("原子替换失败");
    return payload;
  } finally { if (!renamed) try { fs.unlinkSync(tmp); } catch {} }
}

export function cleanStaleTempFiles(dirPath, maxAgeMs = 60_000) {
  let entries;
  try { entries = dirPath ? fs.readdirSync(dirPath, { withFileTypes: true }) : []; } catch { return 0; }
  let [removed, now] = [0, Date.now()];
  for (const ent of entries) {
    const m = ent.isFile() && ent.name.match(/\.tmp\.(\d+)\.[^.]+/);
    if (!m) continue;
    const full = path.join(dirPath, ent.name);
    let stale = Number(m[1]) > 0 && !isPidAlive(Number(m[1]));
    if (!stale) try { stale = now - fs.statSync(full).mtimeMs > maxAgeMs; } catch {}
    if (stale) try { fs.unlinkSync(full); removed++; } catch {}
  }
  return removed;
}
