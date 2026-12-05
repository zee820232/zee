/**
 * zee 共享仓库 / 路径 / Worktree / 进程与文本安全辅助模块（v5.4.0）
 *
 * 统一收敛 pi-extension/index.ts、skills/zee/scripts/zee-tool.mjs 与 scripts/agy-guard.mjs
 * 的公共逻辑，消除三处重复实现与跨平台漂移。
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "./fs-atomic.mjs";

const WIN_RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

export function sanitizeSlug(s) {
  const raw = String(s ?? "").trim();
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64)
    .replace(/[._-]+$/g, "");
  if (!cleaned) {
    if (!raw) return "task";
    const shortHash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 6);
    return `task-${shortHash}`;
  }
  if (WIN_RESERVED_NAMES.has(cleaned.split(".")[0])) {
    cleaned = `z-${cleaned}`.slice(0, 64);
  }
  return cleaned;
}

export function resolveRealPath(targetPath) {
  const abs = path.resolve(String(targetPath || ""));
  try {
    return fs.realpathSync(abs);
  } catch {
    // 目标叶子尚未创建时，向上定位最近已存在祖先解析符号链接后再拼回尾部
    const tail = [];
    let cur = abs;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...tail.reverse());
      } catch {}
    }
  }
}

export function normalizeRepoPathForKey(repoPath) {
  const realRepo = resolveRealPath(repoPath);
  if (process.platform === "win32") {
    return realRepo.toLowerCase();
  }
  return realRepo;
}

export function repoKeyFor(repoPath) {
  const realRepo = resolveRealPath(repoPath);
  const canonical = normalizeRepoPathForKey(realRepo);
  const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 8);
  return `${sanitizeSlug(path.basename(realRepo))}-${hash}`;
}

export function repoKeyCandidates(repoPath) {
  const absRepo = path.resolve(repoPath);
  const realRepo = resolveRealPath(absRepo);
  const canonicalKey = repoKeyFor(realRepo);
  const keys = [canonicalKey];
  if (absRepo !== realRepo) {
    const logicalNorm = process.platform === "win32" ? absRepo.toLowerCase() : absRepo;
    const logicalHash = crypto.createHash("sha256").update(logicalNorm).digest("hex").slice(0, 8);
    const logicalKey = `${sanitizeSlug(path.basename(absRepo))}-${logicalHash}`;
    if (!keys.includes(logicalKey)) keys.push(logicalKey);
  }
  if (process.platform === "win32") {
    for (const candidate of new Set([realRepo, absRepo])) {
      const legacyHash = crypto.createHash("sha256").update(candidate).digest("hex").slice(0, 8);
      const legacyKey = `${sanitizeSlug(path.basename(candidate))}-${legacyHash}`;
      if (!keys.includes(legacyKey)) keys.push(legacyKey);
      const upperDrive = candidate.replace(/^[a-z]:/, (m) => m.toUpperCase());
      const upperHash = crypto.createHash("sha256").update(upperDrive).digest("hex").slice(0, 8);
      const upperKey = `${sanitizeSlug(path.basename(candidate))}-${upperHash}`;
      if (!keys.includes(upperKey)) keys.push(upperKey);
    }
  }
  return keys;
}

export function resolveRepoRunDir(runsRoot, repoPath) {
  const keys = repoKeyCandidates(repoPath);
  for (const k of keys) {
    const candidate = path.join(runsRoot, k);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(runsRoot, keys[0]);
}

const GIT_ROOT_CACHE_TTL_MS = 5000;
const GIT_ROOT_CACHE_MAX = 128;
const gitRootCache = new Map();

export function clearRepoCaches() {
  gitRootCache.clear();
}

function setGitRootCache(key, root, now) {
  if (gitRootCache.has(key)) {
    gitRootCache.delete(key);
  } else if (gitRootCache.size >= GIT_ROOT_CACHE_MAX) {
    const oldestKey = gitRootCache.keys().next().value;
    if (oldestKey !== undefined) gitRootCache.delete(oldestKey);
  }
  gitRootCache.set(key, { root, ts: now });
  return root;
}

export function resolveGitRoot(dirPath) {
  if (!dirPath) return null;
  let cur = path.resolve(dirPath);
  try {
    if (fs.existsSync(cur) && !fs.statSync(cur).isDirectory()) {
      cur = path.dirname(cur);
    }
  } catch {
    return null;
  }

  const hasGitEnv = Boolean(process.env.GIT_DIR || process.env.GIT_WORK_TREE);
  const now = Date.now();
  if (!hasGitEnv) {
    const cached = gitRootCache.get(cur);
    if (cached && now - cached.ts < GIT_ROOT_CACHE_TTL_MS) {
      return cached.root;
    }
  }

  if (!hasGitEnv) {
    let walk = resolveRealPath(cur);
    for (let i = 0; i < 32; i++) {
      const dotGit = path.join(walk, ".git");
      try {
        const st = fs.lstatSync(dotGit);
        if (st.isDirectory()) {
          return setGitRootCache(cur, resolveRealPath(walk), now);
        }
        // .git 是 worktree/submodule gitfile 或软链时交由 git rev-parse 精确解析
        break;
      } catch {}
      const parent = path.dirname(walk);
      if (parent === walk) break;
      walk = parent;
    }
  }

  try {
    const top = execFileSync("git", ["-C", cur, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top) {
      const resolved = resolveRealPath(top);
      return hasGitEnv ? resolved : setGitRootCache(cur, resolved, now);
    }
  } catch {}

  let fallback = cur;
  for (let i = 0; i < 32; i++) {
    if (fs.existsSync(path.join(fallback, ".git"))) {
      const resolved = resolveRealPath(fallback);
      return hasGitEnv ? resolved : setGitRootCache(cur, resolved, now);
    }
    const parent = path.dirname(fallback);
    if (parent === fallback) break;
    fallback = parent;
  }
  return hasGitEnv ? null : setGitRootCache(cur, null, now);
}

export function resolveSafeWorktreeBranch(absRepo, rawBranch) {
  let candidate = String(rawBranch || "")
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^\/+|\/+$/g, "");
  let flattened = false;
  const refExists = (refName) => {
    try {
      execFileSync("git", ["-C", absRepo, "show-ref", "--verify", "--quiet", refName], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  };
  const hasChildRefs = (prefix) => {
    try {
      return (
        execFileSync("git", ["-C", absRepo, "for-each-ref", "--format=%(refname)", `refs/heads/${prefix}/`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim().length > 0
      );
    } catch {
      return false;
    }
  };
  for (let guard = 0; guard < 8; guard++) {
    const parts = candidate.split("/").filter(Boolean);
    let collidedIdx = -1;
    for (let i = 1; i < parts.length; i++) {
      if (refExists(`refs/heads/${parts.slice(0, i).join("/")}`)) {
        collidedIdx = i;
        break;
      }
    }
    if (collidedIdx > 0) {
      const merged = `${parts[collidedIdx - 1]}-${parts[collidedIdx]}`;
      candidate = [...parts.slice(0, collidedIdx - 1), merged, ...parts.slice(collidedIdx + 1)].join("/");
      flattened = true;
      continue;
    }
    if (candidate && hasChildRefs(candidate)) {
      candidate = `${candidate}-wt`;
      flattened = true;
      continue;
    }
    break;
  }
  return { branch: candidate, flattened };
}

// 被忽略但可以重新生成的内容：删除 worktree 时不算需要保留的数据
const REGENERABLE_IGNORED_SEGMENTS = new Set([
  "node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache",
  ".parcel-cache", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", "target", ".gradle", ".venv", "venv",
]);
const REGENERABLE_IGNORED_FILE_RE = /(?:\.(?:log|tmp|pyc|pyo|tsbuildinfo)|^\.DS_Store|^Thumbs\.db)$/i;

function isRegenerableIgnoredPath(relPath) {
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((p) => REGENERABLE_IGNORED_SEGMENTS.has(p))) return true;
  return REGENERABLE_IGNORED_FILE_RE.test(parts[parts.length - 1] || "");
}

function isMountedNodeModules(wtPath, relPath) {
  if (!/^node_modules\/?$/.test(relPath)) return false;
  try {
    return fs.lstatSync(path.join(wtPath, "node_modules")).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * 删除或覆盖 worktree 前，列出会丢失的条目：
 * - changed：已跟踪改动与未跟踪文件（不受 status.showUntrackedFiles 配置影响）；
 * - ignored：被忽略且不可重新生成的文件（如 .env、本地数据库）。
 * 返回 null 表示无法读取 git 状态且目录里有内容，调用方必须按"有未保存数据"处理。
 */
export function listUnsavedWorktreeEntries(wtPath) {
  let raw = null;
  try {
    raw = execFileSync("git", ["-C", wtPath, ...UNSAVED_STATUS_ARGS], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {}
  return unsavedEntriesFromStatus(wtPath, raw);
}

/**
 * listUnsavedWorktreeEntries 的异步版：多个 worktree 可以并行查询，判定规则完全相同。
 * 与同步版一样丢弃 stderr、stdout 超过 1MiB 或退出码非 0 时按 git status 失败处理。
 */
export function listUnsavedWorktreeEntriesAsync(wtPath) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(unsavedEntriesFromStatus(wtPath, !failed && code === 0 ? Buffer.concat(chunks).toString("utf8") : null));
    };
    const child = spawn("git", ["-C", wtPath, ...UNSAVED_STATUS_ARGS], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.on("data", (chunk) => {
      if (failed) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > 1024 * 1024) {
        failed = true;
        child.kill();
      }
    });
    child.on("error", () => { failed = true; finish(null); });
    child.on("close", (code) => finish(code));
  });
}

const UNSAVED_STATUS_ARGS = ["-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal", "--ignored=matching"];

// raw 为 null 表示 git status 失败：目录里除挂载的 node_modules 外还有内容时返回 null
function unsavedEntriesFromStatus(wtPath, raw) {
  if (raw === null) {
    let names;
    try {
      names = fs.readdirSync(wtPath);
    } catch {
      return { changed: [], ignored: [] };
    }
    const leftovers = names.filter((name) => !isMountedNodeModules(wtPath, name));
    return leftovers.length === 0 ? { changed: [], ignored: [] } : null;
  }
  const changed = [];
  const ignored = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rel = line.slice(3).replace(/^"|"$/g, "");
    if (line.startsWith("!! ")) {
      if (!isRegenerableIgnoredPath(rel)) ignored.push(rel);
    } else if (!(line.startsWith("?? ") && isMountedNodeModules(wtPath, rel))) {
      changed.push(line);
    }
  }
  return { changed, ignored };
}

const DEFAULT_WORKTREE_LOCK_TTL_MS = 12 * 60 * 60 * 1000;
const NO_PID_LOCK_MAX_AGE_MS = 2 * 60 * 60 * 1000;

/**
 * worktree 是否被活跃子代理占用（锁文件 `<wtPath>.zee-lock.json`），CLI 与 Pi 共用。
 * 超过 TTL（ZEE_WORKTREE_LOCK_TTL_MS，默认 12h）即视为过期，即使 PID 存活：防止 Windows PID 复用把 worktree 永久锁死。
 * 没有 pid 的锁在 min(2h, TTL) 内视为占用。
 */
export function isWorktreeActiveLocked(wtPath) {
  const lockPath = `${wtPath}.zee-lock.json`;
  if (!fs.existsSync(lockPath)) return false;
  try {
    const data = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    const createdMs = Date.parse(data?.createdAt || "");
    const ageMs = Number.isFinite(createdMs) ? Date.now() - createdMs : NaN;
    const ttlRaw = Number(process.env.ZEE_WORKTREE_LOCK_TTL_MS);
    const maxTtlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : DEFAULT_WORKTREE_LOCK_TTL_MS;
    if (Number.isFinite(ageMs) && ageMs > maxTtlMs) return false;
    const pid = Number(data?.pid);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return Boolean(e && e.code === "EPERM");
      }
    }
    return Number.isFinite(ageMs) && ageMs < Math.min(NO_PID_LOCK_MAX_AGE_MS, maxTtlMs);
  } catch {
    return false;
  }
}

export function unmountNodeModulesLink(wtPath) {
  if (!wtPath) return false;
  const nmLink = path.join(wtPath, "node_modules");
  try {
    const st = fs.lstatSync(nmLink);
    if (!st.isSymbolicLink()) return false;
    try {
      fs.unlinkSync(nmLink);
    } catch {
      fs.rmdirSync(nmLink);
    }
    return true;
  } catch {
    return false;
  }
}

export function ensureNodeModulesMount(absRepo, wtPath) {
  const src = path.join(absRepo, "node_modules");
  const dst = path.join(wtPath, "node_modules");
  if (!fs.existsSync(src)) return false;
  try {
    fs.lstatSync(dst);
    return false;
  } catch {}
  try {
    if (
      execFileSync("git", ["-C", absRepo, "ls-files", "node_modules"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim()
    ) {
      return false;
    }
    const exRel = execFileSync("git", ["-C", wtPath, "rev-parse", "--git-path", "info/exclude"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const exFile = path.resolve(wtPath, exRel);
    fs.mkdirSync(path.dirname(exFile), { recursive: true });
    withFileLock(exFile, () => {
      const existing = fs.existsSync(exFile) ? fs.readFileSync(exFile, "utf8") : "";
      if (!existing.split(/\r?\n/).some((l) => l.trim() === "/node_modules" || l.trim() === "node_modules")) {
        fs.appendFileSync(exFile, `${existing && !existing.endsWith("\n") ? "\n" : ""}/node_modules\n`, "utf8");
      }
    });
    fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : undefined);
    return true;
  } catch {
    return false;
  }
}

export function stripAnsiAndControl(input) {
  return String(input ?? "")
    // OSC sequences: ESC ] ... BEL or ESC \
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // CSI / ANSI escape sequences: ESC [ ... final byte
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // Remaining two-char ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, "")
    // C0/C1 control characters except \t (\x09), \n (\x0a), \r (\x0d)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

export function killProcessTree(proc, { force = false } = {}) {
  if (!proc) return;
  const pid = Number(proc.pid);
  if (process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
    const res = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 3000,
    });
    if (!res.error && res.status === 0) return;
  }
  try {
    proc.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {
    // Process already exited
  }
}

export function redactSensitiveText(text) {
  if (text === null || text === undefined) return "";
  let out = String(text);
  if (!out) return "";

  // 1. PEM 私钥块与单行私钥头
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]");
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g, "[REDACTED]");

  // 2. URL 内嵌 user:pass@ 凭证
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]@");

  // 3. Authorization Bearer <token> (>= 16 位)
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED]");

  // 4. 主流云厂商与模型平台 API Key / Token 前缀
  out = out.replace(
    /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk-proj-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    "[REDACTED]",
  );

  // 5. 敏感字段赋值（带引号与无引号形式）
  out = out.replace(
    /([`"']?(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)[`"']?\s*[:=]\s*[`"'])(?!\[REDACTED\]|<REDACTED>|(?:null|true|false|none|undefined)[`"'])([^`"'\r\n]{4,})([`"'])/gi,
    "$1[REDACTED]$3",
  );
  out = out.replace(
    /(\b(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)\s*[:=]\s*)(?!\[REDACTED\]|<REDACTED>|["'`]|(?:null|true|false|none|undefined)\b)([^\s&"',;}{]{4,})/gi,
    "$1[REDACTED]",
  );

  return out;
}

export function redactSensitiveValue(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === "string") return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => redactSensitiveValue(item, depth + 1));
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string" && /^(?:password|passwd|secret|client_secret|api_key|apikey|access_token|private_key)$/i.test(k)) {
        out[k] = v && !/^(?:\[REDACTED\]|<REDACTED>|null|none)$/i.test(v) ? "[REDACTED]" : v;
      } else {
        out[k] = redactSensitiveValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export function appendBusEvent(busDir, eventObj) {
  try {
    if (!busDir || typeof busDir !== "string") return false;
    const resolvedBus = path.resolve(busDir);
    if (!fs.existsSync(resolvedBus) || !fs.statSync(resolvedBus).isDirectory()) return false;
    const rawObj = eventObj && typeof eventObj === "object" && !Array.isArray(eventObj) ? eventObj : { message: String(eventObj ?? "") };
    const sanitized = redactSensitiveValue(rawObj);
    const record = {
      ts: typeof sanitized.ts === "string" && sanitized.ts.trim() ? sanitized.ts.trim() : new Date().toISOString(),
      ...sanitized,
    };
    const eventsPath = path.join(resolvedBus, "events.jsonl");
    const line = JSON.stringify(record) + "\n";
    try {
      withFileLock(eventsPath, () => {
        fs.appendFileSync(eventsPath, line, "utf8");
      }, { timeoutMs: 1500 });
    } catch {
      fs.appendFileSync(eventsPath, line, "utf8");
    }
    return true;
  } catch {
    return false;
  }
}

export function detectHostConversationId(explicitCid) {
  if (typeof explicitCid === "string") {
    const trimmed = explicitCid.trim();
    const low = trimmed.toLowerCase();
    if (low === "none" || low === "null") return null;
    if (trimmed) return trimmed;
  }
  const agy = typeof process.env.ANTIGRAVITY_CONVERSATION_ID === "string" ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim() : "";
  if (agy) return agy;
  const pi = typeof process.env.PI_SESSION_ID === "string" ? process.env.PI_SESSION_ID.trim() : "";
  if (pi) return pi;
  const t3 = typeof process.env.T3CODE_THREAD_ID === "string" ? process.env.T3CODE_THREAD_ID.trim() : "";
  if (t3) return t3;
  return null;
}
