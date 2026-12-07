#!/usr/bin/env node
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkProjectDenyCommands, evaluateDestructiveCommand, evaluateNightContinuation, isProtectedGateOrRiskPath, isWriteAllowedUnderGate } from "../skills/zee/scripts/lib/guard-core.mjs";
import { appendBusEvent, detectHostConversationId, diffAddedLinesPure, fastGitStatus, fastReadLooseObject, parseUnifiedDiffHunks, readCachedText, readRepoGitSnapshot, resolveGitRoot } from "../skills/zee/scripts/lib/repo-utils.mjs";
import { getNightStaleMs, isRunningNightRun, isRunStale, listRunEntries, matchesRunConversation, pickLatestRun, runStatus } from "../skills/zee/scripts/lib/run-store.mjs";

const STOP_STATUSES = new Set(["planned", "running", "in_progress", "completed"]);
const GAMING_PATTERNS = [
  ["test-gaming:test.only", /\b(?:describe|it|test)\.only\s*\(/], ["test-gaming:test.skip", /\b(?:describe|it|test)\.skip\s*\(/], ["test-gaming:xit", /\b(?:xit|xdescribe|xtest)\s*\(/],
  ["suppression:@ts-nocheck", /@ts-nocheck\b/], ["suppression:biome-ignore", /\bbiome-ignore\b/], ["secret:private_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["secret:api_key", /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/],
];

function findStopRelevantRuns(cwd, workspacePaths = [], conversationId = "") {
  const [maxAgeMs, now] = [getNightStaleMs(), Date.now()];
  const fresh = listRunEntries({ repoPaths: [cwd, ...(Array.isArray(workspacePaths) ? workspacePaths : [])] }).filter((e) => !isRunStale(e, maxAgeMs, now) && matchesRunConversation(e.state, conversationId, "owner"));
  const [night, session] = [pickLatestRun(fresh, (e) => isRunningNightRun(e.state)), pickLatestRun(fresh, (e) => STOP_STATUSES.has(runStatus(e.state)))];
  return { activeNight: night ? { state: night.state, busDir: night.runDir } : null, recentSession: session ? { state: session.state, busDir: session.runDir } : null };
}

function oneShotReminder(busDir, kind, items) {
  const [markerPath, digest] = [path.join(busDir, ".stop-gate-reminded.json"), crypto.createHash("sha256").update(JSON.stringify({ kind, items })).digest("hex").slice(0, 16)];
  try { if (JSON.parse(fs.readFileSync(markerPath, "utf8"))?.digest === digest) return false; } catch {}
  try { fs.mkdirSync(busDir, { recursive: true }); fs.writeFileSync(markerPath, `${JSON.stringify({ kind, digest, remindedAt: new Date().toISOString() })}\n`, "utf8"); } catch {}
  return true;
}

const scanAddedLine = (file, line, lineNum, findings) => {
  if (!/\[REDACTED\]|<REDACTED>/.test(line)) for (const [ruleId, re] of GAMING_PATTERNS) if (re.test(line)) findings.push(`${ruleId} @ ${file}:${lineNum}`);
};

function inspectStopGateViolations({ state, busDir }, cwd) {
  const repoRoot = String(state?.repoRoot || "").trim() || resolveGitRoot(cwd) || cwd;
  if (!repoRoot || !fs.existsSync(repoRoot)) return null;
  const fast = fastGitStatus(repoRoot);
  const dirtyEntries = fast ? (fast.isGitRepo ? fast.entries : null) : (() => { const s = readRepoGitSnapshot(repoRoot); return s.isGit ? s.entries : null; })();
  if (!dirtyEntries?.length) return null;

  const baseSet = new Set(Array.isArray(state?.baselineDirtyFiles) ? state.baselineDirtyFiles : []);
  const newDirty = dirtyEntries.filter((e) => e.file && !baseSet.has(e.file));
  if (!newDirty.length) return null;

  if (String(state?.status || "").toLowerCase() === "planned") {
    const unauth = newDirty.map((e) => e.file).filter((rel) => !isWriteAllowedUnderGate(rel, repoRoot, "plan", [busDir]));
    if (unauth.length && oneShotReminder(busDir, "planned_dirty", unauth)) {
      appendBusEvent(busDir, { type: "stop_planned_dirty_warning", files: unauth });
      return `[zee 规划写锁回查] 当前任务 (${state.slug}) 仍处于 planned 只读规划态，检测到非规划白名单越权改动：${unauth.slice(0, 5).join(", ")}。请立即回滚越权改动，或在方案获批后先运行 update-state --status running 再修改业务代码。`;
    }
    return null;
  }

  const findings = [];
  if (!/GATE_CHANGE_RATIONALE/i.test((readCachedText(path.join(busDir, "decisions.tsv")) || "").slice(-8192))) {
    for (const e of newDirty) { const prot = isProtectedGateOrRiskPath(e.file, repoRoot); if (prot?.protected) findings.push(`${prot.ruleId} @ ${prot.relPath}`); }
  }
  const trackedPaths = [...new Set(newDirty.filter((e) => e.statusCode !== "??" && !/\.md$/i.test(e.file)).map((e) => e.file))];
  let needGitDiff = [];
  if (trackedPaths.length && fast?.hasHeadCommit && fast.headTree) {
    for (const rel of trackedPaths) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      try {
        const h = fast.headTree.get(rel);
        const oldObj = h ? fastReadLooseObject(fast.commonDir, h.sha) : null;
        const added = (!h || oldObj) ? diffAddedLinesPure(oldObj ? oldObj.body.toString("utf8") : "", fs.readFileSync(abs, "utf8")) : null;
        if (!added) needGitDiff.push(rel); else for (const a of added) scanAddedLine(rel, a.line, a.lineNumber, findings);
      } catch { needGitDiff.push(rel); }
    }
  } else needGitDiff = trackedPaths;

  if (needGitDiff.length) {
    try {
      execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: ["ignore", "pipe", "ignore"] });
      for (let off = 0; off < needGitDiff.length; off += 100) {
        const diffText = execFileSync("git", ["-C", repoRoot, "-c", "core.quotepath=false", "diff", "-U0", "HEAD", "--", ...needGitDiff.slice(off, off + 100)], { encoding: "utf8", maxBuffer: 5 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
        parseUnifiedDiffHunks(diffText, (f, line, ln) => { if (!/\.md$/i.test(f)) scanAddedLine(f, line, ln, findings); });
      }
    } catch {}
  }
  for (const e of newDirty) if (e.statusCode === "??" && !/\.md$/i.test(e.file)) {
    try { const abs = path.join(repoRoot, e.file); const st = fs.statSync(abs); if (st.isFile() && st.size <= 256 * 1024) fs.readFileSync(abs, "utf8").split(/\r?\n/).forEach((l, i) => scanAddedLine(e.file, l, i + 1, findings)); } catch {}
  }
  if (findings.length && oneShotReminder(busDir, "gate_tamper", findings)) {
    appendBusEvent(busDir, { type: "stop_gate_tamper_warning", findings: findings.slice(0, 10) });
    return `[zee 门禁防篡改回查] 检测到未会签门禁/高敏路径改动或测试作弊标记（${findings.slice(0, 5).join("; ")}）。请回滚违规修改，或若确属合法门禁演进请在 decisions.tsv 补记 GATE_CHANGE_RATIONALE 并完成跨家族会签。`;
  }
  return null;
}

export function evaluateAgyHook(payload) {
  if (!payload || typeof payload !== "object") return {};
  const eventName = String(payload.hookEventName || "");
  const cwd = payload.cwd || (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") || process.cwd();
  const cid = String(payload.conversationId || "").trim() || detectHostConversationId() || "";

  if (eventName === "PreToolUse") {
    if (String(payload.toolCall?.name || "") !== "run_command") return {};
    const a = payload.toolCall?.args || {};
    const cmd = a.CommandLine || a.commandLine || a.command || a.Command || "";
    if (!cmd) return {};
    const deny = checkProjectDenyCommands(cmd, cwd);
    if (deny) return { decision: "deny", reason: deny };
    const dest = evaluateDestructiveCommand(cmd, cwd);
    if (!dest) return {};
    const headless = process.env.CI === "true" || process.env.CI === "1" || process.env.NON_INTERACTIVE === "1" || process.env.HEADLESS === "1" || Boolean(findStopRelevantRuns(cwd, payload.workspacePaths, cid).activeNight);
    return { decision: headless ? "deny" : "force_ask", reason: `[zee 安全护栏] ${dest.reason}。请人工确认后方可继续。` };
  }
  if (eventName === "Stop") {
    if (payload.fullyIdle !== true || (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL")) return {};
    const { activeNight, recentSession } = findStopRelevantRuns(cwd, payload.workspacePaths, cid);
    if (activeNight) {
      const cont = evaluateNightContinuation({ busDir: activeNight.busDir, state: activeNight.state, cwd, executionNum: Number(payload.executionNum) || 0, maxStagnant: 2 });
      return cont.shouldContinue ? { decision: "continue", reason: cont.reason } : {};
    }
    if (!payload.continuationActive && recentSession) {
      const reason = inspectStopGateViolations(recentSession, cwd);
      if (reason) return { decision: "continue", reason };
    }
  }
  return {};
}

const isEntry = process.argv[1] && (() => { try { return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1])); } catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } })();
if (isEntry) {
  let out = {};
  try { const raw = fs.readFileSync(0, "utf8").trim(); if (raw) out = evaluateAgyHook(JSON.parse(raw)); } catch {}
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
