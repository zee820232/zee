/**
 * zee 共享零依赖安全与守卫核心（v5.4.0）
 *
 * 职责：
 * 1. 跨平台递归子 shell（sh/bash/zsh/dash/ksh -c、eval、cmd /c、powershell/pwsh -Command、$(...)、反引号）与命令链拆分
 * 2. 破坏性命令识别（POSIX/Windows 系统保护路径与盘符根删除、主干 git push --force、DB 客户端 DROP DATABASE）
 * 3. 项目级 .agents/zee.project.json denyCommands 词法穿透拦截与 riskPaths 门禁写范围保护
 * 4. plan / review 写工具（write/edit）路径白名单、预算断路器、过夜续命状态机与子代理契约装配验真
 * 5. 模型底层家族提取与按角色硬最小权限工具裁剪
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicWriteJson, withFileLock } from "./fs-atomic.mjs";
import {
  appendBusEvent,
  redactSensitiveText,
  resolveGitRoot,
  resolveRealPath,
  stripAnsiAndControl,
} from "./repo-utils.mjs";

const GUARD_FILE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ZEE_SKILL_ROOT = path.resolve(GUARD_FILE_DIR, "..", "..");

export function getRunsRoot() {
  const envRoot = process.env.ZEE_RUNS_ROOT?.trim();
  return envRoot ? path.resolve(envRoot) : path.join(os.homedir(), ".local", "state", "zee", "runs");
}

export const RUNS_ROOT = getRunsRoot();

export function resolveDefaultMaxDelegates(mode) {
  return String(mode || "").toLowerCase() === "night" ? 12 : 40;
}

const PROJECT_CONFIG_CACHE_MAX = 128;
const projectConfigCache = new Map();

export function clearGuardCaches() {
  projectConfigCache.clear();
}

export function readProjectConfigCached(projFile) {
  if (!projFile || typeof projFile !== "string") return null;
  const resolved = path.resolve(projFile);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    projectConfigCache.delete(resolved);
    return null;
  }
  if (!stat.isFile()) {
    projectConfigCache.delete(resolved);
    return null;
  }
  const cached = projectConfigCache.get(resolved);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.config;
  }
  let parsed = null;
  try {
    const raw = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      parsed = raw;
    }
  } catch {
    parsed = null;
  }
  if (projectConfigCache.has(resolved)) {
    projectConfigCache.delete(resolved);
  } else if (projectConfigCache.size >= PROJECT_CONFIG_CACHE_MAX) {
    const oldestKey = projectConfigCache.keys().next().value;
    if (oldestKey !== undefined) projectConfigCache.delete(oldestKey);
  }
  projectConfigCache.set(resolved, { mtimeMs: stat.mtimeMs, size: stat.size, config: parsed });
  return parsed;
}

export const PROTECTED_PATHS = new Set([
  "/",
  "/*",
  "/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/var",
  "/lib",
  "/boot",
  "/dev",
  "/home",
  "/root",
  "/System",
  "/Applications",
  "~",
  "$HOME",
  "${HOME}",
  "%SystemRoot%",
  "%WINDIR%",
  "%USERPROFILE%",
  "%ProgramFiles%",
  "$env:SystemRoot",
  "$env:USERPROFILE",
]);

const WIN_PROTECTED_SUBDIRS = new Set([
  "windows",
  "program files",
  "program files (x86)",
  "users",
  "programdata",
  "system volume information",
]);

const DB_CLIENTS = new Set(["psql", "mysql", "sqlite3", "mariadb", "mongosh", "sqlcmd"]);
const CONTAINER_RUNNERS = new Set(["docker", "podman", "kubectl"]);
const DROP_DB_RE = /\bdrop\s+database\b(?:\s+if\s+exists)?\s+[`"'\[]?\w+[`"'\]]?/i;
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const READ_ONLY_INSPECT_PROGS = new Set([
  "grep", "rg", "egrep", "fgrep", "cat", "bat", "head", "tail", "less", "more", "echo", "printf", "findstr",
]);
const PARENT_MODEL_ALIASES = new Set(["inherit-parent", "inherit", "auto"]);

const PLAN_ALLOWED_ROOT_FILES = new Set([
  "GLOSSARY.md",
  "GLOSSARY-MAP.md",
  "plan.md",
  "SPEC.md",
  "ARCHITECTURE.md",
  "DESIGN.md",
]);

const SHELL_ESCAPE_CHARS = new Set([
  "\\", '"', "'", "$", "`", " ", "\t", "\r", "\n", ";", "|", "&", ">", "<", "(", ")",
]);

function isShellEscapeTarget(nextCh) {
  return nextCh !== undefined && SHELL_ESCAPE_CHARS.has(nextCh);
}

function looksLikeWindowsPathPrefix(str) {
  return /^[a-zA-Z]:[\\/]/.test(str) || /^[a-zA-Z]:$/.test(str) || /^\\\\[^\\]/.test(str);
}

function normalizeForPathCompare(targetPath) {
  const resolved = resolveRealPath(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathsEqual(a, b) {
  return Boolean(a && b && normalizeForPathCompare(a) === normalizeForPathCompare(b));
}

function exeBasename(token) {
  const raw = String(token || "");
  const norm = raw.replace(/\\/g, "/");
  const base = path.posix.basename(norm).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

export function normalizeToolPath(rawPath, cwd) {
  let cleaned = String(rawPath || "").trim();
  if (cleaned.startsWith("@")) cleaned = cleaned.slice(1);
  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/") || cleaned.startsWith("~\\")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  } else if (cleaned.startsWith("$HOME/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(6));
  } else if (cleaned.startsWith("${HOME}/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(8));
  }
  return path.resolve(cwd || process.cwd(), cleaned);
}

export function isWithinDir(targetPath, parentDir) {
  if (!parentDir || !targetPath) return false;
  const rel = path.relative(normalizeForPathCompare(parentDir), normalizeForPathCompare(targetPath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel))
  );
}

export function isAllowedZeeTmpPath(targetPath, repoCwd = "", precomputedRepoRoot = undefined) {
  if (!targetPath) return false;
  const resolved = path.resolve(targetPath);
  if (repoCwd) {
    if (isWithinDir(resolved, repoCwd)) return false;
    const repoRoot = precomputedRepoRoot !== undefined ? precomputedRepoRoot : resolveGitRoot(repoCwd);
    if (repoRoot && isWithinDir(resolved, repoRoot)) return false;
  }

  const tmpRoots = new Set([
    "/tmp",
    "/private/tmp",
    path.resolve("/tmp"),
    path.resolve("/private/tmp"),
    path.resolve(os.tmpdir()),
  ]);
  if (process.platform === "win32") {
    const driveRoot = path.parse(resolved).root;
    if (driveRoot) {
      tmpRoots.add(path.join(driveRoot, "tmp"));
      tmpRoots.add(path.join(driveRoot, "private", "tmp"));
    }
  }
  const normResolved = normalizeForPathCompare(resolved);
  for (const root of tmpRoots) {
    const normRoot = normalizeForPathCompare(root);
    const rel = path.relative(normRoot, normResolved);
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../") || path.isAbsolute(rel)) {
      continue;
    }
    const firstSeg = rel.split(/[\\/]/)[0];
    if (firstSeg && /^zee-[a-z0-9][a-z0-9_.-]*$/i.test(firstSeg)) {
      return true;
    }
  }
  return false;
}

export function isReadOnlyRoleWriteAllowed(rawPath, cwd, extraAllowedDirs = []) {
  if (!rawPath) return false;
  const effectiveCwd = cwd || process.cwd();
  const target = normalizeToolPath(rawPath, effectiveCwd);
  if (isWithinDir(target, getRunsRoot())) return true;
  if (isAllowedZeeTmpPath(target, effectiveCwd)) return true;
  return extraAllowedDirs.some((dir) => Boolean(dir && isWithinDir(target, dir)));
}

export function isWriteAllowedUnderGate(rawPath, cwd, gateMode, extraAllowedDirs = []) {
  if (!rawPath) return false;
  const effectiveCwd = cwd || process.cwd();
  const target = resolveRealPath(normalizeToolPath(rawPath, effectiveCwd));

  if (isWithinDir(target, getRunsRoot())) return true;
  if (extraAllowedDirs.some((dir) => Boolean(dir && isWithinDir(target, dir)))) return true;

  const gitRoot = resolveGitRoot(effectiveCwd);
  if (isAllowedZeeTmpPath(target, effectiveCwd, gitRoot)) return true;

  const repoRoot = gitRoot || resolveRealPath(effectiveCwd);
  const docsDir = path.join(repoRoot, "docs");

  if ((gateMode === "plan" || gateMode === "review") && pathsEqual(target, path.join(repoRoot, ".agents", "gardening-queue.jsonl"))) {
    return true;
  }

  if (gateMode === "plan") {
    if (isWithinDir(target, path.join(repoRoot, ".scratch"))) return true;
    if (isWithinDir(target, path.join(docsDir, "plans"))) return true;
    if (isWithinDir(target, path.join(docsDir, "adr"))) return true;
    const projectJsonPath = path.join(repoRoot, ".agents", "zee.project.json");
    if (pathsEqual(target, projectJsonPath)) {
      return !fs.existsSync(projectJsonPath);
    }
    return (
      (pathsEqual(path.dirname(target), repoRoot) || pathsEqual(path.dirname(target), docsDir)) &&
      PLAN_ALLOWED_ROOT_FILES.has(path.basename(target))
    );
  }

  return false;
}

function globRiskPatternToRegex(pattern) {
  let reStr = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      reStr += ".*";
      i += 1;
      if (pattern[i + 1] === "/") i += 1;
    } else if (ch === "*") {
      reStr += "[^/]*";
    } else if (ch === "?") {
      reStr += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      reStr += `\\${ch}`;
    } else {
      reStr += ch;
    }
  }
  reStr += "$";
  return new RegExp(reStr, process.platform === "win32" ? "i" : "");
}

export function isProtectedGateOrRiskPath(rawPath, cwd) {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) return null;
  const effectiveCwd = cwd || process.cwd();
  const repoRoot = resolveGitRoot(effectiveCwd) || resolveRealPath(effectiveCwd);
  const absTarget = resolveRealPath(normalizeToolPath(rawPath, effectiveCwd));

  if (!isWithinDir(absTarget, repoRoot)) return null;
  const relPath = path.relative(repoRoot, absTarget).replace(/\\/g, "/");
  if (!relPath || relPath === "." || relPath.startsWith("../") || path.isAbsolute(relPath)) return null;

  const relLow = relPath.toLowerCase();
  const baseLow = path.posix.basename(relPath).toLowerCase();

  // 1. 静态门禁配置保护列表
  if (/(?:^|\/)\.github\/workflows\//i.test(relPath)) {
    return { protected: true, ruleId: "gate:ci-workflow", relPath };
  }
  if (relLow === ".gitlab-ci.yml") {
    return { protected: true, ruleId: "gate:gitlab-ci", relPath };
  }
  if (relLow === "hooks.json" || relLow === ".agents/hooks.json") {
    return { protected: true, ruleId: "gate:hooks-config", relPath };
  }
  if (relLow === ".agents/rules.md") {
    return { protected: true, ruleId: "gate:agent-rules", relPath };
  }
  if (/(?:^|\/)\.agents\/verify-ctl[^/]*$/i.test(relPath) || /(?:^|\/)verify-[^/]+\//i.test(relPath)) {
    return { protected: true, ruleId: "gate:verify-ctl", relPath };
  }
  if (relLow === ".agents/zee.project.json" || /(?:^|\/)\.agents\/zee\.project\.json$/i.test(relPath)) {
    return { protected: true, ruleId: "gate:project-policy", relPath };
  }
  if (/(?:^|\/)\.husky\//i.test(relPath) || baseLow === "lefthook.yml" || baseLow === "lefthook.yaml" || baseLow === ".pre-commit-config.yaml") {
    return { protected: true, ruleId: "gate:git-hooks", relPath };
  }
  if (/(?:^|\/)__snapshots__\//i.test(relPath)) {
    return { protected: true, ruleId: "gate:snapshots", relPath };
  }
  if (/^(?:eslint\.config\.|\.eslintrc|biome\.json|\.?ruff\.toml$)/i.test(baseLow)) {
    return { protected: true, ruleId: "gate:linter-config", relPath };
  }
  if (/^tsconfig.*\.json$/i.test(baseLow)) {
    return { protected: true, ruleId: "gate:tsconfig", relPath };
  }
  if (/^(?:vitest|jest|playwright)\.config\./i.test(baseLow)) {
    return { protected: true, ruleId: "gate:test-runner-config", relPath };
  }
  if (baseLow === "pyproject.toml" || baseLow === "cargo.toml") {
    return { protected: true, ruleId: "gate:project-manifest", relPath };
  }

  // 2. 动态项目级 .agents/zee.project.json#riskPaths[]
  const projCandidates = [
    path.join(repoRoot, ".agents", "zee.project.json"),
    path.join(path.resolve(effectiveCwd), ".agents", "zee.project.json"),
  ];
  const seenProjFiles = new Set();
  for (const projFile of projCandidates) {
    const resolvedProj = path.resolve(projFile);
    if (seenProjFiles.has(resolvedProj)) continue;
    seenProjFiles.add(resolvedProj);
    const cfg = readProjectConfigCached(resolvedProj);
    if (!cfg) continue;
    const riskPaths = Array.isArray(cfg.riskPaths) ? cfg.riskPaths : [];
    for (const rawEntry of riskPaths) {
      if (typeof rawEntry !== "string") continue;
      const cleanRaw = rawEntry.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!cleanRaw) continue;
      let prefix = cleanRaw;
      if (prefix.endsWith("/**")) prefix = prefix.slice(0, -3);
      else if (prefix.endsWith("/*") && !prefix.slice(0, -2).includes("*")) prefix = prefix.slice(0, -2);
      prefix = prefix.replace(/\/+$/, "");
      if (!prefix) continue;

      if (prefix.includes("*") || prefix.includes("?")) {
        if (globRiskPatternToRegex(cleanRaw).test(relPath)) {
          return { protected: true, ruleId: `riskPath:${cleanRaw}`, relPath };
        }
        continue;
      }

      const cmpRel = process.platform === "win32" ? relPath.toLowerCase() : relPath;
      const cmpPat = process.platform === "win32" ? prefix.toLowerCase() : prefix;
      if (cmpRel === cmpPat || cmpRel.startsWith(`${cmpPat}/`)) {
        return { protected: true, ruleId: `riskPath:${cleanRaw}`, relPath };
      }
    }
    break;
  }

  return null;
}

export function tokenizeShell(segment) {
  const tokens = [];
  let current = "";
  let quote = null;
  let escaping = false;
  let substParenDepth = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        const nextCh = segment[i + 1];
        if (looksLikeWindowsPathPrefix(current) && nextCh === '"') {
          current += ch;
          continue;
        }
        if (looksLikeWindowsPathPrefix(current) && nextCh !== undefined && nextCh !== "\\") {
          current += ch;
          continue;
        }
        if (isShellEscapeTarget(nextCh)) {
          escaping = true;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\") {
      const nextCh = segment[i + 1];
      if (looksLikeWindowsPathPrefix(current)) {
        current += ch;
        continue;
      }
      if (isShellEscapeTarget(nextCh)) {
        escaping = true;
        continue;
      }
    }
    if (ch === "$" && segment[i + 1] === "(") {
      substParenDepth += 1;
      current += "$(";
      i += 1;
      continue;
    }
    if (substParenDepth > 0) {
      if (ch === "(") substParenDepth += 1;
      else if (ch === ")") substParenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

export function splitShellSegments(command, { keepPipes = false } = {}) {
  const segments = [];
  let current = "";
  let quote = null;
  let escaping = false;
  let substParenDepth = 0;
  let substBraceDepth = 0;
  let quoteStartIdx = -1;

  const flush = () => {
    if (current.trim()) segments.push(current.trim());
    current = "";
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") { quote = null; quoteStartIdx = -1; }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        const insideQuote = quoteStartIdx >= 0 ? command.slice(quoteStartIdx + 1, i) : "";
        const nextCh = command[i + 1];
        if (looksLikeWindowsPathPrefix(insideQuote) && nextCh === '"') {
          current += ch;
          continue;
        }
        if (isShellEscapeTarget(nextCh)) {
          current += ch;
          escaping = true;
          continue;
        }
      }
      current += ch;
      if (ch === '"') { quote = null; quoteStartIdx = -1; }
      continue;
    }
    if (ch === "\\") {
      const lastWord = current.split(/\s+/).pop() || "";
      if (!looksLikeWindowsPathPrefix(lastWord) && isShellEscapeTarget(command[i + 1])) {
        current += ch;
        escaping = true;
        continue;
      }
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoteStartIdx = i;
      current += ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      substParenDepth += 1;
      current += "$(";
      i += 1;
      continue;
    }
    if (substParenDepth > 0) {
      if (ch === "(") substParenDepth += 1;
      else if (ch === ")") substParenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "{") {
      substBraceDepth += 1;
      current += "${";
      i += 1;
      continue;
    }
    if (substBraceDepth > 0) {
      if (ch === "{") substBraceDepth += 1;
      else if (ch === "}") substBraceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === ")") {
      flush();
      continue;
    }
    if (ch === "{" || ch === "}") {
      const prev = command[i - 1];
      const next = command[i + 1];
      const prevBoundary = prev === undefined || /[\s;|&(\n{]/.test(prev);
      const nextBoundary = next === undefined || /[\s;|&)\n};]/.test(next);
      if (prevBoundary && nextBoundary) {
        flush();
        continue;
      }
    }
    if (ch === ";" || ch === "\n") {
      flush();
      continue;
    }
    if (ch === "|" || ch === "&") {
      const next = command[i + 1];
      if (ch === "&" && command[i - 1] === ">") {
        current += ch;
        continue;
      }
      // keepPipes：单个 | 不切分，整条管道保留为一段（DROP DATABASE 检测需要 `echo ... | psql` 整体匹配）
      if (keepPipes && ch === "|" && next !== "|") {
        current += ch;
        continue;
      }
      flush();
      if (next === ch) i += 1;
      continue;
    }
    current += ch;
  }
  flush();
  return segments;
}

function extractCommandSubstitutions(command, { quotesAreLiteral = false } = {}) {
  const subs = [];
  let quote = null;
  let escaping = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && isShellEscapeTarget(command[i + 1])) {
      escaping = true;
      continue;
    }
    if (ch === "`") {
      let j = i + 1;
      let innerEsc = false;
      while (j < command.length) {
        const c = command[j];
        if (innerEsc) innerEsc = false;
        else if (c === "\\") innerEsc = true;
        else if (c === "`") break;
        j += 1;
      }
      if (j < command.length && command[j] === "`") {
        const inner = command.slice(i + 1, j).trim();
        if (inner) subs.push(inner);
        i = j;
      }
      continue;
    }
    // 双引号内的 $( ) 仍会执行，只有单引号内才是字面量；quotesAreLiteral 用于未加引号的 heredoc 正文
    if (quote === '"' && ch === '"') {
      quote = null;
      continue;
    }
    if (!quote && !quotesAreLiteral && (ch === "'" || ch === '"')) {
      quote = ch;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
      let depth = 1;
      let j = i + 2;
      let innerQuote = null;
      let innerEsc = false;
      while (j < command.length && depth > 0) {
        const c = command[j];
        if (innerEsc) innerEsc = false;
        else if (innerQuote === "'") { if (c === "'") innerQuote = null; }
        else if (innerQuote === '"') {
          if (c === "\\" && isShellEscapeTarget(command[j + 1])) innerEsc = true;
          else if (c === '"') innerQuote = null;
        } else if (c === "\\" && isShellEscapeTarget(command[j + 1])) innerEsc = true;
        else if (c === "'" || c === '"') innerQuote = c;
        else if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = command.slice(i + 2, j - 1).trim();
        if (inner) subs.push(inner);
        i = j - 1;
      }
    }
  }
  return subs;
}

const SUDO_VALUE_OPTS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
const ENV_VALUE_OPTS = new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]);
const WRAPPER_VALUE_OPTS = new Map([
  ["exec", new Set(["-a"])],
  ["nohup", new Set()],
  ["time", new Set(["-f", "--format", "-o", "--output"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])],
]);

export function stripLeadingEnvAssignments(tokens) {
  let idx = 0;
  if (tokens[idx] === "export" || tokens[idx] === "local" || tokens[idx] === "readonly") {
    let j = idx + 1;
    while (j < tokens.length && (tokens[j].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[j]) || /^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[j]))) {
      j += 1;
    }
    if (j >= tokens.length) return [];
  }
  while (idx < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
      idx += 1;
      continue;
    }
    if (tokens[idx] === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (ENV_VALUE_OPTS.has(t) && idx + 1 < tokens.length) { idx += 2; continue; }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx += 1; continue; }
        break;
      }
      continue;
    }
    if (tokens[idx] === "sudo") {
      idx += 1;
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (SUDO_VALUE_OPTS.has(t) && idx + 1 < tokens.length) { idx += 2; continue; }
        if (t.startsWith("-")) { idx += 1; continue; }
        break;
      }
      continue;
    }
    // 只改变执行方式、不改变被执行命令的包装前缀
    if (tokens[idx] === "command" || tokens[idx] === "builtin") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        const opt = tokens[idx];
        idx += 1;
        // command -v / -V 只查询命令位置，不执行
        if (opt === "-v" || opt === "-V") return [];
        if (opt === "--") break;
      }
      continue;
    }
    const wrapperValueOpts = WRAPPER_VALUE_OPTS.get(tokens[idx]);
    if (wrapperValueOpts) {
      const isTimeout = tokens[idx] === "timeout";
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        if (tokens[idx] === "--") { idx += 1; break; }
        idx += wrapperValueOpts.has(tokens[idx]) ? 2 : 1;
      }
      // timeout 的第一个位置参数是时长
      if (isTimeout && idx < tokens.length) idx += 1;
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_VALUE_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const REDIRECT_OP_RE = /^\d*(?:<<<|<<-?|<>|<&|>&|>>|&>>|&>|<|>)/;

// shell 是否从标准输入读取脚本：没有 -c、没有脚本文件参数，或显式给出 -s / -
function readsScriptFromStdin(tokens) {
  if (tokens.length === 0 || !SHELL_NAMES.has(exeBasename(tokens[0]))) return false;
  let endOfOpts = false;
  for (let j = 1; j < tokens.length; j++) {
    const t = tokens[j];
    const redirect = t.match(REDIRECT_OP_RE);
    if (redirect) {
      if (redirect[0].length === t.length) j += 1;
      continue;
    }
    if (t === "-") return true;
    if (!endOfOpts && (t.startsWith("-") || t.startsWith("+"))) {
      if (t === "--") endOfOpts = true;
      else if (SHELL_VALUE_OPTS.has(t)) j += 1;
      else if (/^-[a-zA-Z]+$/.test(t) && t.includes("c")) return false;
      else if (/^-[a-zA-Z]+$/.test(t) && t.includes("s")) return true;
      continue;
    }
    return false;
  }
  return true;
}

// 扫描一行里的 heredoc 操作符；跳过 <<< here-string、(( )) 算术与引号内文本。
// 双引号里的 $( ) 是新的命令上下文：git commit -m "$(cat <<'EOF' ...)" 的 heredoc 同样要识别
function scanHeredocOperators(line) {
  const ops = [];
  const stack = [];
  let escaping = false;
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    const ctx = stack[stack.length - 1];
    if (escaping) { escaping = false; continue; }
    if (ctx === "'") { if (ch === "'") stack.pop(); continue; }
    if (ch === "\\" && isShellEscapeTarget(line[j + 1])) { escaping = true; continue; }
    const opensSubst = ch === "$" && line[j + 1] === "(" && line[j + 2] !== "(";
    if (ctx === '"') {
      if (ch === '"') stack.pop();
      else if (opensSubst) { stack.push("$("); j += 1; }
      continue;
    }
    if (ch === "'" || ch === '"') { stack.push(ch); continue; }
    if (opensSubst) { stack.push("$("); j += 1; continue; }
    // $( ) 里的普通圆括号要配对，避免提前退出命令替换
    if ((ctx === "$(" || ctx === "(") && ch === "(") { stack.push("("); continue; }
    if ((ctx === "$(" || ctx === "(") && ch === ")") { stack.pop(); continue; }
    if (ch === "(" && line[j + 1] === "(") {
      const close = line.indexOf("))", j + 2);
      if (close >= 0) { j = close + 1; continue; }
    }
    if (ch !== "<" || line[j + 1] !== "<") continue;
    if (line[j + 2] === "<") { j += 2; continue; }
    let k = j + 2;
    const stripTabs = line[k] === "-";
    if (stripTabs) k += 1;
    while (k < line.length && (line[k] === " " || line[k] === "\t")) k += 1;
    const m = line.slice(k).match(/^(?:'([^']+)'|"([^"]+)"|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/);
    if (m) {
      ops.push({ delim: m[1] || m[2] || m[3] || m[4], stripTabs, quoted: m[4] === undefined });
      j = k + m[0].length - 1;
    }
  }
  return ops;
}

// heredoc 接收方：所在阶段或同一管道的下游是从标准输入读脚本的 shell → "shell"，是数据库客户端 → "db"
function resolveHeredocReceivers(line, expected) {
  const receivers = [];
  for (const pipeline of splitShellSegments(line, { keepPipes: true })) {
    const stages = splitShellSegments(pipeline).map((stage) => ({
      count: scanHeredocOperators(stage).length,
      tokens: stripLeadingEnvAssignments(tokenizeShell(stage)),
    }));
    stages.forEach((stage, idx) => {
      if (stage.count === 0) return;
      let kind = "other";
      for (const consumer of stages.slice(idx)) {
        if (readsScriptFromStdin(consumer.tokens)) { kind = "shell"; break; }
        if (segmentInvokesDbClient(consumer.tokens)) { kind = "db"; break; }
      }
      for (let k = 0; k < stage.count; k++) receivers.push(kind);
    });
  }
  return receivers.length === expected ? receivers : [];
}

// 解析 heredoc：stripped 是去掉正文后的命令文本；heredocs 记录正文、分隔符是否加引号与接收方
export function parseHeredocs(command) {
  const lines = String(command || "").split(/\r?\n/);
  const out = [];
  const heredocs = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    out.push(line);
    i += 1;
    const ops = scanHeredocOperators(line);
    if (ops.length === 0) continue;
    const receivers = resolveHeredocReceivers(line, ops.length);
    ops.forEach((op, idx) => {
      const body = [];
      while (i < lines.length) {
        const candidate = op.stripTabs ? lines[i].replace(/^\t+/, "") : lines[i];
        i += 1;
        if (candidate === op.delim) break;
        body.push(candidate);
      }
      heredocs.push({ quoted: op.quoted, receiver: receivers[idx] || "other", body: body.join("\n") });
    });
  }
  return { stripped: out.join("\n"), heredocs };
}

export function stripHeredocBodies(command) {
  return parseHeredocs(command).stripped;
}

// 收集命令实际会执行的全部命令文本：命令替换、shell -c / eval / cmd /c / powershell -c 载荷、
// 喂给 shell 的 heredoc 与 here-string；喂给数据库客户端的 heredoc 正文单独放进 sqlBodies
export function collectExecutedCommands(command, maxDepth = 5) {
  const commands = [];
  const sqlBodies = [];
  const visit = (cmd, depth) => {
    const { stripped, heredocs } = parseHeredocs(cmd);
    commands.push(stripped);
    for (const doc of heredocs) {
      if (doc.receiver === "db") sqlBodies.push(doc.body);
    }
    if (depth <= 0 || !stripped) return;
    for (const doc of heredocs) {
      if (doc.receiver === "shell") visit(doc.body, depth - 1);
      // 分隔符未加引号时，正文会先做命令替换；正文里的引号只是字面量
      if (!doc.quoted) {
        for (const sub of extractCommandSubstitutions(doc.body, { quotesAreLiteral: true })) visit(sub, depth - 1);
      }
    }
    for (const sub of extractCommandSubstitutions(stripped)) visit(sub, depth - 1);
    for (const seg of splitShellSegments(stripped)) {
      const tokens = stripLeadingEnvAssignments(tokenizeShell(seg));
      if (tokens.length < 2) continue;
      const verb = exeBasename(tokens[0]);

      if (SHELL_NAMES.has(verb)) {
        let j = 1;
        while (j < tokens.length) {
          const opt = tokens[j];
          if (opt === "--") break;
          if (opt === "-c" || (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(opt) && !opt.startsWith("--"))) {
            if (j + 1 < tokens.length) visit(tokens[j + 1], depth - 1);
            break;
          }
          if ((opt === "-o" || opt === "+o") && j + 1 < tokens.length) { j += 2; continue; }
          if (opt.startsWith("-") || opt.startsWith("+")) { j += 1; continue; }
          break;
        }
        // here-string 喂给 shell：bash <<< "cmd"
        if (readsScriptFromStdin(tokens)) {
          for (let k = 1; k < tokens.length; k++) {
            if (tokens[k] === "<<<" && k + 1 < tokens.length) visit(tokens[k + 1], depth - 1);
            else if (tokens[k].startsWith("<<<") && tokens[k].length > 3) visit(tokens[k].slice(3), depth - 1);
          }
        }
      } else if (verb === "eval") {
        visit(tokens.slice(1).join(" "), depth - 1);
      } else if (verb === "cmd") {
        let j = 1;
        while (j < tokens.length) {
          const optLow = tokens[j].toLowerCase();
          if (optLow === "/c" || optLow === "/k") {
            const payload = tokens.slice(j + 1).join(" ").trim();
            if (payload) visit(payload, depth - 1);
            break;
          }
          if (optLow.startsWith("/")) { j += 1; continue; }
          break;
        }
      } else if (verb === "powershell" || verb === "pwsh") {
        let j = 1;
        while (j < tokens.length) {
          const optLow = tokens[j].toLowerCase();
          if (optLow === "-c" || optLow === "-command" || optLow === "/c" || optLow === "/command") {
            const payload = tokens.slice(j + 1).join(" ").trim();
            if (payload) visit(payload, depth - 1);
            break;
          }
          if (["-executionpolicy", "-ep", "-windowstyle", "-w", "-workingdirectory", "-wd"].includes(optLow)) {
            j += 2;
            continue;
          }
          if (optLow.startsWith("-") || optLow.startsWith("/")) { j += 1; continue; }
          break;
        }
      }
    }
  };
  visit(String(command || ""), maxDepth);
  return { commands, sqlBodies };
}

export function getAllNestedCommands(command, maxDepth = 5) {
  return collectExecutedCommands(command, maxDepth).commands;
}

function isWindowsProtectedLiteral(clean) {
  const unquoted = clean.replace(/^["']|["']$/g, "").trim();
  if (!unquoted) return false;
  if (/^[a-zA-Z]:[\\/]*\*?$/.test(unquoted)) return true;
  if (/^%(?:systemroot|windir|userprofile|programfiles|programfiles\(x86\)|programdata)%(?:[\\/]\*?)?$/i.test(unquoted)) {
    return true;
  }
  if (/^\$env:(?:systemroot|windir|userprofile|programfiles|programdata)(?:[\\/]\*?)?$/i.test(unquoted)) {
    return true;
  }
  const winDriveMatch = unquoted.match(/^[a-zA-Z]:[\\/](.+?)[\\/]*\*?$/);
  if (winDriveMatch) {
    const first = winDriveMatch[1].replace(/[\\/]+$/, "").toLowerCase();
    if (WIN_PROTECTED_SUBDIRS.has(first)) return true;
  }
  return false;
}

// 末段是纯通配（*、*/、.*、**）时，删除目标视为其父目录：rm -rf ./* 等于清空当前目录
const GLOB_ONLY_SEGMENT_RE = /^[*?.]*\*[*?.]*$/;

function resolveDeleteCandidate(target) {
  const trimmed = target.replace(/[\\/]+$/, "");
  const lastSep = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (!GLOB_ONLY_SEGMENT_RE.test(trimmed.slice(lastSep + 1))) return target;
  const parent = lastSep < 0 ? "." : trimmed.slice(0, lastSep) || "/";
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}/` : parent;
}

// shell 语境的路径：$PWD / ${PWD}、裸 $HOME，以及 Windows 上 Git Bash / Cygwin 的 /c/... 盘符写法
export function normalizeShellPath(rawPath, cwd) {
  let cleaned = String(rawPath || "").trim();
  const base = cwd || process.cwd();
  const pwd = cleaned.match(/^(?:\$PWD|\$\{PWD\})(?=$|[\\/])/);
  if (pwd) cleaned = base + cleaned.slice(pwd[0].length);
  else if (cleaned === "$HOME" || cleaned === "${HOME}") cleaned = os.homedir();
  if (process.platform === "win32") {
    const drive = cleaned.match(/^\/(?:cygdrive\/)?([a-zA-Z])(?=$|\/)/);
    if (drive) cleaned = `${drive[1].toUpperCase()}:/${cleaned.slice(drive[0].length).replace(/^\/+/, "")}`;
  }
  return normalizeToolPath(cleaned, base);
}

// 切换当前目录的命令（POSIX 与 PowerShell）；删除检测与 worker-guard 写入检测共用
const CD_COMMANDS = new Set(["cd", "pushd", "chdir", "set-location", "sl", "push-location"]);
const PS_CD_COMMANDS = new Set(["set-location", "sl", "push-location"]);
const PS_CD_PATH_PARAMS = new Set(["-path", "-literalpath", "-lp", "-pspath"]);

/**
 * 解析切换目录的命令。不是切目录命令返回 null；否则返回 { dir }，dir 是新目录的原始写法，
 * 静态无法确定新目录时（cd -、pushd -n、pushd +N、无参数 pushd）为 ""，表示保持当前目录。
 */
export function parseCdCommand(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  const verb = exeBasename(tokens[0]);
  if (!CD_COMMANDS.has(verb)) return null;
  const goesHomeWithoutArg = verb === "cd" || verb === "chdir";
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (PS_CD_COMMANDS.has(verb) && t.startsWith("-")) {
      const colon = t.indexOf(":");
      const param = (colon > 0 ? t.slice(0, colon) : t).toLowerCase();
      if (PS_CD_PATH_PARAMS.has(param)) return { dir: colon > 0 ? t.slice(colon + 1) : tokens[i + 1] || "" };
      if (colon < 0 && param === "-stackname") i += 1;
      continue;
    }
    if (t === "-") return { dir: "" };
    if (t === "--") return { dir: tokens[i + 1] || (goesHomeWithoutArg ? "~" : "") };
    if (verb === "pushd" && (t === "-n" || /^[+-]\d+$/.test(t))) return { dir: "" };
    // cmd.exe 的 cd /d <路径>；单独的 /d 在 Git Bash 里是 D 盘根目录
    if (goesHomeWithoutArg && t.toLowerCase() === "/d" && i + 1 < tokens.length) continue;
    if (t.startsWith("-")) continue;
    return { dir: t };
  }
  return { dir: goesHomeWithoutArg ? "~" : "" };
}

// 递归删除的项目级保护根：会话目录与它所在的 git 仓库根（目标是它们本身或祖先目录即命中）
function computeGuardRoots(cwd) {
  const roots = [path.resolve(cwd)];
  const gitRoot = resolveGitRoot(cwd);
  if (gitRoot) roots.push(gitRoot);
  return roots;
}

function isProtectedTarget(arg, cwd, guardRoots = []) {
  const clean = String(arg || "").trim();
  if (!clean) return false;
  if (PROTECTED_PATHS.has(clean)) return true;
  if (isWindowsProtectedLiteral(clean)) return true;
  if ((clean.endsWith("/*") || clean.endsWith("\\*")) && PROTECTED_PATHS.has(clean.slice(0, -2))) return true;
  const candidate = resolveDeleteCandidate(clean);
  if (PROTECTED_PATHS.has(candidate)) return true;
  try {
    const resolved = normalizeShellPath(candidate, cwd || process.cwd());
    if (resolved === "/" || pathsEqual(resolved, path.resolve(os.homedir()))) return true;
    const parsed = path.parse(resolved);
    if (parsed.root && pathsEqual(resolved, parsed.root)) return true;
    if (process.platform === "win32" && isWindowsProtectedLiteral(resolved)) return true;
    const PROTECTED_ABS = ["/etc", "/usr", "/bin", "/sbin", "/var", "/lib", "/boot", "/dev", "/home", "/root", "/System", "/Applications"];
    if (PROTECTED_ABS.some((p) => resolved === p || pathsEqual(resolved, path.resolve(p)))) return true;
    return guardRoots.some((root) => isWithinDir(root, resolved));
  } catch {
    return false;
  }
}

function getCurrentGitBranch(cwd) {
  try {
    return execFileSync("git", ["-C", cwd || process.cwd(), "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

const FIND_NARROWING_PREDICATES = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname",
  "-empty", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-used", "-size", "-user", "-group",
  "-nouser", "-nogroup", "-uid", "-gid", "-perm", "-links", "-inum", "-samefile",
]);
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_EXEC_DELETE_VERBS = new Set(["rm", "rmdir", "unlink", "shred"]);
const XARGS_VALUE_OPTS = new Set([
  "-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a",
  "--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-lines", "--max-chars", "--eof", "--replace",
]);

function parseRmInvocation(tokens) {
  let hasR = false;
  let hasF = false;
  let hasNoPreserve = false;
  const targets = [];
  let endOfOpts = false;
  for (let i = 1; i < tokens.length; i++) {
    const arg = tokens[i];
    const low = arg.toLowerCase();
    if (arg === "--") { endOfOpts = true; continue; }
    if (!endOfOpts && arg.startsWith("-")) {
      if (low === "--no-preserve-root") hasNoPreserve = true;
      else if (low === "--recursive" || low === "-recurse" || low === "-rec") hasR = true;
      else if (low === "--force" || low === "-force" || low === "-fo") hasF = true;
      else if (low === "-path" || low === "-literalpath") {
        if (i + 1 < tokens.length) { targets.push(tokens[i + 1]); i += 1; }
      } else if (!arg.startsWith("--") && /^-[a-zA-Z]+$/.test(arg)) {
        if (/[rR]/.test(arg)) hasR = true;
        if (/[fF]/.test(arg)) hasF = true;
      }
    } else {
      targets.push(arg);
    }
  }
  return { hasR, hasF, hasNoPreserve, targets };
}

function matchDeleteCommand(verb, tokens, guarded) {
  if (verb === "rm" || verb === "remove-item" || verb === "ri") {
    const { hasR, hasF, hasNoPreserve, targets } = parseRmInvocation(tokens);
    if (hasNoPreserve) return "检测到 rm --no-preserve-root 极端破坏性删除命令";
    if (hasR && hasF && targets.some(guarded)) {
      return `检测到针对系统保护目录、盘符根、家目录或项目根的递归强制删除命令 (${verb})`;
    }
    return null;
  }

  if (verb === "rd" || verb === "rmdir") {
    let hasS = false;
    const targets = [];
    for (let i = 1; i < tokens.length; i++) {
      const arg = tokens[i];
      const low = arg.toLowerCase();
      if (low === "/s" || low === "-r" || low === "--recursive" || low === "-recurse" || low === "-rec") hasS = true;
      else if (low === "-path" || low === "-literalpath") {
        if (i + 1 < tokens.length) { targets.push(tokens[i + 1]); i += 1; }
      } else if (low.startsWith("/") && low.length <= 3) continue;
      else if (low.startsWith("-")) {
        if (!arg.startsWith("--") && /^-[a-zA-Z]+$/.test(arg) && /[rR]/.test(arg)) hasS = true;
        continue;
      } else targets.push(arg);
    }
    if (hasS && targets.some(guarded)) {
      return `检测到针对系统保护目录、盘符根、家目录或项目根的递归删除命令 (${verb})`;
    }
    return null;
  }

  if (verb === "del" || verb === "erase") {
    let hasS = false;
    let hasF = false;
    const targets = [];
    for (let i = 1; i < tokens.length; i++) {
      const arg = tokens[i];
      const low = arg.toLowerCase();
      if (low === "/s" || low === "--recursive" || low === "-recurse" || low === "-rec") hasS = true;
      else if (low === "/f" || low === "/q" || low === "--force" || low === "-force" || low === "-fo") hasF = true;
      else if (low === "-path" || low === "-literalpath") {
        if (i + 1 < tokens.length) { targets.push(tokens[i + 1]); i += 1; }
      } else if (low.startsWith("/") && low.length <= 3) continue;
      else if (low.startsWith("-")) {
        if (!arg.startsWith("--") && /^-[a-zA-Z]+$/.test(arg)) {
          if (/[rR]/.test(arg)) hasS = true;
          if (/[fF]/.test(arg)) hasF = true;
        }
      } else targets.push(arg);
    }
    if (hasS && hasF && targets.some(guarded)) {
      return `检测到针对系统保护目录、盘符根、家目录或项目根的强制递归删除命令 (${verb})`;
    }
  }
  return null;
}

// find 批量删除：-delete 或 -exec rm 等；带 -name/-path/-empty 等收窄条件时视为有针对性的清理而放行
function matchFindDelete(tokens, guarded) {
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t === "-H" || t === "-L" || t === "-P" || /^-O\d*$/.test(t)) { i += 1; continue; }
    if (t === "-D" && i + 1 < tokens.length) { i += 2; continue; }
    break;
  }
  const starts = [];
  while (i < tokens.length && !/^[-(!),]/.test(tokens[i])) { starts.push(tokens[i]); i += 1; }
  let deletes = false;
  let narrowed = false;
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j];
    if (t === "-delete") deletes = true;
    else if (FIND_EXEC_ACTIONS.has(t) && FIND_EXEC_DELETE_VERBS.has(exeBasename(tokens[j + 1] || ""))) deletes = true;
    else if ((FIND_NARROWING_PREDICATES.has(t) || t.startsWith("-newer")) && tokens[j - 1] !== "!" && tokens[j - 1] !== "-not") {
      narrowed = true;
    }
  }
  if (!deletes || narrowed) return null;
  return (starts.length > 0 ? starts : ["."]).some(guarded)
    ? "检测到针对系统保护目录、家目录或项目根的 find 批量删除命令 (find -delete / -exec rm)"
    : null;
}

// xargs 把上游输出追加为删除目标；上游是 echo / printf 字面参数时可以静态判断
function matchXargsDelete(tokens, upstreamStages, guarded) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) i += XARGS_VALUE_OPTS.has(tokens[i]) ? 2 : 1;
  const inner = stripLeadingEnvAssignments(tokens.slice(i));
  const verb = exeBasename(inner[0] || "");
  if (verb !== "rm" && verb !== "remove-item" && verb !== "ri") return null;
  const { hasR, hasF, hasNoPreserve, targets } = parseRmInvocation(inner);
  if (hasNoPreserve) return "检测到 rm --no-preserve-root 极端破坏性删除命令";
  if (!hasR || !hasF) return null;
  const piped = [];
  for (const stage of upstreamStages) {
    const upstreamVerb = exeBasename(stage[0] || "");
    if (upstreamVerb === "echo") piped.push(...stage.slice(1).filter((a) => !/^-[neE]+$/.test(a)));
    else if (upstreamVerb === "printf") piped.push(...stage.slice(2));
  }
  return [...targets, ...piped].some(guarded)
    ? `检测到经 xargs 对系统保护目录、家目录或项目根执行递归强制删除 (${verb})`
    : null;
}

function checkRootDeletion(allCmds, cwd) {
  const effectiveCwd = cwd || process.cwd();
  let guardRoots = null;
  for (const cmd of allCmds) {
    let virtualCwd = effectiveCwd;
    const guarded = (target) => {
      if (!guardRoots) guardRoots = computeGuardRoots(effectiveCwd);
      return isProtectedTarget(target, virtualCwd, guardRoots);
    };
    for (const pipeline of splitShellSegments(cmd, { keepPipes: true })) {
      const stages = splitShellSegments(pipeline).map((seg) => stripLeadingEnvAssignments(tokenizeShell(seg)));
      for (let s = 0; s < stages.length; s++) {
        const tokens = stages[s];
        if (tokens.length === 0) continue;
        const cd = parseCdCommand(tokens);
        if (cd) {
          if (cd.dir) virtualCwd = normalizeShellPath(cd.dir, virtualCwd);
          continue;
        }
        const verb = exeBasename(tokens[0]);
        const hit =
          matchDeleteCommand(verb, tokens, guarded) ||
          (verb === "find" ? matchFindDelete(tokens, guarded) : null) ||
          (verb === "xargs" ? matchXargsDelete(tokens, stages.slice(0, s), guarded) : null);
        if (hit) return hit;
      }
    }
  }
  return null;
}

const GIT_PUSH_VALUE_OPTS = new Set([
  "-o", "--push-option", "--receive-pack", "--exec", "--repo", "--signed", "--recurse-submodules",
]);

function checkTrunkForcePush(allCmds, cwd) {
  for (const cmd of allCmds) {
    for (const seg of splitShellSegments(cmd)) {
      const tokens = stripLeadingEnvAssignments(tokenizeShell(seg));
      if (tokens.length < 2 || exeBasename(tokens[0]) !== "git") continue;
      let subIdx = 1;
      let gitCwd = cwd || process.cwd();
      while (subIdx < tokens.length && tokens[subIdx].startsWith("-")) {
        const opt = tokens[subIdx];
        if (opt === "-C" && subIdx + 1 < tokens.length) {
          gitCwd = path.resolve(gitCwd, tokens[subIdx + 1]);
          subIdx += 2;
        } else if (["-c", "--git-dir", "--work-tree", "--namespace"].includes(opt) && subIdx + 1 < tokens.length) {
          subIdx += 2;
        } else {
          subIdx += 1;
        }
      }
      if (tokens[subIdx] !== "push") continue;

      let isForce = false;
      let isAllOrMirror = false;
      let isMirror = false;
      let isDelete = false;
      const positionals = [];
      const pushArgs = tokens.slice(subIdx + 1);
      for (let i = 0; i < pushArgs.length; i++) {
        const a = pushArgs[i];
        if (
          a === "-f" || a === "--force" || a === "--force-with-lease" ||
          a.startsWith("--force-with-lease=") || (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) && !a.startsWith("--"))
        ) {
          isForce = true;
          if (/^-[a-zA-Z]*d/.test(a)) isDelete = true;
        } else if (a === "--delete" || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(a)) {
          isDelete = true;
        } else if (a === "--all" || a === "--mirror") {
          isAllOrMirror = true;
          if (a === "--mirror") isMirror = true;
        } else if (GIT_PUSH_VALUE_OPTS.has(a)) {
          i += 1;
        } else if (!a.startsWith("-")) {
          positionals.push(a);
        }
      }
      const refspecs = positionals.slice(1);
      if (refspecs.some((s) => s.startsWith("+"))) isForce = true;
      // --mirror 本身就会强制覆盖并删除远端多余分支，不需要 --force
      if (isMirror) return "检测到镜像推送 (git push --mirror)，会强制覆盖或删除远端全部分支";
      // 删除远端分支：--delete <分支>，或 refspec 写成 :<分支>
      for (const spec of refspecs) {
        const cleaned = spec.replace(/^\+/, "");
        const deleted = isDelete ? cleaned : cleaned.startsWith(":") ? cleaned.slice(1) : "";
        const branchName = deleted.replace(/^refs\/heads\//, "");
        if (PROTECTED_BRANCHES.has(branchName)) {
          return `检测到删除远端受保护主干分支 "${branchName}" (git push --delete)`;
        }
      }
      if (!isForce) continue;

      if (isAllOrMirror) {
        return "检测到强制全量推送 (git push --force --all/--mirror)，可能覆盖受保护主干分支";
      }

      const currentBranch = getCurrentGitBranch(gitCwd);
      for (const spec of refspecs) {
        const cleaned = spec.replace(/^\+/, "");
        const dst = cleaned.includes(":") ? cleaned.split(":").pop() : cleaned;
        let branchName = String(dst || "").replace(/^refs\/heads\//, "");
        if (branchName === "HEAD" && currentBranch) branchName = currentBranch;
        if (PROTECTED_BRANCHES.has(branchName)) {
          return `检测到向受保护主干分支 "${branchName}" 执行强制推送 (git push --force)`;
        }
      }
      if (refspecs.length === 0 && PROTECTED_BRANCHES.has(currentBranch)) {
        return "当前处于受保护主干分支，检测到无目标强推 (git push --force)";
      }
    }
  }
  return null;
}

function segmentInvokesDbClient(tokens) {
  if (tokens.length === 0) return false;
  const verb = exeBasename(tokens[0]);
  if (DB_CLIENTS.has(verb)) return true;
  if (CONTAINER_RUNNERS.has(verb)) {
    for (let i = 1; i < tokens.length; i++) {
      if (DB_CLIENTS.has(exeBasename(tokens[i]))) return true;
    }
  }
  return false;
}

function checkDropDatabase(allCmds, sqlBodies = []) {
  const reason = "检测到通过数据库客户端执行 DROP DATABASE 破坏性删库命令";
  if (sqlBodies.some((body) => DROP_DB_RE.test(body))) return reason;
  for (const cmd of allCmds) {
    for (const pipeline of splitShellSegments(cmd, { keepPipes: true })) {
      if (!DROP_DB_RE.test(pipeline)) continue;
      // DROP 文本须出现在数据库客户端自身或其上游阶段；下游的 grep 等只是读取客户端输出
      let dropUpstream = false;
      for (const stage of splitShellSegments(pipeline)) {
        if (DROP_DB_RE.test(stage)) dropUpstream = true;
        if (dropUpstream && segmentInvokesDbClient(stripLeadingEnvAssignments(tokenizeShell(stage)))) return reason;
      }
    }
  }
  return null;
}

export function evaluateDestructiveCommand(command, cwd) {
  const trimmed = String(command || "").trim();
  if (!trimmed) return null;
  const { commands: allCmds, sqlBodies } = collectExecutedCommands(trimmed, 5);
  const rootDel = checkRootDeletion(allCmds, cwd);
  if (rootDel) return { level: "destructive", reason: rootDel };
  const forcePush = checkTrunkForcePush(allCmds, cwd);
  if (forcePush) return { level: "destructive", reason: forcePush };
  const dropDb = checkDropDatabase(allCmds, sqlBodies);
  if (dropDb) return { level: "destructive", reason: dropDb };
  return null;
}

function getExecutableDenyCandidate(seg) {
  const tokens = stripLeadingEnvAssignments(tokenizeShell(seg));
  if (tokens.length === 0) return "";
  const verb = exeBasename(tokens[0]);
  if (READ_ONLY_INSPECT_PROGS.has(verb)) return "";
  if ((verb === "node" || verb === "bun") && path.basename(tokens[1] || "") === "zee-tool.mjs") return "";

  if (verb === "git") {
    let subIdx = 1;
    while (subIdx < tokens.length && tokens[subIdx].startsWith("-")) {
      const opt = tokens[subIdx];
      if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(opt) && subIdx + 1 < tokens.length) subIdx += 2;
      else subIdx += 1;
    }
    const sub = tokens[subIdx] || "";
    if (["log", "show", "diff", "grep", "status", "rev-parse", "merge-base"].includes(sub)) return "";
    if (sub === "commit") {
      const kept = [];
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if ((t === "-m" || t === "--message") && i + 1 < tokens.length) { i += 1; continue; }
        if (t.startsWith("--message=") || t.startsWith("-m")) continue;
        kept.push(t);
      }
      return kept.join(" ");
    }
  }
  return seg;
}

function matchesDenyEntry(segment, rawEntry) {
  const entry = String(rawEntry || "").trim();
  if (!entry) return false;
  const entryTokens = tokenizeShell(entry);
  const segTokens = stripLeadingEnvAssignments(tokenizeShell(segment));
  if (entryTokens.length === 0 || segTokens.length === 0) return false;

  const tokenMatches = (segTok, entryTok, isVerbPos = false) => {
    if (segTok === entryTok) return true;
    if (isVerbPos && !entryTok.includes("/") && !entryTok.includes("\\") && exeBasename(segTok) === exeBasename(entryTok)) {
      return true;
    }
    if (entryTok.startsWith("-") && segTok.startsWith(`${entryTok}=`)) return true;
    if ((entryTok === "/" || entryTok === "~") && segTok === `${entryTok}*`) return true;
    return entryTok === "~" && (segTok === "~/" || segTok === "~/*");
  };

  // 1. 精确连续 token 匹配（动词位兼容绝对路径如 /usr/bin/npm）
  for (let i = 0; i <= segTokens.length - entryTokens.length; i++) {
    let matched = true;
    for (let j = 0; j < entryTokens.length; j++) {
      if (!tokenMatches(segTokens[i + j], entryTokens[j], i + j === 0 && j === 0)) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }

  // 2. 多词命令防插旗绕过（如 npm --tag next publish 匹配 "npm publish"）
  if (entryTokens.length >= 2 && !entryTokens[0].startsWith("-") && tokenMatches(segTokens[0], entryTokens[0], true)) {
    let k = 1;
    let eIdx = 1;
    while (k < segTokens.length && eIdx < entryTokens.length) {
      if (tokenMatches(segTokens[k], entryTokens[eIdx], false)) {
        eIdx += 1;
        k += 1;
      } else if (segTokens[k].startsWith("-")) {
        const hasEq = segTokens[k].includes("=");
        k += 1;
        if (!hasEq && k < segTokens.length && !segTokens[k].startsWith("-") && !tokenMatches(segTokens[k], entryTokens[eIdx], false)) {
          k += 1;
        }
      } else {
        break;
      }
    }
    if (eIdx === entryTokens.length) return true;
  }

  if (entryTokens.length === 1 && !entry.endsWith("/") && !entry.endsWith("~")) {
    const escaped = entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?:^|[\\s"'=;|&])${escaped}(?:$|[\\s"'=;|&*])`);
    if (re.test(segment)) return true;
  }
  return false;
}

export function checkProjectDenyCommands(command, cwd) {
  if (!command || !cwd) return null;
  const repoRoot = resolveGitRoot(cwd) || path.resolve(cwd);
  const cwdProjFile = path.join(path.resolve(cwd), ".agents", "zee.project.json");
  const rootProjFile = path.join(repoRoot, ".agents", "zee.project.json");
  const cfg =
    readProjectConfigCached(cwdProjFile) ||
    (rootProjFile !== cwdProjFile ? readProjectConfigCached(rootProjFile) : null);
  if (!cfg) return null;
  const denies = Array.isArray(cfg.denyCommands) ? cfg.denyCommands : [];
  if (denies.length === 0) return null;

  const allCmds = getAllNestedCommands(String(command || ""), 5);
  const segments = [];
  for (const c of allCmds) {
    for (const seg of splitShellSegments(c)) {
      const cand = getExecutableDenyCandidate(seg);
      if (cand) segments.push(cand);
    }
  }
  for (const entry of denies) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    if (segments.some((s) => matchesDenyEntry(s, entry))) {
      return `命中项目安全红线（.agents/zee.project.json denyCommands: "${entry}"），已硬拦截该命令。`;
    }
  }
  return null;
}

const FAMILY_ALIASES = new Map([
  ["anthropic", "claude"],
  ["openai", "openai"],
  ["google", "gemini"],
  ["vertex", "gemini"],
  ["xai", "grok"],
  ["zhipu", "glm"],
  ["moonshot", "kimi"],
  ["alibaba", "qwen"],
  ["meta-llama", "meta"],
  ["mistralai", "mistral"],
]);

export function extractModelFamily(modelId) {
  if (!modelId || typeof modelId !== "string") return "";
  const trimmed = modelId.trim().toLowerCase();
  if (!trimmed || PARENT_MODEL_ALIASES.has(trimmed)) return "";
  if (FAMILY_ALIASES.has(trimmed)) return FAMILY_ALIASES.get(trimmed);

  const parts = trimmed.split("/").filter(Boolean);
  const tail = parts[parts.length - 1] || "";
  if (PARENT_MODEL_ALIASES.has(tail)) return "";
  if (FAMILY_ALIASES.has(tail)) return FAMILY_ALIASES.get(tail);
  if (/(claude|fable|sonnet|opus|haiku)/.test(tail)) return "claude";
  if (/(^|[-_])(gpt|o1|o3|o4|codex)/.test(tail)) return "openai";
  if (/(gemini|(^|[-_])(neon|hydrogen|carbon|argon)($|[-_0-9]))/.test(tail)) return "gemini";
  if (/swe-/.test(tail)) return "devin";
  if (/deepseek/.test(tail)) return "deepseek";
  if (/grok/.test(tail)) return "grok";
  if (/qwen/.test(tail)) return "qwen";
  if (/llama/.test(tail)) return "meta";
  if (/mistral|mixtral|codestral/.test(tail)) return "mistral";

  for (const seg of parts.slice(0, -1)) {
    if (FAMILY_ALIASES.has(seg)) return FAMILY_ALIASES.get(seg);
  }
  const prefix = tail.split(/[-_.]/)[0] || "";
  if (PARENT_MODEL_ALIASES.has(prefix)) return "";
  return FAMILY_ALIASES.get(prefix) || prefix;
}

export function enforcePiRoleTools(role, requestedTools) {
  const normalizedRole = String(role || "").trim().toLowerCase();
  const base = Array.isArray(requestedTools) && requestedTools.length > 0 ? [...requestedTools] : null;

  if (normalizedRole === "judge") {
    const fallback = ["read", "grep", "find", "ls"];
    const allowed = new Set(fallback);
    if (!base) return fallback;
    const filtered = base.filter((t) => allowed.has(t));
    return filtered.length > 0 ? filtered : fallback;
  }
  if (normalizedRole === "scout") {
    const fallback = ["read", "grep", "find", "ls", "bash"];
    const forbidden = new Set(["edit", "write"]);
    if (!base) return fallback;
    const filtered = base.filter((t) => !forbidden.has(t));
    return filtered.length > 0 ? filtered : fallback;
  }
  if (normalizedRole === "architect") {
    const fallback = ["read", "grep", "find", "ls"];
    const forbidden = new Set(["edit", "bash", "powershell"]);
    if (!base) return fallback;
    const filtered = base.filter((t) => !forbidden.has(t));
    return filtered.length > 0 ? filtered : fallback;
  }
  if (normalizedRole === "verifier" || normalizedRole === "reviewer") {
    const fallback = ["read", "grep", "find", "ls", "bash", "write"];
    const forbidden = new Set(["edit"]);
    if (!base) return fallback;
    const filtered = base.filter((t) => !forbidden.has(t));
    return filtered.length > 0 ? filtered : fallback;
  }
  return base;
}

export function checkBudgetGate(busDir, opts = {}) {
  const now = Number(opts?.now) || Date.now();
  let st = opts?.state && typeof opts.state === "object" ? opts.state : null;
  if (!st && busDir && typeof busDir === "string") {
    const statePath = path.join(path.resolve(busDir), "state.json");
    if (fs.existsSync(statePath)) {
      try {
        st = JSON.parse(fs.readFileSync(statePath, "utf8"));
      } catch {}
    }
  }

  const stBudget = st?.budget && typeof st.budget === "object" && !Array.isArray(st.budget) ? st.budget : {};
  const defaultMaxDelegates = resolveDefaultMaxDelegates(opts?.mode ?? st?.mode);
  const rawMaxDelegates = Number(opts?.maxDelegates ?? stBudget.maxDelegates ?? stBudget.maxSubagents);
  const maxDelegates = Math.max(
    1,
    Number.isFinite(rawMaxDelegates) && rawMaxDelegates > 0 ? rawMaxDelegates : defaultMaxDelegates,
  );
  const rawMaxCost = opts?.maxCostUsd ?? stBudget.maxCostUsd;
  const maxCostUsd = Number.isFinite(Number(rawMaxCost)) && Number(rawMaxCost) > 0 ? Number(rawMaxCost) : null;
  const rawMaxDur = opts?.maxDurationMinutes ?? stBudget.maxDurationMinutes;
  const maxDurationMinutes = Number.isFinite(Number(rawMaxDur)) && Number(rawMaxDur) > 0 ? Number(rawMaxDur) : null;
  const rawCutoff = Number(opts?.cutoffRatio ?? stBudget.cutoffRatio);
  const cutoffRatio = Number.isFinite(rawCutoff) && rawCutoff > 0 && rawCutoff <= 1 ? rawCutoff : 0.7;
  const cutoffAt = Math.max(1, Math.ceil(maxDelegates * cutoffRatio));

  const delegatesDispatched = Math.max(0, Number(st?.delegatesDispatched) || 0);
  const delegateId = typeof opts?.delegateId === "string" ? opts.delegateId.trim() : "";
  const alreadyCounted = Boolean(
    delegateId && Array.isArray(st?.countedDelegateIds) && st.countedDelegateIds.includes(delegateId),
  );
  const effectiveDispatched = alreadyCounted ? Math.max(0, delegatesDispatched - 1) : delegatesDispatched;

  const costUsd = Math.max(0, Number(st?.usage?.costUsd ?? st?.usage?.cost ?? 0) || 0);
  const createdMs = Date.parse(String(st?.createdAt || ""));
  const elapsedMinutes = Number.isFinite(createdMs) ? Math.max(0, (now - createdMs) / 60_000) : 0;

  const metrics = {
    delegatesDispatched,
    maxDelegates,
    cutoffAt,
    costUsd,
    maxCostUsd,
    elapsedMinutes: Number(elapsedMinutes.toFixed(2)),
    maxDurationMinutes,
    cutoffRatio,
  };

  if (!st) {
    return { allowed: true, warning: false, reason: "", metrics };
  }

  if (effectiveDispatched >= maxDelegates) {
    return {
      allowed: false,
      warning: true,
      reason: `[BUDGET_EXHAUSTED] 子代理派发次数已达 100% 硬上限 (${delegatesDispatched}/${maxDelegates})，禁止继续派发，请由主会话直接收口交付。`,
      metrics,
    };
  }
  if (maxCostUsd !== null && costUsd >= maxCostUsd) {
    return {
      allowed: false,
      warning: true,
      reason: `[BUDGET_EXHAUSTED] 运行累计成本已达 100% 硬上限 ($${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(4)})，禁止继续派发。`,
      metrics,
    };
  }
  if (maxDurationMinutes !== null && elapsedMinutes >= maxDurationMinutes) {
    return {
      allowed: false,
      warning: true,
      reason: `[BUDGET_EXHAUSTED] 运行时长已达 100% 硬上限 (${elapsedMinutes.toFixed(1)}m/${maxDurationMinutes}m)，禁止继续派发。`,
      metrics,
    };
  }

  const warnParts = [];
  if (effectiveDispatched >= cutoffAt || effectiveDispatched / maxDelegates >= cutoffRatio) {
    warnParts.push(`派发 ${delegatesDispatched}/${maxDelegates}`);
  }
  if (maxCostUsd !== null && costUsd / maxCostUsd >= cutoffRatio) {
    warnParts.push(`成本 $${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(4)}`);
  }
  if (maxDurationMinutes !== null && elapsedMinutes / maxDurationMinutes >= cutoffRatio) {
    warnParts.push(`时长 ${elapsedMinutes.toFixed(1)}m/${maxDurationMinutes}m`);
  }

  if (warnParts.length > 0) {
    return {
      allowed: true,
      warning: true,
      reason: `[BUDGET_WARNING] 已触及 ${Math.round(cutoffRatio * 100)}% 预算警戒线（${warnParts.join("，")}），请收敛新切片并准备合流。`,
      metrics,
    };
  }

  return { allowed: true, warning: false, reason: "", metrics };
}

const NIGHT_FINGERPRINT_MAX_FILES = 200;
const NIGHT_FINGERPRINT_MAX_FILE_BYTES = 2 * 1024 * 1024;

function computeNightSideEffectState(busDir, state, cwd) {
  const repoRoot = String(state?.repoRoot || "").trim() || resolveGitRoot(cwd) || cwd || "";
  let headSha = "";
  let dirtyDigest = "";
  if (repoRoot && fs.existsSync(repoRoot)) {
    try {
      headSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {}
    try {
      const porcelain = execFileSync(
        "git",
        ["-C", repoRoot, "-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=all"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 },
      );
      const digest = crypto.createHash("sha256").update(porcelain);
      // 反复修改同一文件时状态行不变，指纹还要包含脏文件内容；原样重写不算进展
      for (const line of porcelain.split(/\r?\n/).filter(Boolean).slice(0, NIGHT_FINGERPRINT_MAX_FILES)) {
        const rel = line.slice(3).split(" -> ").pop().replace(/^"|"$/g, "");
        try {
          const abs = path.join(repoRoot, rel);
          const st = fs.statSync(abs);
          if (!st.isFile()) continue;
          digest.update(`\0${rel}\0${st.size}\0`);
          digest.update(st.size <= NIGHT_FINGERPRINT_MAX_FILE_BYTES ? fs.readFileSync(abs) : String(st.mtimeMs));
        } catch {}
      }
      dirtyDigest = digest.digest("hex").slice(0, 12);
    } catch {}
  }

  let decisionsLines = 0;
  if (busDir) {
    try {
      const tsvPath = path.join(busDir, "decisions.tsv");
      if (fs.existsSync(tsvPath)) {
        decisionsLines = fs.readFileSync(tsvPath, "utf8").split(/\r?\n/).filter((l) => l.trim()).length;
      }
    } catch {}
  }

  const unitsSig = Array.isArray(state?.units)
    ? state.units
        .map((u) => `${u?.id || ""}:${u?.status || ""}:${Number(u?.failures) || 0}`)
        .sort()
        .join(",")
    : "";

  const sideEffectFingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify({ headSha, dirtyDigest, unitsSig }))
    .digest("hex")
    .slice(0, 16);

  return { sideEffectFingerprint, decisionsLines };
}

export function evaluateNightContinuation({
  busDir,
  state,
  cwd,
  executionNum = 0,
  maxContinuations,
  maxStagnant = 2,
} = {}) {
  let effectiveState = state;
  const statePath = busDir ? path.join(busDir, "state.json") : "";
  if (!effectiveState && statePath && fs.existsSync(statePath)) {
    try {
      effectiveState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {}
  }
  if (!effectiveState || effectiveState.mode !== "night" || String(effectiveState.status || "") !== "running") {
    return {
      shouldContinue: false,
      transitionedToHandoff: false,
      stopReason: null,
      reason: "",
      stagnantCount: 0,
    };
  }

  const envMax = Number(process.env.ZEE_MAX_NIGHT_CONTINUATIONS);
  const effectiveMaxContinuations =
    Number.isFinite(Number(maxContinuations)) && Number(maxContinuations) > 0
      ? Math.floor(Number(maxContinuations))
      : Number.isFinite(envMax) && envMax > 0
        ? Math.floor(envMax)
        : 8;
  const execCount = Math.max(0, Number(executionNum) || 0);
  const effectiveMaxStagnant = Math.max(1, Number(maxStagnant) || 2);

  if (execCount >= effectiveMaxContinuations || effectiveState.allRemainingBlocked === true) {
    const stopReason =
      effectiveState.allRemainingBlocked === true ? "all_remaining_units_blocked" : "max_continuations_reached";
    if (statePath && fs.existsSync(statePath)) {
      try {
        withFileLock(statePath, () => {
          const latest = JSON.parse(fs.readFileSync(statePath, "utf8"));
          latest.status = "handoff";
          latest.stopReason = stopReason;
          latest.updatedAt = new Date().toISOString();
          atomicWriteJson(statePath, latest);
        });
      } catch {}
    }
    if (busDir) {
      appendBusEvent(busDir, {
        type: "night_handoff",
        stopReason,
        executionNum: execCount,
        maxContinuations: effectiveMaxContinuations,
      });
    }
    return {
      shouldContinue: false,
      transitionedToHandoff: true,
      stopReason,
      reason: "",
      stagnantCount: 0,
    };
  }

  const { sideEffectFingerprint, decisionsLines } = computeNightSideEffectState(busDir, effectiveState, cwd);
  const stateUpdatedAt = String(effectiveState.updatedAt || "");
  let stagnantCount = 0;
  let pureLogExemptUsed = false;

  if (busDir) {
    const guardPath = path.join(busDir, ".stop-guard.json");
    try {
      if (fs.existsSync(guardPath)) {
        const prev = JSON.parse(fs.readFileSync(guardPath, "utf8"));
        if (prev && prev.sideEffectFingerprint) {
          if (prev.sideEffectFingerprint !== sideEffectFingerprint) {
            stagnantCount = 0;
            pureLogExemptUsed = false;
          } else {
            const prevLines = Number(prev.decisionsLines) || 0;
            const prevExempt = Boolean(prev.pureLogExemptUsed);
            if (decisionsLines > prevLines && !prevExempt) {
              stagnantCount = 0;
              pureLogExemptUsed = true;
            } else {
              stagnantCount = (Number(prev.stagnantCount) || 0) + 1;
              pureLogExemptUsed = prevExempt;
            }
          }
        } else if (prev && prev.lastStateUpdatedAt === stateUpdatedAt) {
          stagnantCount = (Number(prev.stagnantCount) || 0) + 1;
        }
      }
    } catch {}
    try {
      atomicWriteJson(guardPath, {
        lastStateUpdatedAt: stateUpdatedAt,
        sideEffectFingerprint,
        decisionsLines,
        pureLogExemptUsed,
        stagnantCount,
        updatedAt: new Date().toISOString(),
      });
    } catch {}
  }

  if (stagnantCount >= effectiveMaxStagnant) {
    if (busDir) {
      appendBusEvent(busDir, {
        type: "night_stagnant_pause",
        stopReason: "stagnant_side_effects",
        stagnantCount,
        executionNum: execCount,
      });
    }
    return {
      shouldContinue: false,
      transitionedToHandoff: false,
      stopReason: "stagnant_side_effects",
      reason: "",
      stagnantCount,
    };
  }

  const pendingUnits = Array.isArray(effectiveState.units)
    ? effectiveState.units.filter((u) => u && (u.status === "pending" || u.status === "in_progress")).map((u) => u.id)
    : [];
  const readyBatch =
    Array.isArray(effectiveState.readyParallelBatch) && effectiveState.readyParallelBatch.length > 0
      ? effectiveState.readyParallelBatch
      : null;
  const batchSuffix = readyBatch ? `（就绪并发批次: ${readyBatch.slice(0, 5).join(", ")}）` : "";
  const nextHint =
    pendingUnits.length > 0
      ? `尚有未完成单元 (${pendingUnits.slice(0, 5).join(", ")})${batchSuffix}，请继续自动推进并及时 update-state；`
      : "请完成终审并输出中文晨报 morning-report.md，";

  const reason = `[zee-night] 过夜任务 (${effectiveState.slug || "night"}) 仍处于 running，${nextHint}若全部完成或触发两败熔断，请将 state.json 更新为 completed 或 handoff 后再结束。`;
  return {
    shouldContinue: true,
    transitionedToHandoff: false,
    stopReason: null,
    reason,
    stagnantCount,
  };
}

const ROLE_ALIAS_TO_CARD = new Map([
  ["adversary", "reviewer"],
  ["fast", "scout"],
  ["workhorse", "coder"],
]);

const ROLE_EXPECTED_RETURN = {
  coder: "Return: STATUS: DONE | BLOCKED | NEEDS_DECISION | BRANCH: <branch> | HEAD_SHA: <sha> | UNCERTAINTIES: <none 或阻塞点>",
  ui: "Return: STATUS: DONE | BLOCKED | NEEDS_DECISION | BRANCH: <branch> | HEAD_SHA: <sha> | UNCERTAINTIES: <none 或阻塞点>",
  reviewer: "Return: VERDICT: APPROVE | CHANGES_REQUESTED | NEEDS_HUMAN_REVIEW",
  judge: "Return: VERDICT: APPROVE | CHANGES_REQUESTED",
  verifier: "Return: VERDICT: PASS | FAIL",
  scout: "Return: VERDICT: DONE",
  architect: "Return: VERDICT: DONE",
};

export function assembleRoleBrief({ role, repoRoot, busDir, unit, authorFamily, reviewerFamily, singleFamilyDegraded = false } = {}) {
  const rawRole = String(role || "coder").trim().toLowerCase();
  const baseRole = rawRole.split(".")[0] || "coder";
  const normalizedRole = ROLE_ALIAS_TO_CARD.get(baseRole) || baseRole;
  const expectedReturn = ROLE_EXPECTED_RETURN[normalizedRole] || ROLE_EXPECTED_RETURN.coder;

  const workerPath = path.join(ZEE_SKILL_ROOT, "worker.md");
  let workerText = "[zee-worker]";
  if (fs.existsSync(workerPath)) {
    try {
      workerText = fs.readFileSync(workerPath, "utf8").trim();
    } catch {}
  }

  const roleCardPath = path.join(ZEE_SKILL_ROOT, "roles", `${normalizedRole}.md`);
  let roleText = "";
  if (fs.existsSync(roleCardPath)) {
    try {
      roleText = fs.readFileSync(roleCardPath, "utf8").trim();
    } catch {}
  }

  const sections = [workerText];
  if (roleText) sections.push(roleText);

  if (repoRoot && typeof repoRoot === "string") {
    const resolvedRepo = resolveGitRoot(repoRoot) || path.resolve(repoRoot);
    const pcfg = readProjectConfigCached(path.join(resolvedRepo, ".agents", "zee.project.json"));
    if (pcfg) {
      const denies = Array.isArray(pcfg.denyCommands) ? pcfg.denyCommands.filter(Boolean) : [];
      const risks = Array.isArray(pcfg.riskPaths) ? pcfg.riskPaths.filter(Boolean) : [];
      if (denies.length > 0 || risks.length > 0) {
        const lines = ["## 项目安全与门禁红线 (.agents/zee.project.json)"];
        if (denies.length > 0) lines.push(`- 严禁执行命令 (denyCommands): ${denies.join(" | ")}`);
        if (risks.length > 0) lines.push(`- 受保护高敏路径 (riskPaths): ${risks.join(", ")}`);
        sections.push(lines.join("\n"));
      }
    }
  }

  if (unit && typeof unit === "object") {
    const unitLines = [`## 当前执行单元约束 (${unit.id || "unit"})`];
    if (unit.title) unitLines.push(`- 单元目标: ${stripAnsiAndControl(unit.title)}`);
    if (Array.isArray(unit.files) && unit.files.length > 0) {
      unitLines.push(`- 允许读写文件车道 (files lane): ${unit.files.join(", ")}`);
    }
    sections.push(unitLines.join("\n"));
  }

  if (normalizedRole === "reviewer" && busDir && typeof busDir === "string") {
    const planPath = path.join(path.resolve(busDir), "plan.md");
    if (fs.existsSync(planPath)) {
      try {
        const planRaw = redactSensitiveText(stripAnsiAndControl(fs.readFileSync(planPath, "utf8"))).trim();
        if (planRaw) {
          const excerpt = planRaw.length > 1500 ? `${planRaw.slice(0, 1500)}\n...(已截断，完整内容见 ${planPath})` : planRaw;
          sections.push(
            `## 原始计划与验收目标摘要 (${planPath})\n请先逐条核对以下原始需求与验收标准是否完整落地（漏做且未拆单必须判 CHANGES_REQUESTED）：\n\n${excerpt}`,
          );
        }
      } catch {}
    }
  }

  if ((normalizedRole === "reviewer" || normalizedRole === "judge") && authorFamily) {
    const authorFam = extractModelFamily(String(authorFamily)) || String(authorFamily);
    const reviewerFam = reviewerFamily ? extractModelFamily(String(reviewerFamily)) : "";
    const crossFamily = !singleFamilyDegraded && Boolean(reviewerFam) && reviewerFam !== authorFam;
    sections.push(
      [
        "## 跨家族审查上下文",
        `- 作者模型家族：${authorFam}`,
        `- 本次审查模型家族：${reviewerFam || "未知"}`,
        crossFamily
          ? "- 派发方已确认是跨家族独立审查，报告首行不要标 `[单家族降级]`。"
          : "- 未能确认是跨家族独立审查（同家族、单家族配置或审查模型未知），报告首行标 `[单家族降级]`。",
      ].join("\n"),
    );
  }

  sections.push(`## 结构化回执必填契约\n${expectedReturn}`);
  return {
    text: sections.filter(Boolean).join("\n\n"),
    expectedReturn,
  };
}

export function verifyWorkerReceipt({ role, outputText, worktreePath } = {}) {
  const rawRole = String(role || "").trim().toLowerCase();
  const baseRole = rawRole.split(".")[0] || "coder";
  const normalizedRole = ROLE_ALIAS_TO_CARD.get(baseRole) || baseRole;
  const text = stripAnsiAndControl(String(outputText || ""));

  const matchLast = (re) => {
    let last = null;
    const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(globalRe)) {
      if (m[1]) last = m[1].trim();
    }
    return last;
  };

  const rawStatus = matchLast(/\bSTATUS\s*:\s*(DONE|BLOCKED|NEEDS_DECISION)\b/i);
  const status = rawStatus ? rawStatus.toUpperCase() : null;
  const rawVerdict = matchLast(/\bVERDICT\s*:\s*(APPROVE|CHANGES_REQUESTED|NEEDS_HUMAN_REVIEW|PASS|FAIL|DONE)\b/i);
  const verdict = rawVerdict ? rawVerdict.toUpperCase() : null;
  const branch = matchLast(/\bBRANCH\s*:\s*([^\s|,\r\n]+)/i);
  const headSha = matchLast(/\bHEAD_SHA\s*:\s*([^\s|,\r\n]+)/i);
  const uncertainties = matchLast(/\bUNCERTAINTIES\s*:\s*([^\r\n|]+)/i);

  const warnings = [];
  let dirtyFiles = [];

  if (normalizedRole === "coder" || normalizedRole === "ui") {
    if (!status && !branch && !headSha) {
      warnings.push(
        `[MISSING_RECEIPT] 写码子代理 (${normalizedRole}) 输出末尾缺少 Return: STATUS / BRANCH / HEAD_SHA 结构化回执。`,
      );
    }
    if (
      worktreePath &&
      typeof worktreePath === "string" &&
      fs.existsSync(worktreePath) &&
      status !== "BLOCKED" &&
      status !== "NEEDS_DECISION"
    ) {
      try {
        const porcelain = execFileSync("git", ["-C", worktreePath, "status", "--porcelain"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (porcelain) {
          dirtyFiles = porcelain
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          warnings.push(
            `[DIRTY_WORKTREE] 子代理 (${normalizedRole}) 未标记 BLOCKED/NEEDS_DECISION，但工作树仍残留 ${dirtyFiles.length} 项未 git commit 的改动 (${dirtyFiles.slice(0, 4).join(", ")})。`,
          );
        }
      } catch {}
    }
  } else if (normalizedRole === "reviewer" || normalizedRole === "judge") {
    const validReviewVerdicts = new Set(["APPROVE", "CHANGES_REQUESTED", "NEEDS_HUMAN_REVIEW"]);
    if (!verdict || !validReviewVerdicts.has(verdict)) {
      warnings.push(
        `[MISSING_VERDICT] 审查/裁决子代理 (${normalizedRole}) 未输出合法的 VERDICT (APPROVE | CHANGES_REQUESTED | NEEDS_HUMAN_REVIEW)。`,
      );
    }
  } else if (normalizedRole === "verifier") {
    const validVerifyVerdicts = new Set(["PASS", "FAIL", "APPROVE", "CHANGES_REQUESTED"]);
    if (!verdict || !validVerifyVerdicts.has(verdict)) {
      warnings.push("[MISSING_VERDICT] 验收子代理 (verifier) 未输出合法的 VERDICT (PASS | FAIL)。");
    }
  }

  return {
    ok: warnings.length === 0,
    status,
    verdict,
    warnings,
    parsed: {
      status,
      verdict,
      branch,
      headSha,
      uncertainties,
      dirtyFiles,
    },
  };
}
