import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteJson, sleepSync, withFileLock } from "./fs-atomic.mjs";
import { repoKeyCandidates, resolveGitRoot } from "./repo-utils.mjs";

const [DEFAULT_NIGHT_STALE_MS, COUNTED_MAX] = [86_400_000, 200];
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);
const LOCK_CONTENTION_CODES = new Set(["EBUSY", "EACCES", "EPERM"]);

export const ACTIVE_RUN_STATUSES = new Set(["running", "planned", "in_progress"]);
export const TERMINAL_RUN_STATUSES = new Set(["completed", "done", "failed"]);

const stateCache = new Map();
const cacheState = (statePath, raw) => { try { const st = fs.statSync(statePath, { bigint: true }); if (stateCache.size >= 256) stateCache.clear(); stateCache.set(statePath, { mtimeNs: st.mtimeNs, size: st.size, raw }); } catch {} };

function readStateRawCached(statePath) {
  let st;
  try { st = fs.statSync(statePath, { bigint: true }); } catch { stateCache.delete(statePath); return null; }
  const hit = stateCache.get(statePath);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size) return hit.raw;
  for (let i = 0; i < 6; i++) {
    try {
      const raw = fs.readFileSync(statePath, "utf8");
      if (stateCache.size >= 256) stateCache.clear();
      stateCache.set(statePath, { mtimeNs: st.mtimeNs, size: st.size, raw });
      return raw;
    } catch (e) {
      if (!LOCK_CONTENTION_CODES.has(e?.code) || i === 5) return null;
      sleepSync(2 + i * 2);
      try { st = fs.statSync(statePath, { bigint: true }); } catch { return null; }
    }
  }
  return null;
}

export const getRunsRoot = () => { const r = process.env.ZEE_RUNS_ROOT?.trim(); return r ? path.resolve(r) : path.join(process.env.HOME || process.env.USERPROFILE || os.homedir(), ".local", "state", "zee", "runs"); };
export const getNightStaleMs = () => { const n = Number(process.env.ZEE_NIGHT_STALE_MS); return Number.isFinite(n) && n > 0 ? n : DEFAULT_NIGHT_STALE_MS; };
export const runStatePath = (busDir) => path.join(path.resolve(busDir), "state.json");
export const hasRunState = (busDir) => { try { return Boolean(busDir) && fs.statSync(runStatePath(busDir)).isFile(); } catch { return false; } };
export const runStatus = (state) => String(state?.status || "").toLowerCase();
export const runConversationId = (state) => (typeof state?.conversationId === "string" ? state.conversationId.trim() : "");
export const isRunningNightRun = (state) => String(state?.mode || "").toLowerCase() === "night" && runStatus(state) === "running";
const UNIT_DONE_SET = new Set(["done", "completed", "passed", "skipped"]);
export const unitStatus = (unit) => typeof unit?.status === "string" ? unit.status.toLowerCase() : "pending";
export const unitDone = (unit) => UNIT_DONE_SET.has(unitStatus(unit));
export const isRunStale = (entry, maxAgeMs, now = Date.now()) => maxAgeMs > 0 && Number.isFinite(entry?.tsMs) && now - entry.tsMs > maxAgeMs;

export function readRunState(busDir) {
  const raw = busDir ? readStateRawCached(runStatePath(busDir)) : null;
  if (!raw) return null;
  try { const p = JSON.parse(raw); return p && typeof p === "object" && !Array.isArray(p) ? p : null; } catch { return null; }
}

export function withRunStateLock(busDir, fn, { missing = null } = {}) {
  if (!busDir) return missing;
  const statePath = runStatePath(busDir);
  if (!fs.existsSync(statePath)) return missing;
  return withFileLock(statePath, () => {
    if (!fs.existsSync(statePath)) return missing;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return fn(state, (next = state) => {
      next.updatedAt = new Date().toISOString();
      const raw = atomicWriteJson(statePath, next);
      cacheState(statePath, raw);
      return next;
    });
  });
}

export function createRunStateIfAbsent(busDir, buildInitial, { dirJustCreated = false } = {}) {
  const statePath = runStatePath(busDir);
  if (!dirJustCreated && hasRunState(busDir)) { const cur = readRunState(busDir); if (cur) return { state: cur, created: false }; }
  if (dirJustCreated || !fs.existsSync(`${statePath}.lock`)) {
    const initial = buildInitial();
    const raw = `${JSON.stringify(initial, null, 2)}\n`;
    try { fs.writeFileSync(statePath, raw, { encoding: "utf8", flag: "wx" }); cacheState(statePath, raw); return { state: initial, created: true }; }
    catch (e) { if (e?.code === "EEXIST") { const cur = readRunState(busDir); if (cur) return { state: cur, created: false }; } }
  }
  return withFileLock(statePath, () => {
    if (fs.existsSync(statePath)) return { state: readRunState(busDir), created: false };
    const initial = buildInitial();
    const raw = `${JSON.stringify(initial, null, 2)}\n`;
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, raw, "utf8");
    cacheState(statePath, raw);
    return { state: initial, created: true };
  });
}

export const runTimestampMs = (state, statePath) => { const p = Date.parse(state?.updatedAt || state?.createdAt || ""); if (p) return p; try { return fs.statSync(statePath).mtimeMs; } catch { return NaN; } };

export function collectRunRepoKeys(repoPaths, { includeGitRoot = true } = {}) {
  const [dirs, keys] = [[], new Set()];
  for (const raw of Array.isArray(repoPaths) ? repoPaths : [repoPaths]) if (typeof raw === "string" && raw.trim()) { const res = path.resolve(raw.trim()); if (!dirs.includes(res)) dirs.push(res); }
  for (const dir of dirs) {
    for (const k of repoKeyCandidates(dir)) keys.add(k);
    if (includeGitRoot) { const top = resolveGitRoot(dir); if (top && top !== dir) for (const k of repoKeyCandidates(top)) keys.add(k); }
  }
  return [...keys];
}

export function listRunEntries({ repoPaths = [], all = false, includeGitRoot = true, strict = false } = {}) {
  const runsRoot = getRunsRoot();
  let rootNames;
  try { rootNames = new Set(fs.readdirSync(runsRoot)); } catch (e) { if (strict && !MISSING_CODES.has(e?.code)) throw e; return []; }
  const repoDirs = (all ? [...rootNames] : collectRunRepoKeys(repoPaths, { includeGitRoot }).filter((k) => rootNames.has(k))).map((n) => path.join(runsRoot, n));

  const [entries, seen] = [[], new Set()];
  for (const repoDir of repoDirs) {
    let slugs;
    try { slugs = fs.readdirSync(repoDir); } catch (e) { if (strict && !MISSING_CODES.has(e?.code)) throw e; continue; }
    for (const slug of slugs) {
      const runDir = path.join(repoDir, slug);
      if (seen.has(runDir)) continue;
      const statePath = path.join(runDir, "state.json");
      const raw = readStateRawCached(statePath);
      if (!raw) continue;
      seen.add(runDir);
      let state;
      try { state = JSON.parse(raw); } catch { continue; }
      if (!state || typeof state !== "object" || Array.isArray(state)) continue;
      const tsMs = runTimestampMs(state, statePath);
      if (!Number.isNaN(tsMs)) entries.push({ state, runDir, slug, statePath, tsMs });
    }
  }
  return entries;
}

export function matchesRunConversation(state, conversationId, policy = "owner") {
  const [cid, sCid] = [typeof conversationId === "string" ? conversationId.trim() : "", runConversationId(state)];
  if (policy === "owner") return cid ? sCid === cid : !sCid;
  if (policy === "visible") return !sCid || !cid || sCid === cid;
  if (policy === "reminder") return !cid || sCid === cid;
  throw new Error(`未知的会话匹配规则：${policy}`);
}

/**
 * @template {{tsMs: number}} T
 * @param {T[]} entries
 * @param {(entry: T) => boolean} [predicate]
 */
export function pickLatestRun(entries, predicate = () => true) {
  let best = null;
  for (const e of entries) if (predicate(e) && (!best || e.tsMs > best.tsMs)) best = e;
  return best;
}

const cleanIds = (st) => (Array.isArray(st?.countedDelegateIds) ? st.countedDelegateIds.filter((x) => typeof x === "string" && x) : []);
const trimId = (id) => (typeof id === "string" ? id.trim() : "");
export const isDelegateCounted = (state, delegateId) => Boolean(trimId(delegateId)) && cleanIds(state).includes(trimId(delegateId));

export function countDelegateDispatch(state, delegateId) {
  const [id, ids] = [trimId(delegateId), cleanIds(state)];
  if (id && ids.includes(id)) return false;
  state.delegatesDispatched = (Number(state.delegatesDispatched) || 0) + 1;
  if (id) state.countedDelegateIds = [...ids, id].slice(-COUNTED_MAX);
  return true;
}

export function releaseDelegateDispatch(state, delegateId) {
  const [id, ids] = [trimId(delegateId), cleanIds(state)];
  const idx = id ? ids.lastIndexOf(id) : -1;
  if (idx < 0) return false;
  ids.splice(idx, 1);
  state.countedDelegateIds = ids;
  state.delegatesDispatched = Math.max(0, (Number(state.delegatesDispatched) || 0) - 1);
  return true;
}

export function addDelegateUsage(state, d = {}) {
  const p = state.usage && typeof state.usage === "object" ? state.usage : {};
  const [i, o, cr, cw] = [Number(d.input) || 0, Number(d.output) || 0, Number(d.cacheRead) || 0, Number(d.cacheWrite) || 0];
  state.usage = { ...p, costUsd: Math.round(((Number(p.costUsd) || 0) + (Number(d.cost) || 0)) * 1e6) / 1e6, inputTokens: (Number(p.inputTokens) || 0) + i, outputTokens: (Number(p.outputTokens) || 0) + o, cacheReadTokens: (Number(p.cacheReadTokens) || 0) + cr, cacheWriteTokens: (Number(p.cacheWriteTokens) || 0) + cw, totalTokens: (Number(p.totalTokens) || 0) + i + o + cr + cw, turns: (Number(p.turns) || 0) + (Number(d.turns) || 0) };
}
