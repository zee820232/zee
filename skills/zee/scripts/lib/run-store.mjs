/**
 * 运行总线 state.json 的唯一读写入口，zee-tool CLI、Pi 扩展、AGY Stop 钩子共用。
 *
 * - 写：withRunStateLock 在文件锁内重读最新状态，commit 统一写 updatedAt 并原子落盘；
 * - 找：listRunEntries 按仓库（含 git 根）列出运行，三种会话规则只在 matchesRunConversation 定义一次；
 * - 记账：派发计数与用量累加是只改传入对象的纯函数，调用方在锁内使用。
 *
 * 依赖只有 fs-atomic 与 repo-utils，guard-core 依赖本模块，不得反向导入。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atomicWriteJson, withFileLock } from "./fs-atomic.mjs";
import { repoKeyCandidates, resolveGitRoot } from "./repo-utils.mjs";

const DEFAULT_NIGHT_STALE_MS = 24 * 60 * 60 * 1000;
const COUNTED_DELEGATE_IDS_MAX = 200;

export const ACTIVE_RUN_STATUSES = new Set(["running", "planned", "in_progress"]);
export const TERMINAL_RUN_STATUSES = new Set(["completed", "done", "failed"]);

export function getRunsRoot() {
  const envRoot = process.env.ZEE_RUNS_ROOT?.trim();
  return envRoot ? path.resolve(envRoot) : path.join(os.homedir(), ".local", "state", "zee", "runs");
}

/** 运行多久没有更新就视为过期（ZEE_NIGHT_STALE_MS，默认 24h）。 */
export function getNightStaleMs() {
  const n = Number(process.env.ZEE_NIGHT_STALE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_NIGHT_STALE_MS;
}

export function runStatePath(busDir) {
  return path.join(path.resolve(busDir), "state.json");
}

export function hasRunState(busDir) {
  return Boolean(busDir) && fs.existsSync(runStatePath(busDir));
}

/** 读取 state.json；文件缺失、损坏或不是对象时返回 null。 */
export function readRunState(busDir) {
  if (!busDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(runStatePath(busDir), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 在 state.json 的文件锁内重读最新状态并调用 fn(state, commit)。
 * commit(next = state) 写入 updatedAt 后原子落盘并返回写入的对象；不调用 commit 就不写。
 * state.json 不存在时返回 missing（加锁前后各查一次，防止并发删除）；JSON 损坏时抛错。
 */
export function withRunStateLock(busDir, fn, { missing = null } = {}) {
  if (!busDir) return missing;
  const statePath = runStatePath(busDir);
  if (!fs.existsSync(statePath)) return missing;
  return withFileLock(statePath, () => {
    if (!fs.existsSync(statePath)) return missing;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const commit = (next = state) => {
      next.updatedAt = new Date().toISOString();
      atomicWriteJson(statePath, next);
      return next;
    };
    return fn(state, commit);
  });
}

/** state.json 不存在时写入 buildInitial() 的结果；已存在时读出现有状态。 */
export function createRunStateIfAbsent(busDir, buildInitial) {
  const statePath = runStatePath(busDir);
  return withFileLock(statePath, () => {
    if (fs.existsSync(statePath)) return { state: readRunState(busDir), created: false };
    const initial = buildInitial();
    atomicWriteJson(statePath, initial);
    return { state: initial, created: true };
  });
}

/** 运行的最近更新时间：updatedAt / createdAt，解析不了时用 state.json 的修改时间。 */
export function runTimestampMs(state, statePath) {
  const parsed = Date.parse(state?.updatedAt || state?.createdAt || "");
  if (parsed) return parsed;
  try {
    return fs.statSync(statePath).mtimeMs;
  } catch {
    return NaN;
  }
}

/** 仓库路径对应的运行目录键：每个路径依次加入自身与 git 根的候选键（去重、保序）。 */
export function collectRunRepoKeys(repoPaths, { includeGitRoot = true } = {}) {
  const dirs = [];
  for (const raw of Array.isArray(repoPaths) ? repoPaths : [repoPaths]) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (!dirs.includes(resolved)) dirs.push(resolved);
  }
  const keys = new Set();
  for (const dir of dirs) {
    for (const key of repoKeyCandidates(dir)) keys.add(key);
    if (!includeGitRoot) continue;
    const gitTop = resolveGitRoot(dir);
    if (gitTop) for (const key of repoKeyCandidates(gitTop)) keys.add(key);
  }
  return [...keys];
}

const MISSING_DIR_CODES = new Set(["ENOENT", "ENOTDIR"]);

/**
 * 列出运行，返回 { state, runDir, slug, statePath, tsMs }，按扫描顺序。
 * repoPaths 给定时只看这些仓库（含 git 根）的运行目录；all 为 true 时扫描运行根下的全部仓库。
 * 仓库目录不是目录、state.json 缺失或损坏、读不到时间戳（并发删除）的条目跳过；同一 runDir 只出现一次。
 * strict 为 true 时，目录读失败（不存在除外，如权限不足）照常抛出：CLI 用它把读失败报出来，
 * 而不是当成“没有运行”；Pi 与 Stop 钩子用默认值，跳过读不了的目录。
 */
export function listRunEntries({ repoPaths = [], all = false, includeGitRoot = true, strict = false } = {}) {
  const runsRoot = getRunsRoot();
  if (!fs.existsSync(runsRoot)) return [];
  let repoDirs;
  if (all) {
    try {
      repoDirs = fs.readdirSync(runsRoot).map((name) => path.join(runsRoot, name));
    } catch (err) {
      if (strict && !MISSING_DIR_CODES.has(err?.code)) throw err;
      return [];
    }
  } else {
    repoDirs = collectRunRepoKeys(repoPaths, { includeGitRoot }).map((key) => path.join(runsRoot, key));
  }
  const entries = [];
  const seen = new Set();
  for (const repoDir of repoDirs) {
    let slugs;
    try {
      if (!fs.statSync(repoDir).isDirectory()) continue;
      slugs = fs.readdirSync(repoDir);
    } catch (err) {
      if (strict && !MISSING_DIR_CODES.has(err?.code)) throw err;
      continue;
    }
    for (const slug of slugs) {
      const runDir = path.join(repoDir, slug);
      if (seen.has(runDir)) continue;
      const statePath = path.join(runDir, "state.json");
      if (!fs.existsSync(statePath)) continue;
      seen.add(runDir);
      let state;
      try {
        state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      } catch {
        continue;
      }
      if (!state || typeof state !== "object" || Array.isArray(state)) continue;
      const tsMs = runTimestampMs(state, statePath);
      if (Number.isNaN(tsMs)) continue;
      entries.push({ state, runDir, slug, statePath, tsMs });
    }
  }
  return entries;
}

export function runStatus(state) {
  return String(state?.status || "").toLowerCase();
}

/** 运行绑定的会话 ID；不是字符串时视为未绑定。 */
export function runConversationId(state) {
  return typeof state?.conversationId === "string" ? state.conversationId.trim() : "";
}

/**
 * 运行是否与请求方会话匹配：
 * - owner：请求有会话 ID 时只认同一会话的运行；没有时只认未绑定会话的运行（夜间续跑、Stop 钩子接管）。
 * - visible：运行未绑定会话、请求没有会话 ID、或会话相同（压缩续接胶囊、子代理自动绑定总线）。
 * - reminder：请求没有会话 ID 时都算；有时只认同一会话（过夜任务未完结提醒）。
 */
export function matchesRunConversation(state, conversationId, policy = "owner") {
  const cid = typeof conversationId === "string" ? conversationId.trim() : "";
  const stateCid = runConversationId(state);
  if (policy === "owner") return cid ? stateCid === cid : !stateCid;
  if (policy === "visible") return !stateCid || !cid || stateCid === cid;
  if (policy === "reminder") return !cid || stateCid === cid;
  throw new Error(`未知的会话匹配规则：${policy}`);
}

export function isRunStale(entry, maxAgeMs, now = Date.now()) {
  return maxAgeMs > 0 && Number.isFinite(entry?.tsMs) && now - entry.tsMs > maxAgeMs;
}

/** 取 predicate 为真的条目里时间戳最新的一条；时间相同时先扫描到的胜出。 */
export function pickLatestRun(entries, predicate = () => true) {
  let best = null;
  for (const entry of entries) {
    if (!predicate(entry)) continue;
    if (!best || entry.tsMs > best.tsMs) best = entry;
  }
  return best;
}

export function isRunningNightRun(state) {
  return String(state?.mode || "").toLowerCase() === "night" && runStatus(state) === "running";
}

function countedDelegateIdList(state) {
  return Array.isArray(state?.countedDelegateIds)
    ? state.countedDelegateIds.filter((id) => typeof id === "string" && id.length > 0)
    : [];
}

function cleanDelegateId(delegateId) {
  return typeof delegateId === "string" ? delegateId.trim() : "";
}

export function isDelegateCounted(state, delegateId) {
  const id = cleanDelegateId(delegateId);
  return Boolean(id) && countedDelegateIdList(state).includes(id);
}

/** 计一次派发；同一 delegateId 已计过时不重复计数并返回 false。 */
export function countDelegateDispatch(state, delegateId) {
  const id = cleanDelegateId(delegateId);
  const ids = countedDelegateIdList(state);
  if (id && ids.includes(id)) return false;
  state.delegatesDispatched = (Number(state.delegatesDispatched) || 0) + 1;
  if (id) state.countedDelegateIds = [...ids, id].slice(-COUNTED_DELEGATE_IDS_MAX);
  return true;
}

/** 撤销 delegateId 的一次派发计数；没有计过时返回 false。 */
export function releaseDelegateDispatch(state, delegateId) {
  const id = cleanDelegateId(delegateId);
  if (!id) return false;
  const ids = countedDelegateIdList(state);
  const idx = ids.lastIndexOf(id);
  if (idx < 0) return false;
  ids.splice(idx, 1);
  state.countedDelegateIds = ids;
  state.delegatesDispatched = Math.max(0, (Number(state.delegatesDispatched) || 0) - 1);
  return true;
}

/** 累加子代理用量；costUsd 按 1e-6 美元取整。 */
export function addDelegateUsage(state, delta = {}) {
  const prev = state.usage && typeof state.usage === "object" ? state.usage : {};
  const addCost = Number(delta.cost) || 0;
  const addIn = Number(delta.input) || 0;
  const addOut = Number(delta.output) || 0;
  const addCacheRead = Number(delta.cacheRead) || 0;
  const addCacheWrite = Number(delta.cacheWrite) || 0;
  const addTurns = Number(delta.turns) || 0;
  state.usage = {
    ...prev,
    costUsd: Math.round(((Number(prev.costUsd) || 0) + addCost) * 1e6) / 1e6,
    inputTokens: (Number(prev.inputTokens) || 0) + addIn,
    outputTokens: (Number(prev.outputTokens) || 0) + addOut,
    cacheReadTokens: (Number(prev.cacheReadTokens) || 0) + addCacheRead,
    cacheWriteTokens: (Number(prev.cacheWriteTokens) || 0) + addCacheWrite,
    totalTokens: (Number(prev.totalTokens) || 0) + addIn + addOut + addCacheRead + addCacheWrite,
    turns: (Number(prev.turns) || 0) + addTurns,
  };
}
