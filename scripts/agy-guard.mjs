#!/usr/bin/env node
/**
 * Google Antigravity Lifecycle Hook for zee v5.4.0 (Stop + standalone PreToolUse helper)
 *
 * 1. Antigravity PreToolUse 协议要求 decision ∈ {"allow","deny","ask","force_ask"}，无透传项；
 *    为避免空对象 {} 误拦普通 run_command（或 "allow" 越权绕过用户审批），hooks.json 在 AGY 下仅挂载 Stop。
 * 2. Stop 在存在活跃（24h 内）mode==="night" && status==="running" 且严格匹配当前 conversationId 的运行总线时，
 *    调用共享 evaluateNightContinuation 阻止静默断尾（达续命上限或全单元阻塞时原子转入 handoff）；
 *    在非续命回查（!continuationActive）下，对当前会话 planned 越权脏文件或未会签门禁/测试作弊做单次收口提醒。
 * 3. handlePreToolUse 仅当 hookEventName === "PreToolUse" 时执行，其余未知事件一律透传 {}。
 */

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  RUNS_ROOT,
  checkProjectDenyCommands,
  evaluateDestructiveCommand,
  evaluateNightContinuation,
  isProtectedGateOrRiskPath,
  isWriteAllowedUnderGate,
} from "../skills/zee/scripts/lib/guard-core.mjs";
import { atomicWriteJson } from "../skills/zee/scripts/lib/fs-atomic.mjs";
import {
  appendBusEvent,
  repoKeyCandidates,
  resolveGitRoot,
} from "../skills/zee/scripts/lib/repo-utils.mjs";

const DEFAULT_NIGHT_STALE_MS = 24 * 60 * 60 * 1000;
const MAX_STAGNANT_WAKEUPS = 2;

const STOP_GAMING_PATTERNS = [
  { ruleId: "test-gaming:test.only", re: /\b(?:describe|it|test)\.only\s*\(/ },
  { ruleId: "test-gaming:test.skip", re: /\b(?:describe|it|test)\.skip\s*\(/ },
  { ruleId: "test-gaming:xit", re: /\b(?:xit|xdescribe|xtest)\s*\(/ },
  { ruleId: "suppression:@ts-nocheck", re: /@ts-nocheck\b/ },
  { ruleId: "suppression:biome-ignore", re: /\bbiome-ignore\b/ },
  { ruleId: "secret:private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { ruleId: "secret:api_key", re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/ },
];

function getNightStaleMs() {
  const n = Number(process.env.ZEE_NIGHT_STALE_MS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_NIGHT_STALE_MS;
}

function respond(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function collectCandidateRepoKeys(cwd, workspacePaths = []) {
  const rawDirs = [];
  if (cwd) rawDirs.push(cwd);
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p === "string" && p.trim()) rawDirs.push(p.trim());
    }
  }
  const keySet = new Set();
  for (const dir of rawDirs) {
    repoKeyCandidates(dir).forEach((k) => keySet.add(k));
    const gitTop = resolveGitRoot(dir);
    if (gitTop) repoKeyCandidates(gitTop).forEach((k) => keySet.add(k));
  }
  return [...keySet];
}

function findActiveNightRun(cwd, workspacePaths = [], conversationId = "") {
  if (!fs.existsSync(RUNS_ROOT)) return null;
  const candidateKeys = collectCandidateRepoKeys(cwd, workspacePaths);
  if (candidateKeys.length === 0) return null;

  const maxAgeMs = getNightStaleMs();
  const now = Date.now();
  const cid = String(conversationId || "").trim();

  let latest = null;
  let latestTsMs = -1;

  for (const key of candidateKeys) {
    const repoRunDir = path.join(RUNS_ROOT, key);
    if (!fs.existsSync(repoRunDir)) continue;
    for (const slug of fs.readdirSync(repoRunDir)) {
      const runDir = path.join(repoRunDir, slug);
      const sp = path.join(runDir, "state.json");
      if (!fs.existsSync(sp)) continue;
      try {
        const st = JSON.parse(fs.readFileSync(sp, "utf8"));
        if (st.mode !== "night" || String(st.status || "") !== "running") continue;

        const stateCid = String(st.conversationId || "").trim();
        if (cid) {
          if (!stateCid || stateCid !== cid) continue;
        }

        const tsMs = Date.parse(st.updatedAt || st.createdAt || "") || fs.statSync(sp).mtimeMs;
        if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
        if (tsMs > latestTsMs) {
          latestTsMs = tsMs;
          latest = { state: st, busDir: runDir };
        }
      } catch {}
    }
  }
  return latest;
}

function findRecentSessionRun(cwd, workspacePaths = [], conversationId = "") {
  if (!fs.existsSync(RUNS_ROOT)) return null;
  const candidateKeys = collectCandidateRepoKeys(cwd, workspacePaths);
  if (candidateKeys.length === 0) return null;

  const cid = String(conversationId || "").trim();
  const maxAgeMs = getNightStaleMs();
  const now = Date.now();

  let latest = null;
  let latestTsMs = -1;

  for (const key of candidateKeys) {
    const repoRunDir = path.join(RUNS_ROOT, key);
    if (!fs.existsSync(repoRunDir)) continue;
    for (const slug of fs.readdirSync(repoRunDir)) {
      const runDir = path.join(repoRunDir, slug);
      const sp = path.join(runDir, "state.json");
      if (!fs.existsSync(sp)) continue;
      try {
        const st = JSON.parse(fs.readFileSync(sp, "utf8"));
        const stateCid = String(st.conversationId || "").trim();
        if (cid) {
          if (!stateCid || stateCid !== cid) continue;
        } else if (stateCid) {
          continue;
        }
        const statusLow = String(st.status || "").toLowerCase();
        if (!["planned", "running", "in_progress", "completed"].includes(statusLow)) continue;
        const tsMs = Date.parse(st.updatedAt || st.createdAt || "") || fs.statSync(sp).mtimeMs;
        if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
        if (tsMs > latestTsMs) {
          latestTsMs = tsMs;
          latest = { state: st, busDir: runDir };
        }
      } catch {}
    }
  }
  return latest;
}

function isHeadless(cwd, workspacePaths, cid) {
  if (process.env.CI === "true" || process.env.CI === "1" || process.env.NON_INTERACTIVE === "1" || process.env.HEADLESS === "1") {
    return true;
  }
  return Boolean(findActiveNightRun(cwd, workspacePaths, cid));
}

function readGitDirtyFiles(repoRoot) {
  if (!repoRoot || !fs.existsSync(repoRoot)) return null;
  try {
    execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-dir"], { stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
  try {
    const raw = execFileSync("git", ["-C", repoRoot, "-c", "core.quotepath=false", "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return raw
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        const statusCode = l.slice(0, 2);
        let rel = l.slice(3).trim();
        const arrowIdx = rel.indexOf(" -> ");
        if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4);
        return { statusCode, file: rel.replace(/^"|"$/g, "").replace(/\\/g, "/") };
      });
  } catch {
    return null;
  }
}

function hasGateCountersignRationale(busDir) {
  try {
    const tsvPath = path.join(busDir, "decisions.tsv");
    if (fs.existsSync(tsvPath) && /GATE_CHANGE_RATIONALE/i.test(fs.readFileSync(tsvPath, "utf8"))) {
      return true;
    }
  } catch {}
  return false;
}

function shouldSendOneShotGateReminder(busDir, kind, items) {
  const markerPath = path.join(busDir, ".stop-gate-reminded.json");
  const digest = crypto.createHash("sha256").update(JSON.stringify({ kind, items })).digest("hex").slice(0, 16);
  try {
    if (fs.existsSync(markerPath)) {
      const prev = JSON.parse(fs.readFileSync(markerPath, "utf8"));
      if (prev?.digest === digest) return false;
    }
  } catch {}
  try {
    atomicWriteJson(markerPath, { kind, digest, remindedAt: new Date().toISOString() });
  } catch {}
  return true;
}

function inspectStopGateViolations(sessionRun, cwd) {
  const { state, busDir } = sessionRun;
  const repoRoot = String(state?.repoRoot || "").trim() || resolveGitRoot(cwd) || cwd;
  const dirtyEntries = readGitDirtyFiles(repoRoot);
  if (!dirtyEntries || dirtyEntries.length === 0) return null;

  const baselineSet = new Set(Array.isArray(state?.baselineDirtyFiles) ? state.baselineDirtyFiles : []);
  const newDirty = dirtyEntries.filter((e) => e.file && !baselineSet.has(e.file));
  if (newDirty.length === 0) return null;

  const statusLow = String(state?.status || "").toLowerCase();
  if (statusLow === "planned") {
    const unauthorized = newDirty
      .map((e) => e.file)
      .filter((rel) => !isWriteAllowedUnderGate(rel, repoRoot, "plan", [busDir]));
    if (unauthorized.length > 0 && shouldSendOneShotGateReminder(busDir, "planned_dirty", unauthorized)) {
      appendBusEvent(busDir, { type: "stop_planned_dirty_warning", files: unauthorized });
      return `[zee 规划写锁回查] 当前任务 (${state.slug}) 仍处于 planned 只读规划态，检测到非规划白名单越权改动：${unauthorized.slice(0, 5).join(", ")}。请立即回滚越权改动，或在方案获批后先运行 update-state --status running 再修改业务代码。`;
    }
    return null;
  }

  const findings = [];
  const countersigned = hasGateCountersignRationale(busDir);
  if (!countersigned) {
    for (const entry of newDirty) {
      const prot = isProtectedGateOrRiskPath(entry.file, repoRoot);
      if (prot?.protected) {
        findings.push(`${prot.ruleId} @ ${prot.relPath}`);
      }
    }
  }

  // 扫描工作区新增行中的测试作弊与硬编码密钥
  try {
    let hasHead = false;
    try {
      execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] });
      hasHead = true;
    } catch {}
    if (hasHead) {
      const diffText = execFileSync("git", ["-C", repoRoot, "-c", "core.quotepath=false", "diff", "-U0", "HEAD"], {
        encoding: "utf8",
        maxBuffer: 5 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let curFile = "";
      let lineNum = 1;
      let inHunk = false;
      for (const line of diffText.split(/\r?\n/)) {
        if (line.startsWith("+++ ")) {
          inHunk = false;
          const raw = line.slice(4).trim().replace(/^"|"$/g, "");
          curFile = raw === "/dev/null" ? "" : raw.replace(/^b\//, "");
          continue;
        }
        if (line.startsWith("@@ ")) {
          inHunk = true;
          const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
          lineNum = m ? Number(m[1]) || 1 : 1;
          continue;
        }
        if (!inHunk || !curFile || /\.md$/i.test(curFile)) continue;
        if (line.startsWith("+") && !line.startsWith("+++")) {
          const added = line.slice(1);
          for (const pat of STOP_GAMING_PATTERNS) {
            if (pat.re.test(added) && !/\[REDACTED\]|<REDACTED>/.test(added)) {
              findings.push(`${pat.ruleId} @ ${curFile}:${lineNum}`);
            }
          }
          lineNum += 1;
        } else if (line.startsWith(" ")) {
          lineNum += 1;
        }
      }
    }
    for (const entry of newDirty) {
      if (entry.statusCode !== "??" || /\.md$/i.test(entry.file)) continue;
      const absFile = path.join(repoRoot, entry.file);
      const st = fs.statSync(absFile);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
      lines.forEach((l, idx) => {
        for (const pat of STOP_GAMING_PATTERNS) {
          if (pat.re.test(l) && !/\[REDACTED\]|<REDACTED>/.test(l)) {
            findings.push(`${pat.ruleId} @ ${entry.file}:${idx + 1}`);
          }
        }
      });
    }
  } catch {}

  if (findings.length > 0 && shouldSendOneShotGateReminder(busDir, "gate_tamper", findings)) {
    appendBusEvent(busDir, { type: "stop_gate_tamper_warning", findings: findings.slice(0, 10) });
    return `[zee 门禁防篡改回查] 检测到未会签门禁/高敏路径改动或测试作弊标记（${findings.slice(0, 5).join("; ")}）。请回滚违规修改，或若确属合法门禁演进请在 decisions.tsv 补记 GATE_CHANGE_RATIONALE 并完成跨家族会签。`;
  }
  return null;
}

function handlePreToolUse(payload, cwd) {
  if (String(payload?.toolCall?.name || "") !== "run_command") {
    respond({});
    return;
  }
  const args = payload?.toolCall?.args || {};
  const cmd = args.CommandLine || args.commandLine || args.command || args.Command || "";
  if (!cmd) {
    respond({});
    return;
  }
  const denyReason = checkProjectDenyCommands(cmd, cwd);
  if (denyReason) {
    respond({ decision: "deny", reason: denyReason });
    return;
  }
  const destructive = evaluateDestructiveCommand(cmd, cwd);
  if (destructive) {
    const decision = isHeadless(cwd, payload?.workspacePaths, payload?.conversationId || "") ? "deny" : "force_ask";
    respond({ decision, reason: `[zee 安全护栏] ${destructive.reason}。请人工确认后方可继续。` });
    return;
  }
  respond({});
}

function handleStop(payload, cwd) {
  if (
    payload?.fullyIdle !== true ||
    (payload?.terminationReason && payload.terminationReason !== "NO_TOOL_CALL")
  ) {
    respond({});
    return;
  }

  const executionNum = Number(payload?.executionNum) || 0;
  const activeNight = findActiveNightRun(cwd, payload?.workspacePaths, payload?.conversationId || "");
  if (activeNight) {
    const cont = evaluateNightContinuation({
      busDir: activeNight.busDir,
      state: activeNight.state,
      cwd,
      executionNum,
      maxStagnant: MAX_STAGNANT_WAKEUPS,
    });
    if (cont.shouldContinue) {
      respond({ decision: "continue", reason: cont.reason });
    } else {
      respond({});
    }
    return;
  }

  if (!payload?.continuationActive) {
    const sessionRun = findRecentSessionRun(cwd, payload?.workspacePaths, payload?.conversationId || "");
    if (sessionRun) {
      const violationReason = inspectStopGateViolations(sessionRun, cwd);
      if (violationReason) {
        respond({ decision: "continue", reason: violationReason });
        return;
      }
    }
  }

  respond({});
}

function main() {
  let raw = "";
  try { raw = fs.readFileSync(0, "utf8"); } catch { respond({}); return; }
  if (!raw.trim()) { respond({}); return; }
  let payload;
  try { payload = JSON.parse(raw); } catch { respond({}); return; }

  const cwd = payload?.cwd || (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : "") || process.cwd();
  const eventName = String(payload?.hookEventName || "");
  if (eventName === "Stop") handleStop(payload, cwd);
  else if (eventName === "PreToolUse") handlePreToolUse(payload, cwd);
  else respond({});
}

main();
