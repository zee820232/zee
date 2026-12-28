#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { atomicWriteText, cleanStaleTempFiles, fastAppendFile, flushAppendPool, withFileLock } from "./lib/fs-atomic.mjs";
import { captureSkillBundle } from "./lib/skill-bundle.mjs";
import { probeExecution, summarizeExecution, unitDispatchBlock } from "./lib/execution.mjs";
import { checkStaged, quickCheck, MAX_FILES } from "./lib/quick-check.mjs";
import { projectChanges } from "./lib/project-changes.mjs";
import { localCheck } from "./lib/local-check.mjs";
import { applyQuickCheck, currentRepair, deliveryRoot, makeRepair, planDelivery, rememberSources, scopeError } from "./lib/delivery.mjs";
import { countDelegateDispatch, createRunStateIfAbsent, getRunsRoot, hasRunState, isRunStale, listRunEntries, readRunState, releaseDelegateDispatch, runStatus, TERMINAL_RUN_STATUSES, unitDone, unitStatus, withRunStateLock } from "./lib/run-store.mjs";
import { appendBusEvent, clearRepoCaches, createOrReuseWorktree, detectHostConversationId, diffAddedLinesPure, fastCheckSquashTreeMatch, fastDiffCommitFiles, fastExportCommitTree, fastGitStatus, fastInitGitBaseline, fastIsAncestor, fastMergeBase, fastReadHeadTree, fastReadLooseObject, fastResolveRef, isWorktreeActiveLocked, listUnsavedWorktreeEntries, listWorktreesFast, locateGitDirs, parseUnifiedDiffHunks, pruneWorktreesFast, readCachedText, readRepoGitSnapshot, redactSensitiveText, redactSensitiveValue, removeWorktreeFast, resolveRepoRunDir, sanitizeSlug, stripAnsiAndControl, unmountNodeModulesLink } from "./lib/repo-utils.mjs";

let [guardMod, hudMod, healthMod, cfgMod] = [null, null, null, null];
const getGuard = async () => (guardMod ??= await import("./lib/guard-core.mjs"));
const getHud = async () => (hudMod ??= await import("./lib/hud-render.mjs"));
const getHealth = async () => (healthMod ??= await import("./lib/provider-health.mjs"));
const getCfg = async () => (cfgMod ??= await import("./lib/zee-config.mjs"));
const resolveDefaultMaxDelegates = (m) => (String(m || "").toLowerCase() === "night" ? 12 : 40);

const ZEE_VERSION = "5.5.0";
class CliExit extends Error { constructor(code) { super(`zee-tool exit ${code}`); this.exitCode = code; } }

const PROCESS_IO = Object.freeze({
  writeOut: (t) => process.stdout.write(t), writeErr: (t) => process.stderr.write(t),
  readStdin: async () => { const c = []; for await (const x of process.stdin) c.push(x); return Buffer.concat(c).toString("utf8"); },
  stdinIsTTY: () => Boolean(process.stdin.isTTY),
});
const [ioStore, curIo] = [new AsyncLocalStorage(), () => ioStore.getStore() || PROCESS_IO];
let [runQueue, exclusiveDepth] = [Promise.resolve(), 0];
const printOut = (t) => curIo().writeOut(`${t}\n`);
const printErr = (t) => curIo().writeErr(`${t}\n`);
const writeErrRaw = (t) => curIo().writeErr(String(t));
const exitCli = (code) => { throw new CliExit(code); };
const outJson = (obj) => printOut(JSON.stringify(obj, null, 2));
const failErr = (payload, code = 1) => { printErr(typeof payload === "string" ? payload : JSON.stringify(payload)); exitCli(code); };
const failInvalidArgs = (error, hint = "", extra = {}) => failErr(JSON.stringify({ ok: false, code: "INVALID_ARGS", error, hint: hint || "请运行 node zee-tool.mjs --help 查看子命令参数说明", ...extra }, null, 2));

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_SKILLS_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const SANDBOX_MARKER_FILE = ".zee-sandbox-marker";
const PROJECT_SKILLS_SUBDIRS = [".agents/skills", ".pi/skills", ".claude/skills", ".cursor/skills"].map((s) => path.normalize(s));
const VALID_RUN_MODES = new Set(["standard", "night"]);
const VALID_RUN_STATUSES = new Set(["initialized", "planned", "running", "in_progress", "completed", "handoff", "blocked", "failed"]);
const MULTI_VALUE_FLAGS = new Set(["unit-upsert", "fallback"]);
const UNIT_ACTIVE_SET = new Set(["in_progress", "running", "active"]);

const RECALL_VALUES = ["topic", "days", "limit"];
const RECALL_SWITCHES = ["include-superseded", "related"];
export const SUBCOMMAND_SCHEMAS = {
  "init-run": { valueFlags: ["mode", "conversation-id", "level", "predicate"], booleanFlags: ["ensure-git", "help"], maxPositional: 2 },
  "quick-check": { valueFlags: ["repo", "files"], booleanFlags: ["staged", "help"], maxPositional: 0 },
  "local-check": { valueFlags: ["repo", "case"], booleanFlags: ["help"], maxPositional: 0 },
  "read-changes": { valueFlags: ["repo", "file", "context", "from", "digest", "limit"], booleanFlags: ["help"], maxPositional: 0 },
  "update-state": { valueFlags: ["bus", "status", "mode", "level", "predicate", "resume-next", "conversation-id", "budget", "unit-upsert", "units", "units-file", "decision", "fallback", "delegate-id", "worktree", "receipt", "execution-log", "verification", "stop-reason"], optionalNumericFlags: ["inc-delegates", "inc-aborted"], booleanFlags: ["allow-incomplete", "require-report", "help"], maxPositional: 1 },
  "log-decision": { valueFlags: ["bus", "unit", "phase", "decision", "why", "evidence", "result"], booleanFlags: ["help"], maxPositional: 2 },
  "list-runs": { valueFlags: ["repo", "limit", "max-width"], booleanFlags: ["all", "decisions", "hud", "help"], maxPositional: 1 },
  recall: { valueFlags: ["repo", ...RECALL_VALUES, "transcripts-dir"], booleanFlags: [...RECALL_SWITCHES, "help"], maxPositional: 1 },
  finding: { valueFlags: ["repo", "pattern", "summary", "file", "severity", "note"], booleanFlags: ["include-resolved", "help"], maxPositional: 1 },
  "worktree-create": { valueFlags: ["branch", "bus", "delegate-id", "role"], booleanFlags: ["ignore-budget", "help"], maxPositional: 4 },
  "cleanup-worktrees": { valueFlags: ["base", "repo"], booleanFlags: ["prune-safe", "help"], maxPositional: 1 },
  "sandbox-export": { valueFlags: ["repo", "sha", "prefix"], booleanFlags: ["working-tree", "mount-node-modules", "help"], maxPositional: 1 },
  "sandbox-clean": { valueFlags: ["dir"], booleanFlags: ["help"], maxPositional: 1 },
  "gate-tamper-diff": { valueFlags: ["repo", "base", "head", "bus"], booleanFlags: ["working-tree", "help"], maxPositional: 1 },
  "recommend-models": { valueFlags: ["harness", "budget", "prefer-provider", "models", "models-file"], booleanFlags: ["help"], maxPositional: 0 },
  "resolve-model": { valueFlags: ["harness", "surface", "role", "author-family", "config", "repo", "bus", "unit", "delegate-id"], booleanFlags: ["allow-standalone", "ignore-cooldown", "dry", "ignore-budget", "help"], maxPositional: 0 },
  "provider-health": { valueFlags: ["record", "provider", "kind", "reason", "ttl-ms", "error-snippet"], optionalValueFlags: ["clear"], booleanFlags: ["help"], maxPositional: 1 },
  doctor: { valueFlags: ["repo", "harness", "config", "max-width", "probe-execution", ...RECALL_VALUES], booleanFlags: ["hud", "with-recall", ...RECALL_SWITCHES, "help"], maxPositional: 1 },
};

function parseCommandFlags(subcmd, args) {
  const schema = SUBCOMMAND_SCHEMAS[subcmd];
  if (!schema) failInvalidArgs(`未知子命令 "${subcmd}"`, `支持的子命令：${Object.keys(SUBCOMMAND_SCHEMAS).join(", ")}`);
  const [valSet, boolSet, numSet, optSet] = [new Set(schema.valueFlags || []), new Set(schema.booleanFlags || []), new Set(schema.optionalNumericFlags || []), new Set(schema.optionalValueFlags || [])];
  const allAllowed = [...valSet, ...boolSet, ...numSet, ...optSet].filter((k) => k !== "help");
  const [flags, positional] = [{}, []];
  let end = false;

  const setVal = (k, v) => {
    if (k === "verification" && flags[k] !== undefined) failInvalidArgs("同一回报只能绑定一次 --verification");
    if (!MULTI_VALUE_FLAGS.has(k)) flags[k] = v;
    else { if (!Array.isArray(flags[k])) flags[k] = flags[k] !== undefined ? [flags[k]] : []; flags[k].push(v); }
  };
  const reject = (k) => {
    const [c, n] = [String(k || "").toLowerCase(), String(k || "").toLowerCase().replace(/[-_]/g, "")];
    const hit = allAllowed.find((a) => a.startsWith(c) || c.startsWith(a)) || allAllowed.find((a) => { const an = a.replace(/[-_]/g, ""); return an === n || an.includes(n) || n.includes(an); });
    const h = [hit ? `你是否想输入 --${hit}？` : "", allAllowed.length ? `${subcmd} 允许的参数：${allAllowed.map((f) => `--${f}`).join(", ")}` : ""].filter(Boolean).join(" ");
    failInvalidArgs(`子命令 "${subcmd}" 不支持未知参数 "--${k}"`, h, { subcommand: subcmd, flag: `--${k}` });
  };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (end) { positional.push(tok); continue; }
    if (tok === "--") { end = true; continue; }
    if (tok === "-h") { flags.help = true; continue; }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const [k, eqVal] = eq > 2 ? [tok.slice(2, eq), tok.slice(eq + 1)] : [tok.slice(2), undefined];
      if (!valSet.has(k) && !boolSet.has(k) && !numSet.has(k) && !optSet.has(k)) reject(k);
      const nx = args[i + 1];
      const nxFlag = typeof nx === "string" && (nx === "-h" || (nx.startsWith("--") && nx.length > 2));
      if (boolSet.has(k)) {
        if (eqVal === undefined || eqVal === "true" || eqVal === "1") flags[k] = true;
        else if (eqVal === "false" || eqVal === "0") flags[k] = false;
        else failInvalidArgs(`布尔参数 "--${k}" 不接受值 "${eqVal}"`, `请直接传入 --${k}`);
      } else if (numSet.has(k)) {
        if (eqVal !== undefined && (!Number.isFinite(Number(eqVal)) || Number(eqVal) < 0)) failInvalidArgs(`参数 "--${k}" 需要非负整数，实际为 "${eqVal}"`);
        const add = eqVal !== undefined ? Number(eqVal) || 1 : nx !== undefined && /^\d+$/.test(nx) ? Number(args[++i]) : 1;
        flags[k] = (Number(flags[k]) || 0) + add;
      } else if (eqVal !== undefined) setVal(k, eqVal);
      else if (optSet.has(k)) { if (nx !== undefined && !nxFlag) setVal(k, args[++i]); else flags[k] = true; }
      else if (nx === undefined || nxFlag) failInvalidArgs(`参数 "--${k}" 缺少必填参数值`, `用法示例：--${k} <value>`, { subcommand: subcmd, flag: `--${k}` });
      else setVal(k, args[++i]);
    } else if (tok.startsWith("-") && tok !== "-") failInvalidArgs(`子命令 "${subcmd}" 不支持短参数 "${tok}"`, "请使用完整双横线参数（如 --help）", { subcommand: subcmd, flag: tok });
    else positional.push(tok);
  }
  if (!flags.help && typeof schema.maxPositional === "number" && positional.length > schema.maxPositional) {
    failInvalidArgs(`子命令 "${subcmd}" 位置参数过多（最多 ${schema.maxPositional} 个，实际收到 ${positional.length} 个: ${positional.join(", ")}）`, '请检查是否漏写了参数名前缀 "--"', { subcommand: subcmd });
  }
  return { flags, positional };
}

const HARNESS_ALIAS = { agy: "antigravity", antigravity: "antigravity", t3: "t3", t3code: "t3", "t3-code": "t3", pi: "pi", codex: "codex", claude: "claude", claudecode: "claude", "claude-code": "claude", cursor: "cursor" };
const normalizeHarnessName = (raw) => { const l = String(raw || "").trim().toLowerCase(); return !l ? "local" : HARNESS_ALIAS[l] || l; };
const getHarnessKeys = (h) => (normalizeHarnessName(h) === "antigravity" ? ["agy", "antigravity"] : [normalizeHarnessName(h)]);

function detectActiveHarness() {
  const e = process.env;
  if (e.PI_CODING_AGENT === "true" || e.AI_AGENT === "pi") return "pi";
  if (e.T3CODE_THREAD_ID || e.T3_ACP_MCP_ENDPOINT || e.T3_ACP_MCP_NODE) return "t3";
  if (e.ANTIGRAVITY_CLI || e.ANTIGRAVITY_AGENT || e.PLUGIN_ROOT?.includes(`${path.sep}.gemini${path.sep}`)) return "antigravity";
  if (e.CLAUDECODE || e.CLAUDE_CODE) return "claude";
  if (e.CODEX_THREAD_ID || e.CODEX_SANDBOX) return "codex";
  const norm = path.resolve(SOURCE_SKILLS_DIR);
  for (const [dir, name] of [[".pi", "pi"], [".claude", "claude"], [".gemini", "antigravity"], [".codex", "codex"], [".cursor", "cursor"]]) if (norm.includes(`${path.sep}${dir}${path.sep}`)) return name;
  return "local";
}

const detectRuntimeProvider = () => {
  const e = process.env;
  return e.ANTIGRAVITY_AGENT || e.ANTIGRAVITY_CLI ? "antigravity" : e.CLAUDECODE || e.CLAUDE_CODE ? "claude" : e.CODEX_THREAD_ID || e.CODEX_SANDBOX ? "codex" : null;
};

const usage = () => printOut(`zee-tool.mjs v${ZEE_VERSION} — zee 核心确定性原语（宿主: ${detectActiveHarness()}）\n\n可用命令：${Object.keys(SUBCOMMAND_SCHEMAS).join(", ")}
  recall --repo <path> --topic <text> [--related] [--days <n>] [--limit <n>]
  doctor --repo <path> [--with-recall [--topic <text>] [--related] [--days <n>] [--limit <n>]]
  doctor --repo <path> --probe-execution read|write   在目标执行器内单独探测
  quick-check --repo <path> (--files <JSON数组> | --staged)   只解析，不执行
  local-check --repo <path> --case <id>   仅运行已批准的公开样例，不能替代独立验收
  read-changes --repo <path> --file <path> [--context <0..12>] [--limit <1..120>] [--from <行> --digest <摘要>]
  update-state <busDir> --unit-upsert <json> [--execution-log <单次会话.jsonl>] [--verification <json>]
  --related 仅在直接决策无命中时列出至多三条待核实线索。合并入口不查聊天记录。`);

const TSV_HEADER = "ts\tunit\tphase\tdecision\twhy\tevidence\tresult\n";
const [freshBusDirs, decisionsCache, findingClustersCache, verifiedWritableRoots] = [new Set(), new Map(), new Map(), new Set()];
const isDirFast = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isFileFast = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

function cleanTsvField(val) {
  const c = redactSensitiveText(stripAnsiAndControl(val ?? "")).replace(/[\t\r\n]+/g, " ").trim();
  return c && c !== "-" && /^[=+\-@]/.test(c) ? `'${c}` : c;
}
function applyDecisionSupersede(rows) {
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const comb = `${r.decision} ${r.why} ${r.evidence} ${r.result}`;
    if (String(r.phase || "").toLowerCase() !== "audit" || !/\bsupersede/i.test(comb)) continue;
    for (let j = 0; j < i; j++) {
      const p = rows[j];
      if (String(p.phase || "").toLowerCase() !== "audit" && ((r.unit && r.unit !== "-" && p.unit === r.unit) || (p.decision && comb.toLowerCase().includes(String(p.decision).toLowerCase())))) p.superseded = true;
    }
  }
  return rows;
}
function ensureTsvHeader(busDir, tsvPath, justCreated = false) {
  const abs = path.resolve(tsvPath);
  if (justCreated) { fastAppendFile(abs, TSV_HEADER); return; }
  if (isFileFast(abs)) return;
  try { fs.mkdirSync(busDir, { recursive: true }); fs.writeFileSync(abs, TSV_HEADER, { encoding: "utf8", flag: "wx" }); } catch {}
}

function appendDecisionRow(busDir, entry) {
  const tsvPath = path.resolve(busDir, "decisions.tsv");
  ensureTsvHeader(busDir, tsvPath);
  const row = { ts: new Date().toISOString(), unit: cleanTsvField(entry.unit || "-"), phase: cleanTsvField(entry.phase || "-"), decision: cleanTsvField(entry.decision || ""), why: cleanTsvField(entry.why || "-"), evidence: cleanTsvField(entry.evidence || "-"), result: cleanTsvField(entry.result || "-") };
  fastAppendFile(tsvPath, `${row.ts}\t${row.unit}\t${row.phase}\t${row.decision}\t${row.why}\t${row.evidence}\t${row.result}\n`);
  const hit = decisionsCache.get(tsvPath);
  if (hit) {
    try {
      const st = fs.statSync(tsvPath, { bigint: true });
      hit.rows.push({ slug: hit.slug, ...row });
      if (row.phase.toLowerCase() === "audit") applyDecisionSupersede(hit.rows);
      hit.mtimeNs = st.mtimeNs; hit.size = st.size;
    } catch { decisionsCache.delete(tsvPath); }
  }
  appendBusEvent(busDir, { type: "decision_logged", unit: row.unit, phase: row.phase, decision: row.decision, result: row.result });
  return { tsvPath, row };
}

function ensureGitBaseline(absRepo) {
  const fast = fastInitGitBaseline(absRepo);
  if (fast) return fast;
  fs.mkdirSync(absRepo, { recursive: true });
  execFileSync("git", ["-C", absRepo, "init", "-q"], { stdio: "ignore" });
  return { initializedGit: true, createdBaselineCommit: false };
}

const normLane = (p) => String(p || "").trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+\*\*?$/, "").replace(/\/+$/, "");
function lanesOverlap(fileA, fileB) {
  const [a, b] = [normLane(fileA), normLane(fileB)];
  if (!a || !b) return false;
  const [ca, cb] = process.platform === "win32" ? [a.toLowerCase(), b.toLowerCase()] : [a, b];
  return ca === cb || ca.startsWith(`${cb}/`) || cb.startsWith(`${ca}/`);
}

function analyzeUnitGraph(rawUnits, maxFailures) {
  const units = Array.isArray(rawUnits) ? rawUnits.filter((u) => u && typeof u === "object" && u.id) : [];
  if (!units.length) return { ok: true, laneCollisions: [], readyParallelBatch: [], allRemainingBlocked: false };
  const unitMap = new Map(units.map((u) => [String(u.id), u]));
  const getDeps = (u) => (!u?.dependsOn ? [] : (Array.isArray(u.dependsOn) ? u.dependsOn : [u.dependsOn]).map((d) => String(d || "").trim()).filter(Boolean));
  const getFiles = (u) => (Array.isArray(u?.files) ? u.files : Array.isArray(u?.fileLane) ? u.fileLane : []).map((f) => String(f || "").trim()).filter(Boolean);

  for (const u of units) {
    const uid = String(u.id);
    for (const dep of getDeps(u)) {
      if (!unitMap.has(dep)) return { ok: false, code: "DANGLING_DEPENDENCY", error: `单元 "${uid}" 的 dependsOn 引用了不存在的单元 "${dep}"` };
      if (dep === uid) return { ok: false, code: "DEPENDENCY_CYCLE", error: `检测到单元自依赖环：${uid} -> ${uid}` };
    }
  }
  const [color, stack, reach] = [new Map(), [], new Map()];
  const dfs = (uid) => {
    color.set(uid, 1); stack.push(uid);
    for (const dep of getDeps(unitMap.get(uid))) {
      const c = color.get(dep) || 0;
      if (c === 1) return [...stack.slice(Math.max(0, stack.indexOf(dep))), dep];
      if (c === 0) { const hit = dfs(dep); if (hit) return hit; }
    }
    stack.pop(); color.set(uid, 2); return null;
  };
  for (const u of units) if (!color.has(String(u.id))) { const cyc = dfs(String(u.id)); if (cyc) return { ok: false, code: "DEPENDENCY_CYCLE", error: `检测到单元依赖环：${cyc.join(" -> ")}` }; }

  const ancestors = (uid) => {
    if (!reach.has(uid)) {
      const anc = new Set();
      for (const d of getDeps(unitMap.get(uid))) { anc.add(d); for (const x of ancestors(d)) anc.add(x); }
      reach.set(uid, anc);
    }
    return reach.get(uid);
  };
  const laneCollisions = [];
  const unfinished = units.filter((u) => !unitDone(u));
  for (let i = 0; i < unfinished.length; i++) for (let j = i + 1; j < unfinished.length; j++) {
    const [uA, uB] = [unfinished[i], unfinished[j]];
    const [idA, idB] = [String(uA.id), String(uB.id)];
    if (ancestors(idA).has(idB) || ancestors(idB).has(idA) || (uA.wave !== undefined && uB.wave !== undefined && String(uA.wave) !== String(uB.wave))) continue;
    const overlaps = [];
    for (const fa of getFiles(uA)) for (const fb of getFiles(uB)) if (lanesOverlap(fa, fb)) {
      const lb = normLane(fa).length >= normLane(fb).length ? normLane(fa) : normLane(fb);
      if (!overlaps.includes(lb)) overlaps.push(lb);
    }
    if (overlaps.length) laneCollisions.push({ units: [idA, idB], files: overlaps });
  }

  const [readyCands, active] = [[], []];
  for (const u of units) {
    const st = unitStatus(u);
    const retry = st === "failed" && u.retryable !== false && (Number(u.failures) || 0) < maxFailures;
    if (UNIT_ACTIVE_SET.has(st)) active.push(u);
    else if ((st === "pending" || retry) && getDeps(u).every((d) => unitDone(unitMap.get(d)))) readyCands.push(u);
  }
  const [occupied, readyParallelBatch] = [active.flatMap(getFiles), []];
  for (const c of readyCands) {
    const cf = getFiles(c);
    if (!cf.some((x) => occupied.some((y) => lanesOverlap(x, y)))) { readyParallelBatch.push(String(c.id)); occupied.push(...cf); }
  }
  return { ok: true, laneCollisions, readyParallelBatch, allRemainingBlocked: unfinished.length > 0 && !active.length && !readyCands.length };
}

function cmdInitRun(args) {
  const { flags, positional } = parseCommandFlags("init-run", args);
  if (flags.help) return usage();
  const [repoPath, slug] = positional;
  if (!repoPath || !slug) failInvalidArgs("init-run 缺少必填参数 <repoRoot> 或 <slug>", "用法：init-run <仓库路径> <任务名> [--mode night|standard] [--conversation-id <cid>] [--ensure-git]");
  const mode = typeof flags.mode === "string" && flags.mode.trim() ? flags.mode.trim().toLowerCase() : "standard";
  if (!VALID_RUN_MODES.has(mode)) failInvalidArgs(`非法 --mode "${flags.mode}"`, "可选值：standard | night");

  const absRepo = path.resolve(repoPath);
  const gitBootstrap = flags["ensure-git"] ? ensureGitBaseline(absRepo) : null;
  const cleanSlug = sanitizeSlug(slug);
  const busDir = path.join(resolveRepoRunDir(getRunsRoot(), absRepo), cleanSlug);
  const dirJustCreated = Boolean(fs.mkdirSync(path.join(busDir, "artifacts"), { recursive: true }));
  const cleared = /^(?:none|null)$/i.test(typeof flags["conversation-id"] === "string" ? flags["conversation-id"].trim() : "");
  const resolvedCid = detectHostConversationId(flags["conversation-id"]), activeHarness = detectActiveHarness(), statePath = path.join(busDir, "state.json");
  const { skillsDigest, bundleDigest, bundleFile } = captureSkillBundle(SOURCE_SKILLS_DIR, busDir, !isMainCliEntry);
  const snapshot = readRepoGitSnapshot(absRepo), repoCommit = snapshot.head || null;
  if (!dirJustCreated && isFileFast(statePath)) cleanStaleTempFiles(busDir);
  const { state: st, created: stateCreated } = createRunStateIfAbsent(busDir, () => {
    const nowIso = new Date().toISOString();
    return {
      version: 1, runId: crypto.randomUUID(), zeeVersion: ZEE_VERSION, skillsDigest, bundleDigest, repoCommit, repoRoot: absRepo, slug: cleanSlug, busDir,
      activeHarness, conversationId: resolvedCid ? redactSensitiveText(resolvedCid) : null, ...(cleared ? { conversationIdExplicitlyCleared: true } : {}),
      createdAt: nowIso, updatedAt: nowIso, mode,
      level: typeof flags.level === "string" ? redactSensitiveText(flags.level) : null,
      predicate: typeof flags.predicate === "string" ? redactSensitiveText(flags.predicate) : null, resumeNext: null,
      budget: { maxDelegates: resolveDefaultMaxDelegates(mode) }, units: [], readyParallelBatch: [], allRemainingBlocked: false,
      laneCollisions: [], delegatesDispatched: 0, usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
      fallbacksUsed: [], baselineDirtyFiles: snapshot.entries.map((e) => e.file), status: "initialized",
    };
  }, { dirJustCreated });
  const tsvPath = path.join(busDir, "decisions.tsv");
  ensureTsvHeader(busDir, tsvPath, dirJustCreated && stateCreated);
  if (stateCreated) {
    if (freshBusDirs.size >= 256) freshBusDirs.clear();
    freshBusDirs.add(path.resolve(busDir));
    try { const stTsv = fs.statSync(tsvPath, { bigint: true }); decisionsCache.set(path.resolve(tsvPath), { mtimeNs: stTsv.mtimeNs, size: stTsv.size, slug: cleanSlug, rows: [] }); } catch {}
  }
  // 重开同名任务时只追加本次观测，不把旧 run 的起始版本改成今天的版本。
  const initialBundleDigest = st?.bundleDigest ?? null;
  const versionInfo = { zeeVersion: ZEE_VERSION, skillsDigest, repoCommit, bundleDigest, initialBundleDigest,
    bundleChanged: initialBundleDigest ? initialBundleDigest !== bundleDigest : null };
  appendBusEvent(busDir, { type: "init_run", runId: st?.runId || null, ...versionInfo, slug: cleanSlug, mode, activeHarness, conversationId: st?.conversationId ?? resolvedCid });
  outJson({ ok: true, activeHarness, runId: st?.runId || null, ...versionInfo, bundleFile, conversationId: st?.conversationId ?? resolvedCid, busDir, statePath, tsvPath, ...(gitBootstrap ? { gitBootstrap } : {}) });
}

// 派发计费按 delegate 去重，结果则按单元去重。编号只比较数值，不从 ID 猜顺序。
function prepareUnitReport(prev, patch, delegateId, verification) {
  if (patch.expectedUpdatedAt !== undefined && (!prev || patch.expectedUpdatedAt !== prev.updatedAt)) return "stale";
  delete patch.expectedUpdatedAt;
  const { attempt } = patch;
  const status = unitStatus(patch);
  const final = unitDone(patch) || ["failed", "blocked", "needs_decision"].includes(status);
  const resultId = final ? patch.resultId?.trim() || delegateId : "";
  const history = Array.isArray(prev?.resultHistory) ? prev.resultHistory : [];
  const previous = history.find((r) => resultId && r.resultId === resultId);
  const matches = r => r.status === status && r.verification === verification?.outcome;
  if (prev?.attempt !== undefined && (patch.status !== undefined || attempt !== undefined)
    && (attempt === undefined || attempt < prev.attempt)) return "stale";
  if (previous) {
    if (attempt !== undefined && previous.attempt !== attempt) return "conflict";
    return matches(previous) ? "duplicate" : "conflict";
  }
  if (attempt !== undefined && attempt === prev?.attempt) {
    const accepted = history.find((r) => r.attempt === attempt);
    if (accepted) return !final ? "stale" : matches(accepted) ? "duplicate" : "conflict";
  }
  if (attempt === undefined && patch.status !== undefined && unitDone(prev) && !unitDone(patch)) return "stale";
  // 只接收本次结果，不能让整批回写的旧历史覆盖锁内读到的记录。
  delete patch.resultHistory;
  delete patch.resultId;
  if (final && (resultId || attempt !== undefined)) {
    const record = { status, ...(verification ? { verification: verification.outcome } : {}), ...(attempt !== undefined ? { attempt } : {}), ...(resultId ? { resultId } : {}) };
    patch.resultHistory = [...history, record];
    if (resultId) patch.resultId = resultId;
  }
  return null;
}

// 在写锁之外解析一次原始轨迹。调用方只能通过明确的 CLI 参数读文件，单元内容不是文件路径。
function collectExecutionEvidence(units, file) {
  const evidence = new Map();
  if (file !== undefined) {
    if (units.length !== 1 || units[0].executionEvents !== undefined) failInvalidArgs("--execution-log 必须只对应一个单元，不能重复指定执行证据");
    try {
      const data = fs.readFileSync(path.resolve(file), "utf8").replace(/^\uFEFF/, "");
      units[0].executionEvents = data.split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s));
    } catch { failInvalidArgs("执行记录不可读或不是有效 JSONL"); }
  }
  for (const u of units) {
    if (u.executionEvents !== undefined) {
      try { evidence.set(u, summarizeExecution(u.executionEvents)); }
      catch (e) { failInvalidArgs(e.message); }
      delete u.executionEvents;
    }
    // 这些字段由锁内的持久记录和本轮证据派生，不接受旧快照的回写。
    delete u.lastExecution;
    delete u.environmentBlocks;
    delete u.lastReceipt;
  }
  return evidence;
}

function applyReportEvidence(prev, patch, execution, receipt, scout) {
  if (execution) patch.lastExecution = execution;
  if (receipt) patch.lastReceipt = { ok: receipt.ok, status: receipt.status, verdict: receipt.verdict, warningsCount: receipt.warnings.length };
  let reason = execution?.reason;
  if (!reason && unitStatus(patch) === "blocked") reason = patch.blockedReason;
  if (!reason && scout && receipt && !receipt.ok) reason = "scout_unverified";
  if (!reason && (receipt?.verdict === "BLOCKED" || receipt?.status === "BLOCKED")) reason = "worker_blocked";
  if (reason) {
    patch.status = "blocked";
    patch.blockedReason = reason;
    if (reason === "environment_blocked") patch.environmentBlocks = (Number(prev?.environmentBlocks) || 0) + 1;
    delete patch.failures;
  }
  delete patch.outputText;
  delete patch.receipt;
}

function cmdLocalCheck(args) {
  const { flags } = parseCommandFlags("local-check", args);
  if (flags.help) return usage();
  if (!flags.case) failInvalidArgs("local-check 需要 --case 指定公开样例");
  const result = localCheck(path.resolve(flags.repo || process.cwd()), flags.case);
  outJson(result);
  if (!result.ok) exitCli(result.status === "FAIL" ? 1 : 2);
}

function cmdReadChanges(args) {
  const { flags } = parseCommandFlags("read-changes", args);
  if (flags.help) return usage();
  if (!flags.file) failInvalidArgs("read-changes 需要 --file 指定仓内文件");
  const options = { digest: flags.digest };
  for (const k of ["context", "from", "limit"]) {
    if (flags[k] === undefined) continue;
    if (!/^\d+$/.test(flags[k])) failInvalidArgs("--" + k + " 必须为非负整数");
    options[k] = Number(flags[k]);
  }
  const result = projectChanges(path.resolve(flags.repo || process.cwd()), flags.file, options);
  outJson(result);
  if (!result.ok) exitCli(2);
}

function cmdQuickCheck(args) {
  const { flags } = parseCommandFlags("quick-check", args);
  if (flags.help) return usage();
  const root = path.resolve(flags.repo || process.cwd());
  if (Boolean(flags.staged) === (flags.files !== undefined)) failInvalidArgs("--staged 和 --files 需指定且只指定一种");
  const files = flags.staged ? [] : JSON.parse(flags.files);
  if (!Array.isArray(files) || files.some(s => typeof s !== "string" || !s.trim())) failInvalidArgs("--files 必须是非空路径组成的 JSON 数组");
  const result = flags.staged ? checkStaged(root) : quickCheck(root, files);
  outJson(result);
  if (!result.ok) exitCli(result.status === "FAIL" ? 1 : 2);
}

// 只接受验收方按单元、尝试编号显式绑定的结果。回执文本不能充当验收。
function boundVerification(units, raw) {
  if (raw === undefined) return null;
  const v = JSON.parse(raw), u = units[0];
  if (units.length !== 1 || !v || v.unitId !== u.id || !u.attempt || v.attempt !== u.attempt ||
    Object.keys(v).some(k => !["unitId", "attempt", "outcome"].includes(k)) ||
    !["PASS", "FAIL", "UNVERIFIED"].includes(v.outcome) ||
    (!unitDone(u) && unitStatus(u) !== "failed") || unitStatus(u) === "skipped" ||
    (v.outcome === "PASS" && !unitDone(u))) failInvalidArgs("--verification 必须绑定一个匹配的单元、尝试编号和终态，不能用 PASS 覆盖失败");
  return { unitId: u.id, attempt: u.attempt, outcome: v.outcome };
}

async function cmdUpdateState(args) {
  const { flags, positional } = parseCommandFlags("update-state", args);
  if (flags.help) return usage();
  const busDir = flags.bus || positional[0];
  if (!busDir) failInvalidArgs("update-state 缺少 <busDir>", "用法：update-state <总线目录> [--status <s>] ...");
  if (typeof flags.status === "string") {
    const rs = flags.status.trim().toLowerCase();
    if (rs === "done") failInvalidArgs('非法状态 "--status done"（任务级状态不支持 done）', '请改用 "--status completed"');
    if (!VALID_RUN_STATUSES.has(rs)) failInvalidArgs(`非法状态 "--status ${flags.status}"`, `合法状态枚举：${[...VALID_RUN_STATUSES].join(" | ")}`);
    flags.status = rs;
  }
  if (typeof flags.mode === "string") {
    const rm = flags.mode.trim().toLowerCase();
    if (!VALID_RUN_MODES.has(rm)) failInvalidArgs(`非法 "--mode ${flags.mode}"`, "合法模式枚举：standard | night");
    flags.mode = rm;
  }
  const [statePath, unitsToUpsert] = [path.join(busDir, "state.json"), []];
  const pushUnit = (u) => {
    if (!u || typeof u !== "object" || Array.isArray(u) || !u.id) failInvalidArgs("--unit-upsert / --units 对象必须包含 id 字段");
    if (u.status !== undefined && (typeof u.status !== "string" || !u.status.trim())) failInvalidArgs("单元 status 必须是非空字符串");
    if ((u.attempt !== undefined || u.resultId !== undefined) && u.status === undefined) failInvalidArgs("回报 attempt 或 resultId 时必须同时提供 status");
    if (u.attempt !== undefined && (!Number.isSafeInteger(u.attempt) || u.attempt < 1)) failInvalidArgs("attempt 必须是单元内递增的正整数");
    if (u.resultId !== undefined && (typeof u.resultId !== "string" || !u.resultId.trim())) failInvalidArgs("resultId 必须是非空字符串");
    if (u.retryable !== undefined && typeof u.retryable !== "boolean") failInvalidArgs("retryable 必须是布尔值");
    if (u.expectedUpdatedAt !== undefined && (typeof u.expectedUpdatedAt !== "string" || !u.expectedUpdatedAt.trim())) failInvalidArgs("expectedUpdatedAt 必须是非空时间戳");
    for (const key of ["worktree", "worktreePath", "receipt", "outputText"]) {
      if (u[key] != null && typeof u[key] !== "string") failInvalidArgs(key + " 必须是字符串");
    }
    for (const key of ["worktree", "worktreePath"]) if (!u[key]?.trim()) delete u[key];
    if ([u.receipt, u.outputText, flags.receipt].filter(v => v != null).length > 1) failInvalidArgs("同一单元只能指定一份回执");
    const isText = (v) => typeof v === "string" && v.trim().length > 0;
    if (u.acceptance !== undefined && (!Array.isArray(u.acceptance) || !u.acceptance.every(isText))) failInvalidArgs("acceptance 必须是由非空字符串组成的数组");
    if (u.verifyCommand !== undefined && !isText(u.verifyCommand)) failInvalidArgs("verifyCommand 必须是非空字符串");
    if (u.changedFiles !== undefined && (!Array.isArray(u.changedFiles) || !u.changedFiles.every(isText))) failInvalidArgs("changedFiles 必须是文件路径数组");
    if (u.changedFiles?.length > MAX_FILES) failInvalidArgs("changedFiles 每轮最多 " + MAX_FILES + " 个，请按单元拆分并逐批核验");
    if (u.failure !== undefined && (!u.failure || typeof u.failure !== "object" || Array.isArray(u.failure))) failInvalidArgs("failure 必须是对象");
    for (const key of ["lastVerification", "lastQuickCheck", "sourceBaseline", "pendingChecks", "repair", "verification"]) delete u[key];
    unitsToUpsert.push(u);
  };
  const pushArr = (raw, label) => { const arr = JSON.parse(raw); if (!Array.isArray(arr)) failInvalidArgs(`${label} 必须是 JSON 数组`); arr.forEach(pushUnit); };
  if (typeof flags["units-file"] === "string" && flags["units-file"].trim()) {
    const fa = flags["units-file"].trim();
    pushArr(String((fa === "-" ? await curIo().readStdin() : fs.readFileSync(path.resolve(fa), "utf8")) || "").replace(/^\uFEFF/, ""), "--units-file 内容");
  }
  if (typeof flags.units === "string") pushArr(flags.units, "--units");
  for (const u of [flags["unit-upsert"]].flat()) if (typeof u === "string") pushUnit(JSON.parse(u));
  if (unitsToUpsert.length > 1 && (flags.receipt != null || flags.worktree != null)) failInvalidArgs("多个单元须分别绑定回执和工作目录");
  const observations = collectExecutionEvidence(unitsToUpsert, flags["execution-log"]);
  const verification = boundVerification(unitsToUpsert, flags.verification);
  // 耗时解析在写锁外。锁内先去重，再核对分配范围和文件摘要。
  const snapshot = unitsToUpsert.some(unitDone) ? readRunState(busDir) : null;
  const delivery = new Map();
  if (snapshot) for (const u of unitsToUpsert) {
    const prev = snapshot.units?.find(x => x?.id === u.id);
    delivery.set(u, planDelivery(snapshot.repoRoot, prev, u, u.worktree ?? u.worktreePath ?? flags.worktree));
  }
  const budgetObj = typeof flags.budget === "string" ? JSON.parse(flags.budget) : null;
  if (budgetObj !== null && (!budgetObj || typeof budgetObj !== "object" || Array.isArray(budgetObj))) failInvalidArgs("--budget 必须是 JSON 对象");
  const parsedDec = typeof flags.decision === "string" ? JSON.parse(flags.decision) : null;
  if (parsedDec !== null && (!parsedDec || typeof parsedDec !== "object" || Array.isArray(parsedDec) || !parsedDec.decision)) failInvalidArgs("--decision 必须是包含 decision 字段的 JSON 对象");
  const needsReceipt = typeof flags.receipt === "string" || typeof flags.worktree === "string" || unitsToUpsert.some((u) => typeof u.receipt === "string" || typeof u.outputText === "string" || typeof u.worktree === "string" || typeof u.worktreePath === "string");
  const guard = needsReceipt || unitsToUpsert.some(unitDone) ? (guardMod || await getGuard()) : null;
  const [receiptWarnings, ignoredResults, missingSym] = [[], [], Symbol("missing")];
  let valErr = null;
  const st = withRunStateLock(busDir, (current, commit) => {
    // 整批都是重复或过时回报时，连带的任务状态、预算、决策、时间戳都不变。
    const next = unitsToUpsert.length ? structuredClone(current) : current;
    if (!freshBusDirs.delete(path.resolve(busDir))) cleanStaleTempFiles(busDir);
    const prevMode = next.mode;
    for (const k of ["status", "mode", "level", "predicate"]) if (typeof flags[k] === "string") next[k] = flags[k];
    if (typeof flags["stop-reason"] === "string") next.stopReason = flags["stop-reason"].trim() || null;
    if (typeof flags["conversation-id"] === "string") {
      if (/^(?:none|null)$/i.test(flags["conversation-id"].trim())) { next.conversationId = null; next.conversationIdExplicitlyCleared = true; }
      else { next.conversationId = detectHostConversationId(flags["conversation-id"]); delete next.conversationIdExplicitlyCleared; }
    } else if (!next.conversationId && !next.conversationIdExplicitlyCleared) {
      const auto = detectHostConversationId(undefined);
      if (auto) next.conversationId = auto;
    }
    if (typeof flags["resume-next"] === "string") next.resumeNext = flags["resume-next"] === "null" ? null : flags["resume-next"];
    const did = typeof flags["delegate-id"] === "string" ? flags["delegate-id"].trim() : "";
    if ((flags["inc-delegates"] || did) && countDelegateDispatch(next, did)) next.delegatesDispatched += Math.max(0, (Number(flags["inc-delegates"]) || 1) - 1);
    if (flags["inc-aborted"]) next.abortedDelegates = (Number(next.abortedDelegates) || 0) + (Number(flags["inc-aborted"]) || 1);
    if (budgetObj) {
      const mb = { ...(next.budget && typeof next.budget === "object" ? next.budget : {}), ...budgetObj };
      if (budgetObj.maxSubagents !== undefined && budgetObj.maxDelegates === undefined) mb.maxDelegates = budgetObj.maxSubagents;
      next.budget = mb;
    } else if (typeof flags.mode === "string" && flags.mode !== prevMode && (next.budget?.maxDelegates === undefined || next.budget?.maxDelegates === resolveDefaultMaxDelegates(prevMode))) {
      next.budget = { ...(next.budget && typeof next.budget === "object" ? next.budget : {}), maxDelegates: resolveDefaultMaxDelegates(next.mode) };
    }
    for (const fb of [flags.fallback].flat()) if (typeof fb === "string" && fb.trim() && !(next.fallbacksUsed ||= []).includes(fb)) next.fallbacksUsed.push(fb);
    const maxFail = Math.max(1, Number(next?.budget?.maxFailuresPerUnit) || 2);
    for (const rawU of unitsToUpsert) {
      next.units = Array.isArray(next.units) ? next.units : [];
      const idx = next.units.findIndex((u) => u && u.id === rawU.id);
      const [prevU, uObj] = [idx >= 0 ? next.units[idx] : null, { ...rawU }];
      const execution = observations.get(rawU);
      const rec = typeof uObj.receipt === "string" ? uObj.receipt : typeof uObj.outputText === "string" ? uObj.outputText : unitsToUpsert.length === 1 ? flags.receipt : null;
      const wt = uObj.worktree ?? uObj.worktreePath ?? (unitsToUpsert.length === 1 ? flags.worktree : null);
      if (wt) {
        const linked = deliveryRoot(next.repoRoot, wt);
        if (!linked) {
          valErr = { ok: false, code: "INVALID_DELIVERY_SCOPE", error: "无法确认回报工作树与当前仓库的关联" };
          return null;
        }
        uObj.worktree = linked;
        delete uObj.worktreePath;
      }
      const role = uObj.role || prevU?.role || "coder";
      const scout = guard?.isScoutRole(role) || guard?.isScoutRole(prevU?.role);
      const receipt = (rec != null || wt != null || (scout && unitDone(uObj) && unitStatus(uObj) !== "skipped"))
        ? guard.verifyWorkerReceipt({ role: scout ? "scout" : role, outputText: rec || "", worktreePath: wt || undefined }) : null;
      applyReportEvidence(prevU, uObj, execution, receipt, scout);
      const verifying = /^verifier(?:\.|$)/i.test(role);
      const conclusion = verifying ? receipt?.verdict : null;
      if (verification && ["PASS", "FAIL", "UNVERIFIED"].includes(conclusion) &&
          verification.outcome !== "UNVERIFIED" && conclusion !== verification.outcome) {
        valErr = { ok: false, code: "CONFLICTING_VERIFICATION", error: "验收员回执与独立验收结论冲突，请核实后重新回报" };
        return null;
      }
      if (conclusion === "UNVERIFIED" || (conclusion === "FAIL" && !verification && unitDone(uObj))) {
        // 双重受阻时保留执行故障，同时单独记住仍缺可信验收。
        uObj.lastVerification = { unitId: uObj.id, attempt: uObj.attempt, outcome: "UNVERIFIED" };
        uObj.status = "blocked";
        uObj.blockedReason ||= "verification_unverified";
        delete uObj.failures;
      }
      if (verification) {
        uObj.lastVerification = verification;
        if (unitStatus(uObj) !== "blocked") {
          if (verification.outcome === "UNVERIFIED") {
            uObj.status = "blocked";
            uObj.blockedReason = "verification_unverified";
            delete uObj.failures;
          } else if (verification.outcome === "FAIL") uObj.status = "failed";
        }
      }
      const reason = prepareUnitReport(prevU, uObj, did, verification);
      if (reason === "conflict") {
        valErr = { ok: false, code: "CONFLICTING_RESULT", error: `单元 ${uObj.id} 的尝试编号或结果 ID 与已接收的结果冲突，请复核后使用新的尝试编号` };
        return null;
      }
      if (reason) {
        ignoredResults.push({ id: uObj.id, attempt: uObj.attempt, resultId: uObj.resultId || did, reason });
        continue;
      }
      const invalidScope = scopeError(prevU, rawU, wt);
      if (invalidScope) {
        valErr = { ok: false, code: "INVALID_DELIVERY_SCOPE", error: invalidScope };
        return null;
      }
      const awaiting = prevU?.lastVerification?.outcome === "UNVERIFIED" || prevU?.blockedReason === "verification_unverified";
      if (!verification && unitDone(uObj) && prevU?.lastVerification?.outcome === "FAIL") {
        valErr = { ok: false, code: "VERIFICATION_REQUIRED", error: "此前独立验收失败，完成前须重新验收本次交付" };
        return null;
      }
      if (awaiting && uObj.status !== undefined && unitStatus(uObj) !== "blocked" && !verification) {
        valErr = { ok: false, code: "VERIFICATION_REQUIRED", error: "验收未核实，须用新的尝试编号提供匹配的验收结果" };
        return null;
      }
      if (awaiting || prevU?.attempt !== undefined) delete uObj.failures;
      const plan = delivery.get(rawU);
      if (plan) {
        if (!plan.current(next.repoRoot, prevU)) {
          valErr = { ok: false, code: "DELIVERY_CHANGED", error: "快检期间文件或单元范围有变化，请核对新版本后重新回报" };
          return null;
        }
        if (unitDone(uObj)) applyQuickCheck(uObj, plan.result);
        if (wt && plan.root) uObj.worktree = plan.root;
      }
      const held = unitStatus(prevU) === "blocked" && ["environment_blocked", "execution_uncertain"].includes(prevU.blockedReason);
      if (held && uObj.status !== undefined && unitStatus(uObj) !== "blocked") {
        if (execution?.lastExit !== 0 || (prevU.blockedReason === "execution_uncertain" && uObj.effectsChecked !== true)) {
          valErr = { ok: false, code: "EXECUTION_NOT_CONFIRMED", error: "恢复前请在相同执行环境探测成功并提供新轨迹，副作用不明时另需核实落盘结果并声明 effectsChecked:true" };
          return null;
        }
        delete uObj.blockedReason;
      }
      delete uObj.effectsChecked;
      // 最终回报不能丢掉已分配的文件范围。显式改派在非终态单独更新。
      if ((unitDone(rawU) || unitStatus(rawU) === "failed") && (prevU?.files?.length || prevU?.fileLane?.length)) {
        delete uObj.files;
        delete uObj.fileLane;
      }
      const merged = { ...(prevU || {}), ...uObj, updatedAt: new Date().toISOString() };
      if (plan) {
        if (plan.pending.length && !unitDone(uObj)) merged.pendingChecks = plan.pending;
        else delete merged.pendingChecks;
      }
      if (unitStatus(rawU) === "failed" && rawU.changedFiles?.length)
        merged.pendingChecks = [...new Set([...(prevU?.pendingChecks || []), ...rawU.changedFiles])];
      if (unitStatus(prevU) === "blocked" && uObj.status === undefined) merged.blockedReason = prevU.blockedReason;
      if (!prevU && (uObj.status === undefined || unitStatus(uObj) === "pending" || UNIT_ACTIVE_SET.has(unitStatus(uObj)))) rememberSources(next.repoRoot, merged);
      if (uObj.status !== undefined) {
        if (!uObj.lastQuickCheck) delete merged.lastQuickCheck;
        if (unitStatus(uObj) === "failed") {
          merged.repair = makeRepair(next.repoRoot, merged, uObj.failure, wt);
          if (merged.repair?.conflict) {
            valErr = { ok: false, code: "CONFLICTING_EXAMPLES", error: "同一输入的样例互相矛盾或超过 16 条，请核实验收，未记录失败" };
            return null;
          }
          if (merged.repair?.stale) {
            valErr = { ok: false, code: "DELIVERY_CHANGED", error: "失败证据与当前文件或检查清单不符，请重新核实，未记录失败" };
            return null;
          }
        } else if (unitDone(uObj)) delete merged.repair;
      }
      delete merged.failure;
      delete merged.changedFiles;
      if (awaiting && !verification) merged.blockedReason = "verification_unverified";
      if (held && (uObj.status === undefined || unitStatus(uObj) === "blocked")) {
        merged.blockedReason = prevU.blockedReason === "execution_uncertain" ? prevU.blockedReason : execution?.reason || prevU.blockedReason;
      } else if (uObj.status !== undefined && unitStatus(uObj) !== "blocked" && !uObj.blockedReason) delete merged.blockedReason;
      if (uObj.status !== undefined && !uObj.resultId) delete merged.resultId;
      const failed = unitStatus(uObj) === "failed";
      const priorFailures = unitDone(prevU) && uObj.status !== undefined ? 0 : Number(prevU?.failures) || 0;
      const numberedFailure = failed && (uObj.attempt !== undefined || uObj.resultId);
      merged.failures = uObj.failures !== undefined && !numberedFailure && !held
        ? Math.max(0, Number(uObj.failures) || 0)
        : priorFailures + Number(failed);
      if (unitStatus(merged) === "failed" && merged.retryable === false) {
        merged.status = "blocked";
        merged.blockedReason ||= "non_retryable";
      } else if (merged.failures >= maxFail && !unitDone(merged)) {
        merged.status = "blocked";
        merged.blockedReason ||= `unit_failures_exhausted(${merged.failures}/${maxFail})`;
      }
      receipt?.warnings.forEach((w) => receiptWarnings.push(`[${merged.id}] ${w}`));
      if (idx >= 0) next.units[idx] = merged; else next.units.push(merged);
    }
    if (!unitsToUpsert.length && (typeof flags.receipt === "string" || typeof flags.worktree === "string")) {
      receiptWarnings.push(...guard.verifyWorkerReceipt({ role: "coder", outputText: typeof flags.receipt === "string" ? flags.receipt : "", worktreePath: typeof flags.worktree === "string" ? flags.worktree : undefined }).warnings);
    }

    const g = analyzeUnitGraph(next.units, maxFail);
    if (!g.ok) { valErr = { ok: false, code: g.code, error: g.error }; return null; }
    Object.assign(next, { laneCollisions: g.laneCollisions, readyParallelBatch: g.readyParallelBatch, allRemainingBlocked: g.allRemainingBlocked });
    if (next.status === "completed" && !flags["allow-incomplete"]) {
      const units = Array.isArray(next.units) ? next.units : [];
      const unf = units.filter((u) => !unitDone(u));
      if (unf.length) { valErr = { ok: false, code: "INCOMPLETE_UNITS", error: `拒绝标记 completed：尚有 ${unf.length} 个未完结单元 (${unf.map((u) => `${u.id}:${u.status}`).join(", ")})`, hint: "请先完成所有单元或将其标记为 blocked 后转为 handoff（测试强行跳过可传 --allow-incomplete）" }; return null; }
      if (((units.length > 0 && next.mode === "night") || flags["require-report"]) && !readCachedText(path.join(busDir, "morning-report.md"))?.trim()) {
        valErr = { ok: false, code: "MISSING_MORNING_REPORT", error: `拒绝标记 night 任务为 completed：缺少非空晨报文件 ${path.join(busDir, "morning-report.md")}`, hint: "请先在 <busDir>/morning-report.md 写出过夜总结与证据晨报，再将状态置为 completed" };
        return null;
      }
    }
    if (ignoredResults.length && ignoredResults.length === unitsToUpsert.length) {
      if (flags.status === "completed" && current.status !== "completed") {
        valErr = { ok: false, code: "IGNORED_RESULTS", error: "本批回报均已忽略，未变更任务状态。请核对最新状态后单独收口。", ignoredResults };
      }
      return current;
    }
    return commit(redactSensitiveValue(next));
  }, { missing: missingSym });
  if (st === missingSym) failErr({ ok: false, code: "STATE_NOT_FOUND", error: `更新失败：未找到 ${statePath}，请先运行 init-run` });
  if (valErr) { printErr(JSON.stringify(valErr, null, 2)); exitCli(1); }
  if (ignoredResults.length) appendBusEvent(busDir, { type: "ignored_unit_results", ignoredResults });
  if (ignoredResults.length && ignoredResults.length === unitsToUpsert.length) {
    return outJson({ ok: true, statePath, state: st, receiptWarnings, ignoredResults });
  }
  if (parsedDec) appendDecisionRow(busDir, parsedDec);
  appendBusEvent(busDir, { type: "update_state", status: st.status, mode: st.mode, unitsCount: Array.isArray(st.units) ? st.units.length : 0, readyParallelBatch: st.readyParallelBatch, allRemainingBlocked: st.allRemainingBlocked, ...(receiptWarnings.length ? { receiptWarnings } : {}) });
  outJson({ ok: true, statePath, state: st, receiptWarnings, ...(ignoredResults.length ? { ignoredResults } : {}), ...(st.laneCollisions?.length ? { laneCollisions: st.laneCollisions } : {}) });
}

function cmdLogDecision(args) {
  const { flags, positional } = parseCommandFlags("log-decision", args);
  if (flags.help) return usage();
  const [busDir, decision] = [flags.bus || positional[0], typeof flags.decision === "string" ? flags.decision : positional[1]];
  if (!busDir || !decision) failInvalidArgs("log-decision 缺少 <busDir> 或 --decision", "用法：log-decision <总线目录> --unit <id> --phase <p> --decision <d>");
  outJson({ ok: true, ...appendDecisionRow(busDir, { unit: flags.unit, phase: flags.phase, decision, why: flags.why, evidence: flags.evidence, result: flags.result }) });
}

function readDecisionsFromRun(runDir, slug) {
  const tsvPath = path.resolve(runDir, "decisions.tsv");
  let st;
  try { st = fs.statSync(tsvPath, { bigint: true }); } catch { decisionsCache.delete(tsvPath); return []; }
  const hit = decisionsCache.get(tsvPath);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size && hit.slug === slug) return hit.rows;
  try {
    const lines = fs.readFileSync(tsvPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const c = lines[i].split("\t");
      if (c.length >= 4) rows.push({ slug, ts: c[0] || "", unit: c[1] || "-", phase: c[2] || "-", decision: c[3] || "", why: c[4] || "-", evidence: c[5] || "-", result: c[6] || "-" });
    }
    applyDecisionSupersede(rows);
    const stAfter = fs.statSync(tsvPath, { bigint: true });
    if (decisionsCache.size >= 256) decisionsCache.clear();
    decisionsCache.set(tsvPath, { mtimeNs: stAfter.mtimeNs, size: stAfter.size, slug, rows });
    return rows;
  } catch { return []; }
}

const readEventsFromRun = (runDir, maxEvents = 20) => {
  try { return fs.readFileSync(path.join(runDir, "events.jsonl"), "utf8").split(/\r?\n/).filter((x) => x.trim()).slice(-maxEvents).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch { return []; }
};

const summarizeRun = (st, busDir, fallbackSlug, full = false) => ({
  slug: st.slug || fallbackSlug, status: st.status || "unknown", mode: st.mode || "standard",
  ...(full ? { level: st.level ?? null, predicate: st.predicate ?? null, repoRoot: st.repoRoot || null,
    repoCommit: st.repoCommit ?? null, skillsDigest: st.skillsDigest ?? null, bundleDigest: st.bundleDigest ?? null } : {}),
  busDir, updatedAt: st.updatedAt || st.createdAt || null, resumeNext: st.resumeNext ?? null,
  readyParallelBatch: Array.isArray(st.readyParallelBatch) ? st.readyParallelBatch : [],
  allRemainingBlocked: Boolean(st.allRemainingBlocked), unitsCount: Array.isArray(st.units) ? st.units.length : 0,
});

function findActiveRunsForRepo(repoPath, maxAgeMs = 86400_000) {
  if (!repoPath) return [];
  const now = Date.now();
  return listRunEntries({ repoPaths: [repoPath], strict: true })
    .filter((e) => !TERMINAL_RUN_STATUSES.has(runStatus(e.state)) && !isRunStale(e, maxAgeMs, now))
    .map(({ state, runDir, tsMs }) => ({ state, busDir: runDir, tsMs }))
    .sort((a, b) => b.tsMs - a.tsMs);
}

function requireDispatchable(state, unitId) {
  const reason = unitDispatchBlock(state, unitId);
  if (reason) failErr({ ok: false, code: "UNIT_BLOCKED", unitId, reason, error: "此单元已阻塞，请核实原因并先用 update-state 恢复" });
}

function requireCapacity(busDir, state, delegateId, checkBudgetGate, context) {
  const gate = checkBudgetGate(busDir, { state, delegateId });
  if (gate.allowed) return;
  appendBusEvent(busDir, { type: "budget_blocked", ...context, delegateId: delegateId || null, reason: gate.reason });
  failErr({ ok: false, code: "BUDGET_EXHAUSTED", error: gate.reason, budget: gate.metrics });
}

async function cmdListRuns(args) {
  const { flags, positional } = parseCommandFlags("list-runs", args);
  if (flags.help) return usage();
  const rawRepo = typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0];
  const [wantDec, wantHud, maxWidth, limit] = [Boolean(flags.decisions), Boolean(flags.hud), Math.max(36, Number(flags["max-width"]) || 88), Math.max(1, Math.min(200, Number(flags.limit) || 40))];
  const renderCliHudSnapshot = wantHud ? (hudMod || await getHud()).renderCliHudSnapshot : null;

  if (!isDirFast(getRunsRoot())) {
    const hudLines = wantHud ? renderCliHudSnapshot({ state: null, maxWidth }) : undefined;
    return outJson({ ok: true, count: 0, runs: [], ...(wantDec ? { decisions: [] } : {}), ...(hudLines ? { hudLines, hud: hudLines.join("\n") } : {}) });
  }
  const [runs, byBus, decisions] = [[], new Map(), []];
  for (const { state: st, runDir, slug } of listRunEntries(!flags.all && rawRepo ? { repoPaths: [rawRepo], strict: true } : { all: true, strict: true })) {
    const busDir = st.busDir || runDir;
    byBus.set(busDir, { st, runDir });
    runs.push(summarizeRun(st, busDir, slug, true));
    if (wantDec) decisions.push(...readDecisionsFromRun(runDir, st.slug || slug));
  }
  runs.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  const out = { ok: true, count: runs.length, runs };
  if (wantDec) out.decisions = decisions.sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || ""))).slice(0, limit);
  if (wantHud) {
    const pref = runs.find((r) => ["running", "in_progress", "planned", "handoff", "blocked"].includes(String(r.status).toLowerCase())) || runs[0];
    const hit = pref ? byBus.get(pref.busDir) : null;
    out.hudLines = renderCliHudSnapshot({ state: hit ? hit.st : null, decisions: hit ? readDecisionsFromRun(hit.runDir, pref.slug) : [], events: hit ? readEventsFromRun(hit.runDir, 10) : [], maxWidth });
    out.hud = out.hudLines.join("\n");
  }
  outJson(out);
}

// 单独的历史线索，只在直接搜索没有决策命中时计算。英文标识符保持完整。
function topicFragments(text) {
  const pieces = new Set();
  for (const [word] of text.toLowerCase().matchAll(/[a-z0-9_]+|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9_]/.test(word)) { pieces.add(word); continue; }
    let prev = "";
    for (const ch of word) { if (prev) pieces.add(prev + ch); prev = ch; }
  }
  return pieces;
}

const byRelevance = (a, b) => b.score - a.score || String(b.ts || "").localeCompare(String(a.ts || ""));
function relatedDecisions(topic, candidates, limit) {
  const query = topicFragments(topic);
  if (!query.size) return [];
  const matches = [];
  for (const d of candidates) {
    let shared = 0;
    for (const piece of topicFragments(d.decision)) if (query.has(piece)) shared++;
    // 预先用开发题确定的最低覆盖率，避免长句只碰巧共用一两个字。
    if (shared / query.size < 0.25) continue;
    matches.push({ ...d, score: shared / query.size, requiresVerification: true });
  }
  return matches.sort(byRelevance).slice(0, Math.min(3, limit));
}

const tokenizeTopic = (t) => String(t || "").toLowerCase().split(/[\s\-_./,;:]+/).map((s) => s.trim()).filter(Boolean);
function scoreTopicMatch(haystack, topicLow, tokens) {
  if (!topicLow) return 1;
  const hay = String(haystack || "").toLowerCase();
  if (!hay) return 0;
  if (!tokens.length) return hay.includes(topicLow) ? 1 : 0;
  const m = tokens.filter((t) => hay.includes(t)).length;
  return m ? Number((m / tokens.length + (hay.includes(topicLow) ? 0.15 : 0)).toFixed(4)) : 0;
}

const IGNORED_TX_TYPES = new Set(["SYSTEM_MESSAGE", "GENERIC", "TOOL_CALL", "TOOL_RESULT", "THOUGHT", "THINKING", "TOOL_EXECUTION_START", "TOOL_EXECUTION_END", "SESSION", "MODEL_CHANGE", "THINKING_LEVEL_CHANGE"]);

function extractTranscriptRoleAndText(obj) {
  if (!obj || typeof obj !== "object") return null;
  const ut = String(obj.type || "").trim().toUpperCase();
  if (ut && IGNORED_TX_TYPES.has(ut)) return null;
  const rr = String(obj.role || obj.message?.role || "").trim().toLowerCase();
  if (rr === "system" || rr === "tool" || rr === "toolresult" || rr === "tool_result") return null;
  const src = !ut ? String(obj.source || "").toUpperCase() : "";
  const role = ut === "USER_INPUT" || rr === "user" || rr === "human" || src === "USER" ? "user" : ut === "PLANNER_RESPONSE" || rr === "assistant" || rr === "model" || src === "MODEL" ? "assistant" : "";
  if (!role) return null;
  const blk = (arr) => arr.map((b) => (!b || typeof b !== "object" ? (typeof b === "string" ? b : "") : ["toolcall", "tool_use", "toolresult", "tool_result", "thinking"].includes(String(b.type || "").toLowerCase()) ? "" : (typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : ""))).filter(Boolean).join(" ");
  const [ui, pr] = [obj.user_input, obj.planner_response];
  const contentRaw = typeof obj.content === "string" ? obj.content : Array.isArray(obj.content) ? blk(obj.content)
    : typeof obj.text === "string" ? obj.text : typeof obj.response === "string" ? obj.response
    : typeof ui === "string" ? ui : ui && typeof ui === "object" ? (ui.text ?? ui.content ?? (Array.isArray(ui.items) ? blk(ui.items) : Array.isArray(ui.chunks) ? blk(ui.chunks) : ""))
    : typeof pr === "string" ? pr : pr && typeof pr === "object" ? (pr.response ?? pr.text ?? pr.content ?? pr.message ?? "")
    : typeof obj.message?.content === "string" ? obj.message.content : Array.isArray(obj.message?.content) ? blk(obj.message.content) : "";
  return { role, contentRaw: String(contentRaw || "") };
}

function scanScopedTranscripts(dir, { topic, cutoffMs, limit }) {
  if (!dir || !isDirFast(dir)) return [];
  const files = [];
  const walk = (d, depth = 0) => {
    if (depth > 2) return;
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".jsonl")) { try { const st = fs.statSync(full); if (!cutoffMs || st.mtimeMs >= cutoffMs) files.push({ full, mtimeMs: st.mtimeMs }); } catch {} }
    }
  };
  walk(dir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const [topicLow, tokens, hits] = [(topic || "").toLowerCase(), tokenizeTopic(topic), []];
  for (const f of files.slice(0, 20)) {
    let lines;
    try { lines = fs.readFileSync(f.full, "utf8").split(/\r?\n/); } catch { continue; }
    lines.forEach((raw, idx) => {
      if (!raw.trim()) return;
      let ex;
      try { ex = extractTranscriptRoleAndText(JSON.parse(raw)); } catch { return; }
      if (!ex) return;
      const clean = redactSensitiveText(stripAnsiAndControl(ex.contentRaw).replace(/<(?:skill\b[^>]*|SYSTEM_MESSAGE)>[\s\S]*?<\/(?:skill|SYSTEM_MESSAGE)>/gi, " ")).replace(/\s+/g, " ").trim();
      const score = clean.length >= 4 ? scoreTopicMatch(clean, topicLow, tokens) : 0;
      if (score > 0) hits.push({ source: path.relative(dir, f.full).replace(/\\/g, "/"), line: idx + 1, role: ex.role, mtime: new Date(f.mtimeMs).toISOString(), score, excerpt: clean.slice(0, 220), _m: f.mtimeMs });
    });
  }
  return hits.sort((a, b) => b.score - a.score || b._m - a._m || a.line - b.line).slice(0, limit).map(({ _m, ...r }) => r);
}

function applyFindingItem(groups, it) {
  if (!it?.pattern) return;
  if (!groups.has(it.pattern)) groups.set(it.pattern, { pattern: it.pattern, openCount: 0, totalCount: 0, resolvedAt: null, lastNote: null, lastSummary: "", severity: "P2", samples: [] });
  const g = groups.get(it.pattern);
  if (it.type === "resolved") { g.openCount = 0; g.resolvedAt = it.ts || null; g.lastNote = it.note || null; }
  else {
    g.openCount++; g.totalCount++; g.resolvedAt = null; g.lastSummary = it.summary || "";
    if (it.severity === "P1") g.severity = "P1";
    g.samples.push({ ts: it.ts, summary: it.summary, file: it.file || null, severity: it.severity || "P2" });
    if (g.samples.length > 5) g.samples.shift();
  }
}

function readFindingClusters(repoRoot) {
  const qp = path.join(repoRoot, ".agents", "gardening-queue.jsonl");
  let st;
  try { st = fs.statSync(qp, { bigint: true }); } catch { findingClustersCache.delete(qp); return []; }
  const hit = findingClustersCache.get(qp);
  if (hit && hit.mtimeNs === st.mtimeNs && hit.size === st.size) return [...hit.groups.values()];
  let text;
  try { text = fs.readFileSync(qp, "utf8"); } catch { return []; }
  const groups = new Map();
  for (const l of text.split(/\r?\n/)) if (l.trim()) try { applyFindingItem(groups, JSON.parse(l)); } catch {}
  if (findingClustersCache.size >= 64) findingClustersCache.clear();
  findingClustersCache.set(qp, { mtimeNs: st.mtimeNs, size: st.size, groups });
  return [...groups.values()];
}

function cmdRecall(args) {
  const { flags, positional } = parseCommandFlags("recall", args);
  if (flags.help) return usage();
  const repoRoot = path.resolve(typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0] || process.cwd());
  const report = buildRecallReport(repoRoot, flags);
  if (!report.ok) failErr(report);
  outJson(report);
}

function buildRecallReport(repoRoot, flags) {
  if (!isDirFast(repoRoot)) return { ok: false, error: `仓库路径不存在：${repoRoot}` };
  const topic = typeof flags.topic === "string" ? flags.topic.trim() : "";
  const [topicLow, tokens, includeSuperseded] = [topic.toLowerCase(), tokenizeTopic(topic), Boolean(flags["include-superseded"])];
  const [days, limit] = [Number(flags.days) > 0 ? Number(flags.days) : 14, Number(flags.limit) > 0 ? Math.min(100, Number(flags.limit)) : 20];
  const cutoffMs = Date.now() - days * 86400_000;

  const [runs, decisions, adrs, glossaryTerms] = [[], [], [], []];
  const candidates = [];
  let [supersededDecisionCount, supersededAdrCount] = [0, 0];
  for (const { state: st, runDir, slug, tsMs } of listRunEntries({ repoPaths: [repoRoot], strict: true })) {
    if (tsMs >= cutoffMs) runs.push({ slug: st.slug || slug, status: st.status || "unknown", mode: st.mode || "standard", predicate: st.predicate ?? null, updatedAt: st.updatedAt || st.createdAt || null });
    for (const d of readDecisionsFromRun(runDir, st.slug || slug)) {
      const dm = Date.parse(d.ts || "");
      if (Number.isFinite(dm) && dm < cutoffMs) continue;
      const score = scoreTopicMatch(`${d.slug} ${d.unit} ${d.phase} ${d.decision} ${d.why} ${d.result}`, topicLow, tokens);
      if (score <= 0) {
        if (flags.related && !decisions.length && (!d.superseded || includeSuperseded)) candidates.push(d);
        continue;
      }
      if (d.superseded) { supersededDecisionCount++; if (!includeSuperseded) continue; }
      decisions.push({ ...d, score });
    }
  }
  runs.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  decisions.sort(byRelevance);
  const related = flags.related ? { relatedDecisions: decisions.length ? [] : relatedDecisions(topic, candidates, limit) } : {};

  const openFindings = readFindingClusters(repoRoot).filter((g) => g.openCount > 0)
    .map(({ pattern, openCount, lastSummary, severity }) => ({ pattern, openCount, lastSummary, severity, systemic: openCount >= 3, score: scoreTopicMatch(`${pattern} ${lastSummary}`, topicLow, tokens) }))
    .filter((g) => g.score > 0).sort((a, b) => b.score - a.score || Number(b.systemic) - Number(a.systemic) || b.openCount - a.openCount);

  let adrFiles = [];
  try { adrFiles = fs.readdirSync(path.join(repoRoot, "docs", "adr")).filter((n) => n.endsWith(".md")).sort(); } catch {}
  for (const f of adrFiles) {
    const raw = readCachedText(path.join(repoRoot, "docs", "adr", f));
    if (!raw) continue;
    const [status, title] = [raw.match(/^\s*status\s*:\s*(.+)$/im)?.[1]?.trim() || "accepted", raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || path.basename(f, ".md")];
    const score = scoreTopicMatch(`${f} ${title} ${status}`, topicLow, tokens);
    if (score > 0) {
      if (/\b(?:superseded|deprecated|obsolete)\b/i.test(status)) { supersededAdrCount++; if (!includeSuperseded) continue; }
      adrs.push({ file: f, status, title, score });
    }
  }
  adrs.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const glLines = (readCachedText(path.join(repoRoot, "GLOSSARY.md")) || "").split(/\r?\n/);
  for (let i = 0; i < glLines.length && glossaryTerms.length < 40; i++) {
    const term = (glLines[i].match(/^\*\*([^*]+)\*\*\s*:?/) || glLines[i].match(/^###?\s+(.+)/))?.[1]?.trim();
    if (!term || /^language$/i.test(term)) continue;
    const avoid = glLines.slice(i + 1, i + 5).map((l) => (l.match(/_Avoid_\s*:\s*(.+)$/i) || l.match(/禁用词\s*[:：]\s*(.+)$/))?.[1]?.trim()).find(Boolean) || null;
    if (scoreTopicMatch(`${term} ${avoid || ""}`, topicLow, tokens) > 0) glossaryTerms.push({ term, ...(avoid ? { avoid } : {}) });
  }

  const transcriptsDir = typeof flags["transcripts-dir"] === "string" && flags["transcripts-dir"].trim() ? path.resolve(flags["transcripts-dir"].trim()) : null;
  return {
    ok: true, repoRoot, topic: topic || null, scope: { days, limit, transcriptsDir, includeSuperseded },
    capsule: { runs: runs.slice(0, 10), decisions: decisions.slice(0, limit), ...related, supersededDecisionCount, openFindings: openFindings.slice(0, limit), adrs: adrs.slice(0, 20), supersededAdrCount, glossaryTerms, transcriptHits: transcriptsDir ? scanScopedTranscripts(transcriptsDir, { topic, cutoffMs, limit }) : [] },
  };
}

function cmdFinding(args) {
  const { flags, positional } = parseCommandFlags("finding", args);
  if (flags.help) return usage();
  const action = String(positional[0] || "list").trim().toLowerCase();
  const repoRoot = path.resolve(typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : process.cwd());
  if (!isDirFast(repoRoot)) failErr({ ok: false, error: `仓库路径不存在：${repoRoot}` });
  const queuePath = path.join(repoRoot, ".agents", "gardening-queue.jsonl");
  const appendEntry = (entry) => {
    const line = `${JSON.stringify(entry)}\n`;
    const hit = findingClustersCache.get(queuePath);
    try { fastAppendFile(queuePath, line); }
    catch (e) { if (e?.code === "ENOENT") { fs.mkdirSync(path.dirname(queuePath), { recursive: true }); fastAppendFile(queuePath, line); } else throw e; }
    if (hit) {
      try { const st = fs.statSync(queuePath, { bigint: true }); applyFindingItem(hit.groups, entry); hit.mtimeNs = st.mtimeNs; hit.size = st.size; }
      catch { findingClustersCache.delete(queuePath); }
    }
  };
  if (action === "add") {
    const summary = redactSensitiveText(stripAnsiAndControl(typeof flags.summary === "string" ? flags.summary : "")).trim();
    if (!flags.pattern || !summary) failInvalidArgs("finding add 缺少 --pattern 或 --summary", "用法：finding add --repo <path> --pattern <slug> --summary <text>");
    const entry = { type: "finding", ts: new Date().toISOString(), pattern: sanitizeSlug(flags.pattern), summary: summary.slice(0, 400), file: typeof flags.file === "string" && flags.file.trim() ? stripAnsiAndControl(flags.file.trim()) : null, severity: String(flags.severity || "P2").toUpperCase() === "P1" ? "P1" : "P2" };
    appendEntry(entry);
    return outJson({ ok: true, queuePath, added: entry });
  }
  if (action === "resolve") {
    if (!flags.pattern) failInvalidArgs("finding resolve 缺少 --pattern", "用法：finding resolve --repo <path> --pattern <slug>");
    const entry = { type: "resolved", ts: new Date().toISOString(), pattern: sanitizeSlug(flags.pattern), note: typeof flags.note === "string" ? redactSensitiveText(stripAnsiAndControl(flags.note)).trim().slice(0, 300) : "resolved" };
    appendEntry(entry);
    return outJson({ ok: true, queuePath, resolved: entry });
  }
  if (action === "list") {
    const clusters = readFindingClusters(repoRoot).filter((g) => flags["include-resolved"] || g.openCount > 0)
      .map(({ pattern, openCount, totalCount, resolvedAt, lastNote, samples }) => ({ pattern, openCount, totalCount, resolvedAt, lastNote, samples, systemic: openCount >= 3 }))
      .sort((a, b) => Number(b.systemic) - Number(a.systemic) || b.openCount - a.openCount || a.pattern.localeCompare(b.pattern));
    return outJson({ ok: true, queuePath, openClusters: clusters.filter((c) => c.openCount > 0).length, systemicCount: clusters.filter((c) => c.systemic).length, clusters });
  }
  failInvalidArgs(`未知 finding 操作 "${action}"`, "支持的操作：add | list | resolve");
}

function resolveRefOrGit(absRepo, ref) {
  const loc = locateGitDirs(absRepo);
  const sha = loc?.gitDir ? fastResolveRef(loc.gitDir, loc.commonDir, ref) : null;
  if (sha === "") throw new Error("REF_NOT_FOUND");
  return sha || execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function cmdWorktreeCreate(args) {
  const { flags, positional } = parseCommandFlags("worktree-create", args);
  if (flags.help) return usage();
  const [repoPath, slug, lane, baseRef] = positional;
  if (!repoPath || !slug || !lane || !baseRef) failInvalidArgs("worktree-create 缺少必填位置参数", "用法：worktree-create <仓库路径> <slug> <lane> <baseRef>");
  const absRepo = path.resolve(repoPath);
  const [cleanSlug, cleanLane, runsRoot] = [sanitizeSlug(slug), sanitizeSlug(lane), getRunsRoot()];
  const targetBusDir = typeof flags.bus === "string" && flags.bus.trim() ? path.resolve(flags.bus.trim()) : path.join(resolveRepoRunDir(runsRoot, absRepo), cleanSlug);
  const delegateId = typeof flags["delegate-id"] === "string" && flags["delegate-id"].trim() ? flags["delegate-id"].trim() : `wt:${cleanSlug}:${cleanLane}`;
  const checkBudgetGate = !flags["ignore-budget"] ? (guardMod || await getGuard()).checkBudgetGate : null;

  try { resolveRefOrGit(absRepo, baseRef); }
  catch { failErr({ ok: false, error: `创建 worktree 失败：基准引用 "${baseRef}" 不存在（0→1 空仓请先执行 init-run --ensure-git 或创建首次 git commit）` }); }

  // 预留名额后立即释放状态锁，避免大仓库创建工作树时堵住其他单元。
  const booking = hasRunState(targetBusDir) ? withRunStateLock(targetBusDir, (state, commit) => {
    requireDispatchable(state, lane);
    if (lane !== cleanLane) requireDispatchable(state, cleanLane);
    if (!checkBudgetGate) return null;
    requireCapacity(targetBusDir, state, delegateId, checkBudgetGate, { source: "worktree-create", lane: cleanLane });
    const reserved = countDelegateDispatch(state, delegateId);
    if (reserved) commit();
    return { reserved, runId: state.runId };
  }) : null;
  let wt;
  try { wt = createOrReuseWorktree({ runsRoot, repoRoot: absRepo, slug: cleanSlug, lane: cleanLane, baseRef, branch: flags.branch, realpathRoot: true }); }
  catch (e) {
    if (booking?.reserved) withRunStateLock(targetBusDir, (state, commit) => {
      if (state.runId === booking.runId && releaseDelegateDispatch(state, delegateId)) commit();
    });
    if (e?.code === "WORKTREE_LOCKED") failErr({ ok: false, error: `拒绝覆盖：目标 worktree 正被活跃子代理锁定：${e.wtPath}` });
    if (e?.code === "WORKTREE_DIRTY") failErr({ ok: false, error: `拒绝覆盖：目标 worktree 存在未保存的数据（${e.unsaved ? `未提交改动 ${e.unsaved.changed.length} 项，被忽略的本地数据 ${e.unsaved.ignored.length} 项` : "无法读取 git 状态"}）：${e.wtPath}` });
    throw e;
  }
  let postBudget = null;
  if (booking) {
    postBudget = checkBudgetGate(targetBusDir);
    appendBusEvent(targetBusDir, { type: "worktree_created", lane: cleanLane, branch: wt.branch || "(detached)", delegateId, delegatesDispatched: postBudget.metrics.delegatesDispatched });
  }
  outJson({ ok: true, repoRoot: absRepo, worktreePath: wt.wtPath, branch: wt.branch || "(detached)", reusedExistingBranch: wt.reusedExistingBranch, flattened: wt.flattened, mountedNodeModules: wt.mountedNodeModules, head: wt.head, ...(postBudget ? { budget: postBudget.metrics, ...(postBudget.warning ? { budgetWarning: postBudget.reason } : {}) } : {}) });
}

function gitAsync(args, { input, maxBuffer = 1024 * 1024, captureStderr = false } = {}) {
  return new Promise((resolve) => {
    const [out, err] = [[], []];
    let [size, failed, settled] = [0, false, false];
    const child = spawn("git", args, { stdio: ["pipe", "pipe", captureStderr ? "pipe" : "ignore"] });
    const finish = (code) => { if (!settled) { settled = true; resolve({ ok: !failed && code === 0, status: failed ? null : code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }); } };
    const collect = (b) => (c) => {
      if (failed) return;
      b.push(c); size += c.length;
      if (size > maxBuffer) { failed = true; try { child.stdout.destroy(); child.stderr?.destroy(); child.kill(); } catch {} finish(null); }
    };
    child.stdout.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    child.on("error", () => { failed = true; finish(null); });
    child.on("close", finish);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function mapWithLimit(items, limit, fn) {
  const res = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) { const i = next++; res[i] = await fn(items[i], i); } }));
  return res;
}

async function isSquashMergedByPatchId(absRepo, baseRef, branchRef, stderrChunks, commonDir = "", baseSha = "", branchSha = "") {
  let mergeBase = commonDir && baseSha && branchSha ? fastMergeBase(commonDir, baseSha, branchSha) : null;
  if (mergeBase === "" || (mergeBase && mergeBase === baseSha)) return false;
  if (!mergeBase) {
    const mb = await gitAsync(["-C", absRepo, "merge-base", baseRef, branchRef]);
    mergeBase = mb.ok ? mb.stdout.trim() : "";
    if (!mergeBase || (baseSha && mergeBase === baseSha)) return false;
  }
  const fastSq = commonDir && baseSha && branchSha ? fastCheckSquashTreeMatch(commonDir, absRepo, mergeBase, baseSha, branchSha) : null;
  if (fastSq !== null) return fastSq;
  const diff = await gitAsync(["-C", absRepo, "diff", "--no-color", `${mergeBase}..${branchRef}`], { maxBuffer: 10 * 1024 * 1024, captureStderr: true });
  if (diff.stderr) stderrChunks.push(diff.stderr);
  if (!diff.ok) return false;
  if (!diff.stdout.trim()) return true;
  const targetPid = (await gitAsync(["patch-id", "--stable"], { input: diff.stdout, captureStderr: true })).stdout.trim().split(/\s+/)[0];
  if (!targetPid) return false;
  const log = await gitAsync(["-C", absRepo, "log", "-p", "--no-color", "--format=commit %H", "-n", "50", `${mergeBase}..${baseRef}`], { maxBuffer: 50 * 1024 * 1024, captureStderr: true });
  if (!log.ok || !log.stdout) return false;
  const patches = await gitAsync(["patch-id", "--stable"], { input: log.stdout, maxBuffer: 10 * 1024 * 1024, captureStderr: true });
  return Boolean(patches.ok && patches.stdout.split(/\r?\n/).some((l) => l.trim().split(/\s+/)[0] === targetPid));
}

const BASE_CANDS = ["origin/HEAD", "origin/main", "origin/master", "main", "master", "HEAD"];

async function detectDefaultBase(absRepo, loc) {
  const shas = loc?.gitDir ? BASE_CANDS.map((r) => fastResolveRef(loc.gitDir, loc.commonDir, r) || "") : await Promise.all(BASE_CANDS.map(async (r) => { const x = await gitAsync(["-C", absRepo, "rev-parse", "--verify", "--quiet", r]); return x.ok ? x.stdout.trim() : ""; }));
  const idx = shas.findIndex(Boolean);
  return { defaultBase: idx >= 0 ? BASE_CANDS[idx] : "HEAD", defaultSha: idx >= 0 ? shas[idx] : "", headSha: shas[BASE_CANDS.length - 1] };
}

async function cmdCleanupWorktrees(args) {
  const { flags, positional } = parseCommandFlags("cleanup-worktrees", args);
  if (flags.help) return usage();
  const absRepo = path.resolve(flags.repo || positional[0] || process.cwd());
  const [pruneSafe, explicitBase, loc] = [Boolean(flags["prune-safe"]), typeof flags.base === "string" && flags.base.trim() ? flags.base.trim() : null, locateGitDirs(absRepo)];
  if (loc?.notGit) failErr(`检查失败：${absRepo} 不是合法的 Git 仓库（fatal: not a git repository）`);
  const basePromise = detectDefaultBase(absRepo, loc);
  let [entries, listErr] = [listWorktreesFast(absRepo), null];
  if (!entries) {
    let porcelain = "";
    try { porcelain = execFileSync("git", ["-C", absRepo, "worktree", "list", "--porcelain"], { encoding: "utf8" }); } catch (e) { listErr = e; }
    if (!listErr) entries = porcelain.trim().split(/(?:\r?\n){2,}/).map((blk, idx) => { const ls = blk.split(/\r?\n/); return { idx, rawWtPath: ls.find((l) => l.startsWith("worktree "))?.slice(9).trim(), head: ls.find((l) => l.startsWith("HEAD "))?.slice(5).trim(), branchRef: ls.find((l) => l.startsWith("branch "))?.slice(7).trim() }; }).filter((e) => e.rawWtPath);
  }
  const { defaultBase, defaultSha, headSha } = await basePromise;
  if (listErr) failErr(`检查失败：${absRepo} 不是合法的 Git 仓库（${listErr.message}）`);

  const baseRefs = explicitBase ? [explicitBase] : [...(headSha && (!defaultSha || headSha !== defaultSha) ? ["HEAD"] : [])];
  if (!explicitBase && !baseRefs.includes(defaultBase)) baseRefs.push(defaultBase);
  const refShaMap = new Map(baseRefs.map((r) => [r, loc?.gitDir ? fastResolveRef(loc.gitDir, loc.commonDir, r) || "" : ""]));

  const probes = await mapWithLimit(entries, 8, async ({ idx, rawWtPath, head, branchRef }) => {
    const [wtPath, branch, stderrChunks] = [path.resolve(rawWtPath), branchRef ? branchRef.replace(/^refs\/heads\//, "") : "(detached)", []];
    const findMerge = async () => {
      if (idx === 0 || !head) return null;
      for (const ref of baseRefs) {
        const bSha = refShaMap.get(ref);
        const fastAnc = loc?.commonDir && bSha ? fastIsAncestor(loc.commonDir, head, bSha) : null;
        if (bSha === head || fastAnc === true || (fastAnc === null && (await gitAsync(["-C", absRepo, "merge-base", "--is-ancestor", head, ref])).ok)) return { mergeMethod: "ancestor", mergedInto: ref };
        if (await isSquashMergedByPatchId(absRepo, ref, branchRef ? branch : head, stderrChunks, loc?.commonDir || "", bSha || "", head)) return { mergeMethod: "squash-patch-id", mergedInto: ref };
      }
      return null;
    };
    const [unsaved, merge] = [listUnsavedWorktreeEntries(wtPath), await findMerge()];
    return { wtPath, branch, unsaved, merge, stderrChunks };
  });

  const [worktrees, pruned] = [[], []];
  entries.forEach(({ idx, head, branchRef }, i) => {
    const { wtPath, branch, unsaved, merge, stderrChunks } = probes[i];
    for (const c of stderrChunks) writeErrRaw(c);
    const [isPrimary, isActiveLocked, isMerged] = [idx === 0, idx !== 0 && isWorktreeActiveLocked(wtPath), Boolean(merge)];
    const statusUnknown = unsaved === null;
    const [dirtyFiles, ignoredFiles] = unsaved ? [unsaved.changed.length, unsaved.ignored.length] : [0, 0];
    const bucket = isPrimary ? "primary" : isActiveLocked ? "active_hold" : dirtyFiles > 0 || ignoredFiles > 0 || statusUnknown ? "keep_dirty" : isMerged ? "safe_to_prune" : !branchRef ? "review_unmerged_detached" : "review_unmerged";
    let prunedNow = false;
    if (pruneSafe && bucket === "safe_to_prune" && removeWorktreeFast(absRepo, wtPath)) {
      try { fs.rmSync(`${wtPath}.zee-lock.json`, { force: true }); } catch {}
      prunedNow = true; pruned.push(wtPath);
    }
    worktrees.push({ path: wtPath, branch, head: head?.slice(0, 10) || null, dirtyFiles, ignoredFiles, ...(statusUnknown ? { statusUnknown: true } : {}), mergedIntoBase: isMerged, mergedInto: merge?.mergedInto ?? null, mergeMethod: merge?.mergeMethod ?? null, activeLocked: isActiveLocked, bucket, pruned: prunedNow });
  });
  if (pruneSafe && !pruneWorktreesFast(absRepo)) try { execFileSync("git", ["-C", absRepo, "worktree", "prune"], { stdio: "ignore" }); } catch {}
  outJson({ ok: true, readOnly: !pruneSafe, repoRoot: absRepo, baseRef: explicitBase || defaultBase, checkedBaseRefs: baseRefs, prunedCount: pruned.length, pruned, worktrees });
}

const HEAVY_SKIP = new Set([".git", "node_modules", ".next", ".nuxt", "dist", "build", ".venv", "__pycache__", "target"]);

function copyLinkSafe(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.symlinkSync(fs.readlinkSync(src), dst, process.platform === "win32" && isDirFast(src) ? "junction" : undefined);
}

function copyTreeSkipHeavy(srcDir, dstDir) {
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (HEAVY_SKIP.has(ent.name)) continue;
    const [src, dst] = [path.join(srcDir, ent.name), path.join(dstDir, ent.name)];
    try {
      if (ent.isSymbolicLink()) copyLinkSafe(src, dst);
      else if (ent.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); copyTreeSkipHeavy(src, dst); }
      else if (ent.isFile()) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
    } catch {}
  }
}

function copyRelFileOrLink(repoRoot, sandboxDir, rel) {
  const [src, dst] = [path.join(repoRoot, rel), path.join(sandboxDir, rel)];
  try {
    const st = fs.lstatSync(src);
    if (st.isFile()) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
    else if (st.isSymbolicLink()) copyLinkSafe(src, dst);
  } catch {}
}

function mountSandboxNm(repoRoot, sandboxDir) {
  const [src, dst] = [path.join(repoRoot, "node_modules"), path.join(sandboxDir, "node_modules")];
  if (!isDirFast(src)) return false;
  try { fs.lstatSync(dst); return false; } catch {}
  try { fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir"); return true; } catch { return false; }
}

function parseNameStatusZ(raw, splitCopyRename = true) {
  const [entries, parts] = [[], String(raw || "").split("\0")];
  for (let i = 0; i < parts.length; i++) {
    const c = parts[i];
    if (!c) continue;
    if (c.startsWith("R") || c.startsWith("C")) {
      const [o, n] = [parts[i + 1] || "", parts[i + 2] || ""]; i += 2;
      if (splitCopyRename) {
        if (o) entries.push({ status: c[0], file: o.replace(/\\/g, "/") });
        if (n) entries.push({ status: c[0], file: n.replace(/\\/g, "/") });
      } else entries.push({ status: c[0], oldFile: o, file: n });
    } else {
      const f = parts[++i] || "";
      if (f) entries.push({ status: c[0], file: splitCopyRename ? f.replace(/\\/g, "/") : f });
    }
  }
  return entries;
}

function cmdSandboxExport(args) {
  const { flags, positional } = parseCommandFlags("sandbox-export", args);
  if (flags.help) return usage();
  const repoRoot = path.resolve(flags.repo || positional[0] || process.cwd());
  if (!fs.existsSync(repoRoot)) failErr({ ok: false, error: `目标目录不存在：${repoRoot}` });
  const [workingTree, mountNm] = [Boolean(flags["working-tree"]), Boolean(flags["mount-node-modules"])];
  const rawP = typeof flags.prefix === "string" ? flags.prefix.trim().toLowerCase() : "mut";
  const prefix = ["rev", "mut", "probe", "sim", "retro", "verify"].includes(rawP) ? rawP : "mut";

  const loc = locateGitDirs(repoRoot);
  let gitDir = loc?.gitDir || "";
  if (!gitDir && !loc?.notGit) try { const g = execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); if (g) gitDir = path.resolve(repoRoot, g); } catch {}
  if (!gitDir && !workingTree) failErr({ ok: false, error: `${repoRoot} 不是合法的 Git 仓库（非 Git 目录请附加 --working-tree）` });

  const targetRef = workingTree ? "HEAD" : (typeof flags.sha === "string" && flags.sha.trim() ? flags.sha.trim() : "HEAD");
  let resolvedSha = null;
  if (gitDir) {
    try { resolvedSha = resolveRefOrGit(repoRoot, targetRef) || null; }
    catch { if (!workingTree) failErr({ ok: false, error: `无法解析提交引用：${targetRef}` }); }
  }

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `zee-${prefix}-`));
  try {
    let done = false;
    if (!gitDir) { copyTreeSkipHeavy(repoRoot, sandboxDir); done = true; }
    else if (!workingTree && resolvedSha && loc?.commonDir) done = fastExportCommitTree(loc.commonDir, repoRoot, sandboxDir, resolvedSha);
    else if (workingTree && loc?.commonDir) {
      const fast = fastGitStatus(repoRoot, { untrackedAll: true, forceShowUntracked: true });
      if (fast?.isGitRepo && fast.headTree) {
        let allCopied = true;
        for (const [rel, info] of fast.headTree.entries()) {
          const dEntry = fast.entries.find((e) => e.file === rel);
          if (dEntry && (dEntry.statusCode[0] === "D" || dEntry.statusCode[1] === "D")) continue;
          if (!dEntry || fs.existsSync(path.join(repoRoot, rel))) { copyRelFileOrLink(repoRoot, sandboxDir, rel); continue; }
          const obj = fastReadLooseObject(loc.commonDir, info.sha);
          if (!obj) { allCopied = false; break; }
          const dst = path.join(sandboxDir, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.writeFileSync(dst, obj.body);
        }
        if (allCopied) {
          for (const e of fast.entries) if (e.statusCode[0] !== "D" && e.statusCode[1] !== "D" && !(mountNm && (e.file === "node_modules" || e.file.startsWith("node_modules/")))) copyRelFileOrLink(repoRoot, sandboxDir, e.file);
          done = true;
        } else { fs.rmSync(sandboxDir, { recursive: true, force: true }); fs.mkdirSync(sandboxDir, { recursive: true }); }
      }
    }
    if (!done) {
      if (resolvedSha && execFileSync("git", ["-C", repoRoot, "ls-tree", "--name-only", targetRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()) {
        const tmpIdx = path.join(os.tmpdir(), `zee-idx-${process.pid}-${Date.now()}`);
        try { execFileSync("git", ["-c", "core.autocrlf=false", `--git-dir=${gitDir}`, `--work-tree=${sandboxDir}`, "checkout", "-f", targetRef, "--", "."], { env: { ...process.env, GIT_INDEX_FILE: tmpIdx }, stdio: ["ignore", "pipe", "pipe"] }); }
        finally { fs.rmSync(tmpIdx, { force: true }); }
      }
      if (workingTree) {
        if (resolvedSha) for (const ent of parseNameStatusZ(execFileSync("git", ["-C", repoRoot, "diff", "--name-status", "-z", "HEAD"], { encoding: "utf8" }), false)) {
          if (ent.status === "R" && ent.oldFile) fs.rmSync(path.join(sandboxDir, ent.oldFile), { recursive: true, force: true });
          if (ent.status === "D") fs.rmSync(path.join(sandboxDir, ent.file), { recursive: true, force: true }); else if (ent.file) copyRelFileOrLink(repoRoot, sandboxDir, ent.file);
        } else for (const rel of execFileSync("git", ["-C", repoRoot, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)) copyRelFileOrLink(repoRoot, sandboxDir, rel);
        for (const rel of execFileSync("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)) {
          if (!(mountNm && /^node_modules(?:[\\/]|$)/.test(rel))) copyRelFileOrLink(repoRoot, sandboxDir, rel);
        }
      }
    }
    const mountedNodeModules = mountNm ? mountSandboxNm(repoRoot, sandboxDir) : false;
    fs.writeFileSync(path.join(sandboxDir, SANDBOX_MARKER_FILE), `${JSON.stringify({ createdBy: "zee-sandbox-export", repoRoot, createdAt: new Date().toISOString() })}\n`, "utf8");
    outJson({ ok: true, sandboxDir, mode: workingTree ? "working-tree" : "sha", ...(!gitDir ? { nonGit: true } : {}), ref: workingTree ? "WORKING_TREE" : targetRef, sha: resolvedSha, mountedNodeModules });
  } catch (e) { unmountNodeModulesLink(sandboxDir); fs.rmSync(sandboxDir, { recursive: true, force: true }); failErr({ ok: false, error: `sandbox-export 失败：${e.message}` }); }
}

async function cmdSandboxClean(args) {
  const { flags, positional } = parseCommandFlags("sandbox-clean", args);
  if (flags.help) return usage();
  const { isAllowedZeeTmpPath } = guardMod || await getGuard();
  const rawDir = flags.dir || positional[0];
  if (!rawDir) failErr({ ok: false, error: "用法：sandbox-clean <sandboxDir>" });
  const sandboxDir = path.resolve(rawDir);
  const hasMarker = isFileFast(path.join(sandboxDir, SANDBOX_MARKER_FILE));
  if (!isAllowedZeeTmpPath(sandboxDir, "") || !/^zee-(?:mut|rev|probe|sim|retro|verify)-[a-z0-9][a-z0-9_.-]*$/i.test(path.basename(sandboxDir)) || fs.existsSync(path.join(sandboxDir, ".git")) || (!hasMarker && fs.existsSync(path.join(sandboxDir, ".agents", "zee.project.json")))) {
    failErr({ ok: false, error: `拒绝清理非法的沙盒目录 "${sandboxDir}"` });
  }
  const relCwd = path.relative(sandboxDir, process.cwd());
  if (relCwd === "" || (!relCwd.startsWith("..") && !path.isAbsolute(relCwd))) try { process.chdir(os.tmpdir()); } catch {}
  unmountNodeModulesLink(sandboxDir);
  fs.rmSync(sandboxDir, { recursive: true, force: true });
  outJson({ ok: true, removed: true, sandboxDir });
}

function isPureTestFilePath(rawRel) {
  const p = String(rawRel || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p) return false;
  if (/(?:^|\/)(?:tests?|__tests__)\//i.test(p)) return true;
  const b = path.posix.basename(p);
  return /\.(?:test|spec)\.[^/]+$/i.test(b) || /_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs)$/i.test(b) || /^test_[^/]+\.py$/i.test(b);
}

const LOCKFILES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock"]);
const GATE_SCRIPTS = ["test", "lint", "typecheck", "type-check", "verify"];
const SUPPRESS_PATS = [
  ["@ts-ignore", /@ts-ignore\b/], ["@ts-nocheck", /@ts-nocheck\b/], ["@ts-expect-error", /@ts-expect-error\b/],
  ["as any", /\bas\s+any\b/], ["eslint-disable", /\beslint-disable(?:-next-line|-line)?\b/], ["biome-ignore", /\bbiome-ignore\b/],
  ["# noqa", /#\s*noqa\b/i], ["# type: ignore", /#\s*type:\s*ignore\b/i], ["#[allow(...)]", /#\[allow\(/], ["//nolint", /\/\/\s*nolint\b/],
  ["test.only", /\b(?:describe|it|test)\.only\s*\(/, true], ["test.skip", /\b(?:describe|it|test)\.skip\s*\(/, true],
  ["xit", /\b(?:xit|xdescribe|xtest)\s*\(/, true], ["@pytest.mark.skip", /@pytest\.mark\.skip(?:if)?\b/, true],
  ["#[ignore]", /#\[ignore(?:\s*\([^)]*\))?\]/, true], ["t.Skip", /\bt\.Skip(?:Now|f)?\s*\(/, true],
];
const SECRET_PATS = [
  ["private_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
  ["api_key_prefix", /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/],
  ["hardcoded_secret_assign", /(?:password|secret|api_?key|access_?token|private_?key)\s*[:=]\s*["'](?!\[REDACTED\]|<REDACTED>|changeme|dummy|placeholder|test|example|\*{3,})[^\s"']{10,}["']/i],
];

function walkNonGitFiles(rootDir, curDir = rootDir, out = []) {
  for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (HEAVY_SKIP.has(ent.name)) continue;
    const full = path.join(curDir, ent.name);
    if (ent.isDirectory()) walkNonGitFiles(rootDir, full, out);
    else if (ent.isFile()) out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
  }
  return out;
}

function probeGitHead(repo) {
  const loc = locateGitDirs(repo);
  if (loc?.notGit) return { isGitRepo: false, hasHeadCommit: false };
  if (loc?.gitDir) {
    const sha = fastResolveRef(loc.gitDir, loc.commonDir, "HEAD");
    if (sha !== null) return { isGitRepo: true, hasHeadCommit: sha.length === 40 };
  }
  const res = spawnSync("git", ["-C", repo, "rev-parse", "--git-dir", "--verify", "--quiet", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return { isGitRepo: res.status === 0 || (res.status === 1 && String(res.stdout || "").trim() !== ""), hasHeadCommit: res.status === 0 };
}

async function gitOutputsInOrder(repo, calls) {
  const settled = await Promise.all(calls.map(({ args, maxBuffer }) => new Promise((r) => execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: maxBuffer ?? 1024 * 1024 }, (error, stdout, stderr) => r({ error, stdout, stderr })))));
  return settled.map((r) => { if (r.stderr) writeErrRaw(r.stderr); if (r.error) throw r.error; return r.stdout; });
}

async function cmdGateTamperDiff(args) {
  const { flags, positional } = parseCommandFlags("gate-tamper-diff", args);
  if (flags.help) return usage();
  const { isProtectedGateOrRiskPath } = guardMod || await getGuard();
  const repoRoot = path.resolve(flags.repo || positional[0] || process.cwd());
  if (!fs.existsSync(repoRoot)) failErr({ ok: false, error: `目录不存在：${repoRoot}` });

  const [suppressionsAdded, testGamingAdded, secretsAdded, encodingIssues, gateRuleHits, packageScriptsTouched, unlockedDependencies] = [[], [], [], [], [], [], []];
  const [seenIssues, seenGates] = [new Set(), new Set()];
  const addGateHit = (file, ruleId) => { const k = `${file}:${ruleId}`; if (!seenGates.has(k)) { seenGates.add(k); gateRuleHits.push({ file, ruleId }); } };
  const pushIssue = (list, key, item) => { if (seenIssues.has(key)) return false; seenIssues.add(key); list.push(item); return true; };

  const scanAddedLine = (file, line, lineNumber = 1) => {
    const [cf, trim] = [file.replace(/\\/g, "/"), line.trim()];
    if (!/\.md$/i.test(cf)) {
      for (const [name, re, gaming] of SUPPRESS_PATS) if (re.test(line)) {
        const it = { file: cf, lineNumber, pattern: name, ruleId: gaming ? `test-gaming:${name}` : `suppression:${name}`, line: trim.slice(0, 200) };
        if (pushIssue(suppressionsAdded, `sup:${cf}:${lineNumber}:${name}:${trim.slice(0, 80)}`, it) && gaming) testGamingAdded.push(it);
      }
    }
    if (!/<REDACTED>|\[REDACTED\]/.test(line)) {
      for (const [name, re] of SECRET_PATS) if (re.test(line)) pushIssue(secretsAdded, `sec:${cf}:${lineNumber}:${name}`, { file: cf, lineNumber, pattern: name, ruleId: `secret:${name}`, line: "<REDACTED>" });
    }
    if (line.includes("\uFFFD")) pushIssue(encodingIssues, `enc:${cf}:${lineNumber}:${trim.slice(0, 80)}`, { file: cf, lineNumber, pattern: "utf8_replacement_char", ruleId: "encoding:utf8_replacement_char", line: trim.slice(0, 200) });
  };
  const scanTextFile = (rel) => {
    try {
      const abs = path.join(repoRoot, rel);
      const st = fs.statSync(abs);
      if (st.isFile() && st.size <= 512 * 1024) { const txt = fs.readFileSync(abs, "utf8"); if (!txt.includes("\0")) txt.split(/\r?\n/).forEach((l, idx) => scanAddedLine(rel, l, idx + 1)); }
    } catch {}
  };

  const [hasBase, hasHead] = [typeof flags.base === "string" && flags.base.trim().length > 0, typeof flags.head === "string" && flags.head.trim().length > 0];
  const useWorkingTree = Boolean(flags["working-tree"]) || (!hasBase && !hasHead);
  const fast = useWorkingTree ? fastGitStatus(repoRoot, { untrackedAll: true }) : null;
  const { isGitRepo, hasHeadCommit: headResolved } = fast ? { isGitRepo: fast.isGitRepo, hasHeadCommit: fast.hasHeadCommit } : probeGitHead(repoRoot);
  const emitResult = (gateFilesTouched, testFilesAdded, extra = {}) => {
    const requiresCountersign = Boolean(gateFilesTouched.length || suppressionsAdded.length || testGamingAdded.length || packageScriptsTouched.length || unlockedDependencies.length || secretsAdded.length || encodingIssues.length);
    if (!extra.nonGit && typeof flags.bus === "string" && flags.bus.trim()) appendBusEvent(flags.bus.trim(), { type: "gate_tamper_diff", mode: useWorkingTree ? "working-tree" : "range", requiresCountersign, gateFilesCount: gateFilesTouched.length, suppressionsCount: suppressionsAdded.length });
    outJson({ ok: true, ...extra, repoRoot, mode: useWorkingTree ? "working-tree" : "range", gateFilesTouched, gateRuleHits, testFilesAdded, suppressionsAdded, testGamingAdded, packageScriptsTouched, unlockedDependencies, secretsAdded, encodingIssues, requiresCountersign });
  };

  if (!isGitRepo) {
    const [gateFilesTouched, testFilesAdded] = [[], []];
    for (const rel of walkNonGitFiles(repoRoot)) {
      const g = isProtectedGateOrRiskPath(rel, repoRoot);
      if (g?.protected) { gateFilesTouched.push(rel); addGateHit(rel, g.ruleId); }
      else if (isPureTestFilePath(rel)) testFilesAdded.push(rel);
      scanTextFile(rel);
    }
    return emitResult(gateFilesTouched.sort(), testFilesAdded.sort(), { nonGit: true });
  }

  const [gateSet, testSet, changedMap] = [new Set(), new Set(), new Map()];
  const classify = (file, status) => {
    const norm = file.replace(/\\/g, "/");
    changedMap.set(norm, status);
    const g = isProtectedGateOrRiskPath(norm, repoRoot);
    if (g?.protected) { gateSet.add(norm); addGateHit(norm, g.ruleId); }
    else if (isPureTestFilePath(norm)) {
      if (status === "A" || status === "?") { if (!gateSet.has(norm)) testSet.add(norm); }
      else { testSet.delete(norm); gateSet.add(norm); addGateHit(norm, "gate:existing-test-modified"); }
    }
  };

  let [compareBaseRef, compareHeadRef, fastHandled] = [null, null, false];
  const loc = fast?.commonDir ? fast : locateGitDirs(repoRoot);
  if (useWorkingTree && fast?.isGitRepo && fast.headTree) {
    compareBaseRef = headResolved ? "HEAD" : null;
    const ops = [];
    fastHandled = true;
    for (const e of fast.entries) {
      if (e.statusCode === "??") { ops.push({ file: e.file, status: "?", fullScan: true }); continue; }
      const [h, abs] = [fast.headTree.get(e.file), path.join(repoRoot, e.file)];
      let stDisk = null;
      try { stDisk = fs.lstatSync(abs); } catch {}
      if (!h && !stDisk) continue;
      if (!h || !stDisk) { ops.push({ file: e.file, status: !h ? "A" : "D", fullScan: !h }); continue; }
      const oldObj = fastReadLooseObject(fast.commonDir, h.sha);
      if (!oldObj) { fastHandled = false; break; }
      if (!stDisk.isFile()) { ops.push({ file: e.file, status: "M" }); continue; }
      let newBuf;
      try { newBuf = fs.readFileSync(abs); } catch { fastHandled = false; break; }
      if (Buffer.compare(oldObj.body, newBuf) === 0) continue;
      const added = !oldObj.body.includes(0) && !newBuf.includes(0) ? diffAddedLinesPure(oldObj.body.toString("utf8"), newBuf.toString("utf8")) : [];
      if (added === null) { fastHandled = false; break; }
      ops.push({ file: e.file, status: "M", added });
    }
    if (fastHandled) for (const op of ops) { classify(op.file, op.status); if (op.fullScan) scanTextFile(op.file); else op.added?.forEach((a) => scanAddedLine(op.file, a.line, a.lineNumber)); }
  } else if (!useWorkingTree && loc?.commonDir) {
    compareBaseRef = hasBase ? flags.base.trim() : `${flags.head.trim()}~1`;
    compareHeadRef = hasHead ? flags.head.trim() : "HEAD";
    const [bSha, hSha] = [fastResolveRef(loc.gitDir, loc.commonDir, compareBaseRef), fastResolveRef(loc.gitDir, loc.commonDir, compareHeadRef)];
    if (!hasBase && hasHead && bSha === "") compareBaseRef = null;
    const [bTree, hTree] = [bSha ? fastReadHeadTree(loc.commonDir, bSha) : (!hasBase && hasHead && bSha === "" ? new Map() : null), hSha ? fastReadHeadTree(loc.commonDir, hSha) : null];
    if (bTree && hTree) {
      const ops = [];
      fastHandled = true;
      for (const rel of [...new Set([...bTree.keys(), ...hTree.keys()])].sort()) {
        const [b, h] = [bTree.get(rel), hTree.get(rel)];
        if (b?.sha === h?.sha && b?.mode === h?.mode) continue;
        if (!h) { ops.push({ file: rel, status: "D" }); continue; }
        const hObj = fastReadLooseObject(loc.commonDir, h.sha);
        const bObj = b ? fastReadLooseObject(loc.commonDir, b.sha) : { body: Buffer.alloc(0) };
        if (!hObj || !bObj) { fastHandled = false; break; }
        const added = !bObj.body.includes(0) && !hObj.body.includes(0) ? diffAddedLinesPure(b ? bObj.body.toString("utf8") : "", hObj.body.toString("utf8")) : [];
        if (added === null) { fastHandled = false; break; }
        ops.push({ file: rel, status: b ? "M" : "A", added });
      }
      if (fastHandled) for (const op of ops) { classify(op.file, op.status); op.added?.forEach((a) => scanAddedLine(op.file, a.line, a.lineNumber)); }
    }
  }
  if (!fastHandled) {
    const [q, big] = [["-c", "core.quotepath=false"], 20 * 1024 * 1024];
    if (useWorkingTree) {
      const calls = headResolved ? [{ args: [...q, "diff", "--name-status", "-z", "HEAD"] }, { args: [...q, "diff", "-U0", "HEAD"], maxBuffer: big }]
        : [{ args: [...q, "diff", "--name-status", "-z", "--cached"] }, { args: [...q, "diff", "-U0", "--cached"], maxBuffer: big }, { args: [...q, "diff", "--name-status", "-z"] }, { args: [...q, "diff", "-U0"], maxBuffer: big }];
      if (headResolved) compareBaseRef = "HEAD";
      const outs = await gitOutputsInOrder(repoRoot, [...calls, { args: [...q, "ls-files", "--others", "--exclude-standard", "-z"] }]);
      for (let i = 0; i < outs.length - 1; i += 2) { parseNameStatusZ(outs[i]).forEach((x) => classify(x.file, i === 2 && x.status !== "A" ? "M" : x.status)); parseUnifiedDiffHunks(outs[i + 1], scanAddedLine); }
      for (const rel of outs.at(-1).split("\0").filter(Boolean)) { classify(rel, "?"); scanTextFile(rel); }
    } else {
      compareBaseRef = hasBase ? flags.base.trim() : `${flags.head.trim()}~1`;
      compareHeadRef = hasHead ? flags.head.trim() : "HEAD";
      let rootShow = false;
      if (!hasBase && hasHead) try { execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", compareBaseRef], { stdio: ["ignore", "pipe", "ignore"] }); } catch { rootShow = true; compareBaseRef = null; }
      const [sub, spec] = rootShow ? [["show", "--format="], flags.head.trim()] : [["diff"], `${compareBaseRef}..${compareHeadRef}`];
      parseNameStatusZ(execFileSync("git", ["-C", repoRoot, ...q, ...sub, "--name-status", "-z", spec], { encoding: "utf8" })).forEach((x) => classify(x.file, x.status));
      parseUnifiedDiffHunks(execFileSync("git", ["-C", repoRoot, ...q, ...sub, "-U0", spec], { encoding: "utf8", maxBuffer: big }), scanAddedLine);
    }
  }

  const readGitJson = (ref, rel) => {
    if (!ref) return null;
    if (loc?.commonDir) {
      const sha = ref === "HEAD" && fast?.headTree ? fast.headTree.get(rel)?.sha : fastReadHeadTree(loc.commonDir, fastResolveRef(loc.gitDir, loc.commonDir, ref) || "")?.get(rel)?.sha;
      const obj = sha ? fastReadLooseObject(loc.commonDir, sha) : null;
      if (obj) try { return JSON.parse(obj.body.toString("utf8")); } catch { return null; }
    }
    try { return JSON.parse(execFileSync("git", ["-C", repoRoot, "show", `${ref}:${rel}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch { return null; }
  };

  const anyLockChanged = [...changedMap.keys()].some((f) => LOCKFILES.has(path.posix.basename(f)));
  for (const [cf, sc] of changedMap.entries()) {
    if (path.posix.basename(cf) !== "package.json" || sc === "D") continue;
    const oldPkg = compareBaseRef ? readGitJson(compareBaseRef, cf) : null;
    const newPkg = useWorkingTree ? (() => { try { return JSON.parse(fs.readFileSync(path.join(repoRoot, cf), "utf8")); } catch { return null; } })() : readGitJson(compareHeadRef, cf);
    if (!newPkg || typeof newPkg !== "object") continue;

    const [os2, ns2] = [oldPkg?.scripts && typeof oldPkg.scripts === "object" ? oldPkg.scripts : {}, newPkg.scripts && typeof newPkg.scripts === "object" ? newPkg.scripts : {}];
    for (const sk of GATE_SCRIPTS) {
      if (oldPkg) {
        const [bv, av] = [os2[sk] ?? null, ns2[sk] ?? null];
        if (bv !== av) { gateSet.add(cf); addGateHit(cf, `gate:package-script:${sk}`); packageScriptsTouched.push({ file: cf, script: sk, before: bv, after: av, ruleId: `gate:package-script:${sk}` }); }
      } else {
        const av = typeof ns2[sk] === "string" ? ns2[sk].trim() : "";
        if (av && /^(?:true|exit\s+0|echo\b.*)$/i.test(av)) { gateSet.add(cf); addGateHit(cf, `gate:fake-package-script:${sk}`); packageScriptsTouched.push({ file: cf, script: sk, before: null, after: av, ruleId: `gate:fake-package-script:${sk}` }); }
      }
    }
    const oldDeps = { ...(oldPkg?.dependencies || {}), ...(oldPkg?.devDependencies || {}), ...(oldPkg?.optionalDependencies || {}) };
    const newDeps = { ...(newPkg.dependencies || {}), ...(newPkg.devDependencies || {}), ...(newPkg.optionalDependencies || {}) };
    const added = Object.keys(newDeps).filter((d) => !(d in oldDeps));
    if (added.length && !anyLockChanged) {
      const pd = path.posix.dirname(cf);
      const hasLock = (pd && pd !== "." ? [path.join(repoRoot, pd), repoRoot] : [repoRoot]).some((d) => [...LOCKFILES].some((lf) => isFileFast(path.join(d, lf))));
      if (oldPkg || hasLock || !useWorkingTree) unlockedDependencies.push({ file: cf, packages: added, ruleId: "gate:unlocked-dependency" });
    }
  }
  emitResult([...gateSet].sort(), [...testSet].sort());
}

function normalizeModelForAgy(modelHint, effort, surface, explicitSpec) {
  if (surface !== "swarm") return "inherit";
  if (typeof explicitSpec?.swarmModel === "string" && explicitSpec.swarmModel.trim()) return explicitSpec.swarmModel.trim();
  const [low, eff] = [String(modelHint || "").trim().toLowerCase(), effort && effort !== "max" ? effort : "high"];
  if (low && /-(low|medium|high|xhigh)$/.test(low)) return low;
  if (low.includes("argon") || low.includes("carbon")) return `${low}-${eff === "xhigh" ? "high" : eff}`;
  return low && low !== "inherit" && low !== "auto" ? `${low}-${eff}` : "inherit";
}

function getHarnessSection(cfg, harness) {
  if (!cfg?.harnesses || typeof cfg.harnesses !== "object") return null;
  for (const k of getHarnessKeys(harness)) if (cfg.harnesses[k] && typeof cfg.harnesses[k] === "object") return { key: k, section: cfg.harnesses[k] };
  return null;
}

const hasBindings = (s) => Boolean(s?.bindings && typeof s.bindings === "object" && Object.keys(s.bindings).length > 0);
const dispHarness = (raw) => { const n = normalizeHarnessName(raw); return n === "antigravity" ? "agy" : n; };

function listConfiguredHarnesses(cfg) {
  const out = new Set();
  if (cfg?.harnesses && typeof cfg.harnesses === "object") for (const [k, v] of Object.entries(cfg.harnesses)) if (v && typeof v === "object" && v.slots && typeof v.slots === "object" && Object.keys(v.slots).length) out.add(dispHarness(k));
  if (cfg?.slots && typeof cfg.slots === "object") for (const s of Object.values(cfg.slots)) { const b = (s?.prefer || s)?.bindings; if (b && typeof b === "object") Object.keys(b).forEach((k) => out.add(dispHarness(k))); }
  return [...out].sort();
}

function getSlotFromConfig(cfg, rawRole, harness, mapRoleToSlotName) {
  const [r, mapped] = [String(rawRole || "workhorse").trim().toLowerCase(), mapRoleToSlotName(rawRole)];
  const hs = harness ? getHarnessSection(cfg, harness) : null;
  if (hs?.section?.slots?.[mapped]) return { slotName: mapped, slot: hs.section.slots[mapped], source: "harnesses", harnessSectionKey: hs.key };
  if (cfg?.slots?.[mapped]) {
    const pref = cfg.slots[mapped]?.prefer || cfg.slots[mapped];
    if (harness && hasBindings(pref) && !getHarnessKeys(harness).some((k) => Boolean(pref.bindings[k]))) return { slotName: mapped, slot: null, missingForHarness: true, source: "slots" };
    return { slotName: mapped, slot: cfg.slots[mapped], source: "slots" };
  }
  const roles = cfg?.roles || {};
  const rev0 = Array.isArray(roles.reviewers) ? roles.reviewers[0] : null;
  const v2Map = {
    scout: ["scout", roles.scout], fast: ["scout", roles.scout], architect: ["architect.primary", roles.architect?.primary], "architect.primary": ["architect.primary", roles.architect?.primary],
    ui: ["ui.standard", roles.ui?.standard], "ui.standard": ["ui.standard", roles.ui?.standard], "ui.heavy": ["ui.heavy", roles.ui?.heavy],
    coder: ["coder.standard", roles.coder?.standard], "coder.standard": ["coder.standard", roles.coder?.standard], workhorse: ["coder.standard", roles.coder?.standard], "coder.heavy": ["coder.heavy", roles.coder?.heavy],
    verifier: ["verifier", roles.verifier], reviewer: ["reviewer.0", rev0], "reviewer.0": ["reviewer.0", rev0], adversary: ["reviewer.0", rev0],
  };
  if (r === "judge") return { slotName: "judge", slot: (Array.isArray(roles.judge) ? roles.judge[0] || null : roles.judge) || rev0, source: "roles" };
  if (v2Map[r]) return { slotName: v2Map[r][0], slot: v2Map[r][1], source: "roles" };
  if (r.startsWith("reviewer.")) return { slotName: r, slot: Array.isArray(roles.reviewers) ? roles.reviewers[Number(r.split(".")[1])] || null : null, source: "roles" };
  if (!hs && !cfg?.slots && !cfg?.roles && cfg?.harnesses && Object.keys(cfg.harnesses).length) return { slotName: mapped, slot: null, missingForHarness: true, source: "harnesses" };
  return { slotName: r, slot: null };
}

function extractBindingPair(spec, harness) {
  if (!spec || typeof spec !== "object") return null;
  for (const k of getHarnessKeys(harness)) if (spec.bindings?.[k] && typeof spec.bindings[k] === "object") return { ...spec.bindings[k] };
  if (hasBindings(spec) || !(spec.providerInstanceId || spec.model || spec.swarmModel)) return null;
  const out = {};
  for (const k of ["providerInstanceId", "model", "swarmModel", "family"]) if (spec[k]) out[k] = spec[k];
  if (spec.options && typeof spec.options === "object") out.options = spec.options;
  return out;
}

const MODELS_CATALOG_PATH = path.join(SOURCE_SKILLS_DIR, "zee", "models.json");
const PARENT_ALIASES = new Set(["inherit-parent", "auto", "inherit"]);
let cachedCatalog = null;
const loadModelsCatalog = () => {
  if (cachedCatalog) return cachedCatalog;
  try { return (cachedCatalog = JSON.parse(fs.readFileSync(MODELS_CATALOG_PATH, "utf8"))); }
  catch (e) { throw new Error(`无法读取模型梯队目录 ${MODELS_CATALOG_PATH}：${e.message}`); }
};

const isParentAlias = (v) => PARENT_ALIASES.has(String(v || "").trim().toLowerCase());
const extractSlotRawModel = (p) => (p && typeof p === "object" ? p.model || p.modelHint || p.swarmModel || "" : "");
const enforceEffortFloor = (e) => { const l = String(e || "medium").trim().toLowerCase(); return !l || ["low", "minimal", "off", "none"].includes(l) ? "medium" : l; };

function enforceOptionsEffortFloor(opts) {
  if (!opts || typeof opts !== "object") return undefined;
  const out = { ...opts };
  for (const k of ["thought_level", "reasoningEffort", "effort", "thinking"]) if (typeof out[k] === "string" && out[k].trim()) out[k] = enforceEffortFloor(out[k]);
  return out;
}

function storeBrief(base, text, digest) {
  const primary = base + ".md", versioned = base + "@" + digest.slice(0, 16) + ".md";
  const expected = text.replace(/\r\n/g, "\n");
  const read = (file) => {
    try { return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n"); }
    catch (e) { if (e?.code !== "ENOENT") throw e; return null; }
  };
  // 已发布的简报不再改写。只有第一次落盘、中文编号撞名或重新派发不同内容时才加锁。
  if (read(primary) === expected) return primary;
  return withFileLock(primary, () => {
    for (const file of [primary, versioned]) {
      const saved = read(file);
      if (saved === expected) return file;
      if (saved === null) { atomicWriteText(file, text); return file; }
    }
    throw new Error("同名简报与历史内容不符，已保留原文件，请核对 " + primary);
  });
}

function prepareBrief({ targetBusDir, state, role, repoRoot, unitId, authorFamily, reviewerFamily, singleFamilyDegraded, assembleRoleBrief }) {
  if (!targetBusDir) return null;
  const st = state || readRunState(targetBusDir);
  if (!st && !isDirFast(targetBusDir)) return null;
  const unit = unitId && Array.isArray(st?.units) ? st.units.find((u) => u && String(u.id) === String(unitId)) || null : null;
  const { text, expectedReturn, loadedFiles, planIncluded, briefDigest } = assembleRoleBrief({ role, repoRoot: repoRoot || st?.repoRoot || undefined, busDir: targetBusDir, unit, authorFamily, reviewerFamily, singleFamilyDegraded });
  const base = path.join(targetBusDir, "artifacts", `role-brief-${sanitizeSlug(role)}${unitId ? `-${sanitizeSlug(unitId)}` : ""}`);
  const briefFile = storeBrief(base, text + "\n", briefDigest);
  const repair = !unitDone(unit) && unitStatus(unit) !== "blocked" && currentRepair(unit, repoRoot || st?.repoRoot);
  return { briefFile, expectedReturn, loadedFiles, planIncluded, briefDigest, ...(repair ? { repair } : {}), ...(unitId ? { unitMatched: Boolean(unit) } : {}) };
}

async function cmdResolveModel(args) {
  const { flags } = parseCommandFlags("resolve-model", args);
  if (flags.help) return usage();
  const [{ assembleRoleBrief, checkBudgetGate, extractModelFamily }, { getModelCooldown, mapRoleToSlotName, readProviderHealth }, { readZeeConfigCached, resolveZeeConfigPath }] = [guardMod || await getGuard(), healthMod || await getHealth(), cfgMod || await getCfg()];
  const harness = normalizeHarnessName(flags.harness || detectActiveHarness());
  const surface = String(flags.surface || (harness === "t3" ? "delegate_task" : harness === "antigravity" ? "invoke_subagent" : harness === "pi" ? "zee_subagent" : "native")).toLowerCase();
  const [role, configPath, allowStandalone, isDry, ignoreBudget] = [String(flags.role || "workhorse").toLowerCase(), resolveZeeConfigPath(flags.config), Boolean(flags["allow-standalone"]), Boolean(flags.dry), Boolean(flags["ignore-budget"])];
  const [delegateId, explicitRepo, unitId, authorFamilyRaw] = [typeof flags["delegate-id"] === "string" ? flags["delegate-id"].trim() : "", typeof flags.repo === "string" && flags.repo.trim() ? path.resolve(flags.repo.trim()) : "", typeof flags.unit === "string" ? flags.unit.trim() : "", typeof flags["author-family"] === "string" ? flags["author-family"].trim() : ""];
  const targetSlotName = mapRoleToSlotName(role);

  let targetBusDir = typeof flags.bus === "string" && flags.bus.trim() ? path.resolve(flags.bus.trim()) : null;
  if (!targetBusDir && explicitRepo) {
    const ar = findActiveRunsForRepo(explicitRepo);
    targetBusDir = (ar.find((r) => ["running", "in_progress"].includes(String(r.state?.status || "").toLowerCase())) || ar[0])?.busDir || null;
  }
  const busState = targetBusDir ? readRunState(targetBusDir) : null;
  const charge = busState && !isDry && !ignoreBudget;
  const checkCapacity = (state) => {
    requireDispatchable(state, unitId);
    if (charge) requireCapacity(targetBusDir, state, delegateId, checkBudgetGate, { source: "resolve-model", role, harness });
  };
  checkCapacity(busState);
  const standaloneObj = () => ({ harness, surface, role, effort: "medium", model: harness === "antigravity" ? "inherit" : null, standalone: true, singleFamilyDegraded: targetSlotName === "adversary", ...(harness === "pi" ? { subagentArgs: {} } : {}), ...(harness === "t3" ? { delegateTarget: null } : {}) });
  const finalize = (payload, standalone = false) => {
    const ri = payload?.resolved || {};
    if (harness === "pi" && ri.subagentArgs) {
      if (unitId) ri.subagentArgs.unitId = unitId;
      if (targetBusDir && (unitId || flags.bus)) ri.subagentArgs.busDir = targetBusDir;
      if (delegateId) ri.subagentArgs.delegateId = delegateId;
    }
    const makeBrief = (state) => prepareBrief({
      targetBusDir, state, role, repoRoot: explicitRepo, unitId, authorFamily: ri.effectiveAuthorFamily || extractModelFamily(authorFamilyRaw),
      reviewerFamily: ri.family || "", singleFamilyDegraded: Boolean(standalone || ri.singleFamilyDegraded), assembleRoleBrief,
    });
    let postBudget = null, latestState = busState, bi = null;
    if (charge) {
      // 预检后额度或单元可能已改变。拿锁复查，以简报成功落盘为记账前提。
      bi = withRunStateLock(targetBusDir, (state, commit) => {
        checkCapacity(state);
        const brief = makeBrief(state);
        if (countDelegateDispatch(state, delegateId)) commit();
        latestState = state;
        postBudget = checkBudgetGate(targetBusDir, { state });
        return brief;
      });
      if (!bi) failErr({ ok: false, code: "RUN_UNAVAILABLE", error: "派发前运行记录已不可用，请核对任务状态" });
    } else if (targetBusDir && !isDry) bi = makeBrief(busState);
    if (bi && payload.resolved) Object.assign(payload.resolved, bi);
    if (busState && !isDry) {
      appendBusEvent(targetBusDir, {
        type: "resolve_model", role, harness, surface, standalone, singleFamilyDegraded: Boolean(ri.singleFamilyDegraded),
        delegateId: delegateId || null, delegatesDispatched: latestState.delegatesDispatched, budgetIgnored: ignoreBudget,
        unitId: unitId || null, unitMatched: bi?.unitMatched ?? null, selectedModel: ri.model ?? ri.delegateTarget?.model ?? null,
        requestedEffort: ri.effectiveEffort ?? ri.effort ?? null, loadedFiles: bi?.loadedFiles ?? [],
        planIncluded: bi?.planIncluded ?? false, briefDigest: bi?.briefDigest ?? null,
        briefFile: bi?.briefFile ? "artifacts/" + path.basename(bi.briefFile) : null,
      });
    }
    outJson({ ...payload, ...(bi || {}), ...(postBudget ? { budget: postBudget.metrics, ...(postBudget.warning ? { budgetWarning: postBudget.reason } : {}) } : {}) });
  };
  const loaded = readZeeConfigCached(configPath);
  if (!loaded.ok) {
    if (loaded.code === "CONFIG_NOT_FOUND" && allowStandalone) return finalize({ ok: true, standalone: true, configPath, resolved: standaloneObj() }, true);
    outJson({ ok: false, error: loaded.code === "CONFIG_NOT_FOUND" ? `未找到配置文件：${configPath}` : `配置文件解析失败：${loaded.error}`, configPath }); exitCli(1);
  }
  const cfg = loaded.value;
  const { slotName, slot, missingForHarness, source } = getSlotFromConfig(cfg, role, harness, mapRoleToSlotName);
  if (!slot) {
    if (missingForHarness && allowStandalone) return finalize({ ok: true, standalone: true, configPath, reason: `配置中未定义当前宿主 (${harness}) 的模型绑定，已降级为单兵模式`, resolved: standaloneObj() }, true);
    outJson(missingForHarness ? { ok: false, error: `配置中未找到当前宿主 (${harness}) 的模型槽位（已有宿主：${listConfiguredHarnesses(cfg).join(", ") || "无"}），请运行 /zee-setup 或附加 --allow-standalone`, configPath, harness, role } : { ok: false, error: `配置中未定义角色槽位 "${role}"`, configPath, role });
    exitCli(1);
  }
  const candFam = (sp, bd) => source === "harnesses" ? bd?.family || sp?.family || extractModelFamily(bd?.model || sp?.swarmModel || sp?.modelHint || "") : bd?.family || extractModelFamily(bd?.model || "") || sp?.family || extractModelFamily(sp?.modelHint || "");
  const bindOf = (sp, parent) => extractBindingPair(sp, harness) || extractBindingPair(parent, harness)?.prefer || extractBindingPair(parent, harness);
  const wh = getSlotFromConfig(cfg, "workhorse", harness, mapRoleToSlotName);
  const whFam = wh?.slot ? candFam(wh.slot.prefer || wh.slot, bindOf(wh.slot.prefer || wh.slot, wh.slot)) || "" : "";
  let authorFam = authorFamilyRaw ? extractModelFamily(authorFamilyRaw) : "";
  if (!authorFam && targetSlotName === "adversary") authorFam = (typeof process.env.PI_MODEL === "string" && process.env.PI_MODEL.trim() ? extractModelFamily(process.env.PI_MODEL) : "") || (harness === "antigravity" ? "gemini" : whFam);
  const [needsCross, hs] = [Boolean(authorFam && targetSlotName === "adversary"), getHarnessSection(cfg, harness)];
  const allowSingle = Boolean(hs?.section?.singleFamily || cfg?.singleFamily || harness === "antigravity");
  let [activeSpec, activeBinding] = [slot?.prefer || slot, bindOf(slot?.prefer || slot, slot)];
  let [cooldownFallback, crossFamilyFallback, cooldownWarning, cachedHealth] = [null, null, null, null];
  const now = Date.now();
  const checkCd = (prov, m) => flags["ignore-cooldown"] || !m || isParentAlias(m) ? { active: false } : getModelCooldown(prov, m, now, undefined, (cachedHealth ??= readProviderHealth(undefined, now)));
  const [initRef, initFam] = [activeBinding?.model || activeSpec?.modelHint || activeSpec?.model || activeSpec?.swarmModel || "", candFam(activeSpec, activeBinding)];
  const initCd = !isParentAlias(initRef) ? checkCd(activeBinding?.providerInstanceId, activeBinding?.model || activeSpec?.modelHint || activeSpec?.swarmModel) : { active: false };
  if (initCd.active || (needsCross && !allowSingle && initFam && initFam === authorFam)) {
    const cands = [];
    if (slot?.backup) cands.push({ spec: slot.backup, bind: extractBindingPair(slot.backup, harness) || extractBindingPair(slot, harness)?.backup });
    const slotMap = hs?.section?.slots || cfg?.slots;
    if (slotMap && typeof slotMap === "object") {
      for (const n of targetSlotName === "adversary" ? ["workhorse", "fast"] : targetSlotName === "workhorse" ? ["adversary"] : targetSlotName === "fast" ? ["workhorse"] : []) {
        if (slotMap[n]?.prefer) cands.push({ spec: slotMap[n].prefer, bind: extractBindingPair(slotMap[n].prefer, harness) });
        if (slotMap[n]?.backup) cands.push({ spec: slotMap[n].backup, bind: extractBindingPair(slotMap[n].backup, harness) });
      }
    }
    if (source === "roles" && cfg?.roles && typeof cfg.roles === "object") {
      const rObj = cfg.roles;
      const pool = role === "judge" ? [...(Array.isArray(rObj.judge) ? rObj.judge : [rObj.judge]), ...(rObj.reviewers || [])]
        : (role === "reviewer" || role === "adversary" || role.startsWith("reviewer.")) ? (rObj.reviewers || [])
        : (role === "coder" || role === "coder.standard" || role === "workhorse") ? [rObj.coder?.heavy]
        : role === "coder.heavy" ? [rObj.coder?.standard] : (role === "ui" || role === "ui.standard") ? [rObj.ui?.heavy] : role === "ui.heavy" ? [rObj.ui?.standard] : [];
      for (const e of pool) if (e && typeof e === "object" && e !== slot) {
        cands.push({ spec: e.prefer || e, bind: bindOf(e.prefer || e, e) });
        if (e.backup) cands.push({ spec: e.backup, bind: extractBindingPair(e.backup, harness) || extractBindingPair(e, harness)?.backup });
      }
    }
    let switched = false;
    for (const c of cands) {
      const mId = c.bind?.model || c.spec?.modelHint || c.spec?.swarmModel;
      if (!mId) continue;
      const bf = candFam(c.spec, c.bind);
      if ((needsCross && !allowSingle && bf && bf === authorFam) || checkCd(c.bind?.providerInstanceId, mId).active) continue;
      if (initCd.active) cooldownFallback = { skippedKey: initCd.key, reason: initCd.entry?.reason || "cooldown", remainingSec: initCd.remainingSec };
      else crossFamilyFallback = { skippedFamily: initFam, authorFamily: authorFam };
      activeSpec = c.spec; activeBinding = c.bind; switched = true; break;
    }
    if (!switched && initCd.active) cooldownWarning = { allCooledDown: true, key: initCd.key, remainingSec: initCd.remainingSec, reason: initCd.entry?.reason || "cooldown" };
  }

  const finalFam = candFam(activeSpec, activeBinding);
  if (needsCross && !allowSingle && finalFam && finalFam === authorFam) {
    outJson({ ok: false, error: `[resolve-model:${role}] 跨家族拦截：解析结果家族 "${finalFam}" 与作者家族 "${authorFam}" 相同且无健康异构备胎`, role, authorFamily: authorFam, resolvedFamily: finalFam });
    exitCli(1);
  }
  const [effort, rawModel] = [enforceEffortFloor(activeSpec?.effort || "medium"), activeBinding?.model || activeSpec?.model || activeSpec?.modelHint || ""];
  const baseRes = { harness, surface, role, slot: slotName };
  if (isParentAlias(rawModel) && !(harness === "antigravity" && (activeBinding?.swarmModel || activeSpec?.swarmModel))) {
    const sfd = targetSlotName === "adversary";
    const resolved = harness === "antigravity"
      ? { ...baseRes, inheritParent: true, model: "inherit", effectiveEffort: effort, binding: null, fallbackOn429: "inherit", singleFamilyDegraded: sfd }
      : { ...baseRes, inheritParent: true, modelHint: rawModel, effort, binding: null, ...(harness === "t3" ? { delegateTarget: null } : harness === "pi" ? { subagentArgs: { thinkingLevel: effort } } : {}), backup: slot?.backup || null, singleFamilyDegraded: sfd };
    return finalize({ ok: true, resolved }, false);
  }
  const singleFamilyDegraded = Boolean(targetSlotName === "adversary" && allowSingle && (!finalFam || (authorFam && finalFam === authorFam)));
  const common = { ...baseRes, family: finalFam, binding: activeBinding, singleFamilyDegraded, ...(authorFam && targetSlotName === "adversary" ? { effectiveAuthorFamily: authorFam } : {}), ...(cooldownFallback ? { cooldownFallback } : {}), ...(crossFamilyFallback ? { crossFamilyFallback } : {}), ...(cooldownWarning ? { cooldownWarning } : {}) };
  const opts = harness === "t3" ? enforceOptionsEffortFloor(activeBinding?.options) : undefined;
  const resolved = harness === "antigravity"
    ? { ...common, model: normalizeModelForAgy(activeBinding?.model || activeSpec?.modelHint || activeSpec?.model, effort, surface, { ...activeSpec, ...(activeBinding || {}) }), swarmModel: activeBinding?.swarmModel || activeSpec?.swarmModel || null, effectiveEffort: effort, fallbackOn429: "inherit" }
    : harness === "t3"
      ? { ...common, modelHint: activeSpec?.modelHint || activeBinding?.model || null, effort, delegateTarget: { ...(activeBinding?.providerInstanceId ? { providerInstanceId: activeBinding.providerInstanceId } : {}), ...(activeBinding?.model ? { model: activeBinding.model } : {}), ...(opts ? { options: opts } : {}) }, backup: slot?.backup || null }
      : { ...common, model: activeBinding?.model || activeSpec?.modelHint || null, modelHint: activeSpec?.modelHint || activeBinding?.model || null, effort, ...(harness === "pi" || harness === "local" ? { subagentArgs: { ...(activeBinding?.providerInstanceId ? { provider: activeBinding.providerInstanceId } : {}), ...(activeBinding?.model ? { model: activeBinding.model } : {}), thinkingLevel: effort } } : {}), backup: slot?.backup || null };
  finalize({ ok: true, resolved }, false);
}

async function cmdProviderHealth(args) {
  const { flags, positional } = parseCommandFlags("provider-health", args);
  if (flags.help) return usage();
  const { clearModelCooldown, listActiveCooldowns, recordModelCooldown, resolveProviderHealthPath } = healthMod || await getHealth();
  if (flags.record !== undefined && flags.record !== false) {
    const rawTarget = typeof flags.record === "string" && flags.record.trim() ? flags.record.trim() : String(positional[0] || "").trim();
    if (!rawTarget) failInvalidArgs("provider-health --record 缺少目标模型标识", "用法：provider-health --record <provider/model>");
    let [provider, model] = [typeof flags.provider === "string" && flags.provider.trim() ? flags.provider.trim() : undefined, rawTarget];
    if (!provider && rawTarget.includes("/") && !rawTarget.startsWith("auto/")) { const idx = rawTarget.indexOf("/"); provider = rawTarget.slice(0, idx); model = rawTarget.slice(idx + 1); }
    else if (provider && model.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) model = model.slice(provider.length + 1);
    const kind = /^(?:transient_5xx|5xx)$/i.test(String(flags.kind || "").trim()) ? "transient_5xx" : "rate_limit";
    const ttlMs = Number(flags["ttl-ms"]);
    const rec = recordModelCooldown(provider, model, { kind, ...(typeof flags.reason === "string" && flags.reason.trim() ? { reason: flags.reason.trim() } : {}), ...(typeof flags["error-snippet"] === "string" ? { errorSnippet: flags["error-snippet"] } : {}), ...(Number.isFinite(ttlMs) && ttlMs > 0 ? { ttlMs } : {}) });
    return outJson({ ok: Boolean(rec), recorded: rec });
  }
  if (flags.clear !== undefined && flags.clear !== false) return outJson({ ok: true, ...clearModelCooldown(typeof flags.clear === "string" ? flags.clear : positional[0]) });
  const cooldowns = listActiveCooldowns();
  outJson({ ok: true, healthPath: resolveProviderHealthPath(), activeCount: cooldowns.length, cooldowns });
}

const isParentAliasSlot = (p) => Boolean(p && typeof p === "object" && !p.swarmModel && !p.providerInstanceId && !p.family && isParentAlias(extractSlotRawModel(p)));

function validateSlotTable(slotsObj, label, allowSingle, errors, warnings, isActive = true, extractModelFamily) {
  const pushErr = (m) => (isActive ? errors.push(m) : warnings.push(`[非当前宿主] ${m}`));
  for (const sName of ["fast", "workhorse", "adversary"]) {
    const pref = slotsObj?.[sName]?.prefer;
    const hasBind = Boolean(pref?.bindings && typeof pref.bindings === "object" && Object.values(pref.bindings).some((b) => b && typeof b === "object" && (b.model || b.swarmModel)));
    if (!extractSlotRawModel(pref) && !hasBind) pushErr(`${label}.${sName}.prefer 缺失`);
    const pe = String(pref?.effort || "").trim().toLowerCase();
    if (pe && ["low", "minimal", "off", "none"].includes(pe)) warnings.push(`${label}.${sName}.prefer.effort 为 "${pe}"，已过低；最低思考档位为 "medium"（运行期已自动提升至 "medium"）`);
  }
  const [wp, ap] = [slotsObj?.workhorse?.prefer, slotsObj?.adversary?.prefer];
  const [wRaw, aRaw] = [extractSlotRawModel(wp), extractSlotRawModel(ap)];
  if (isParentAliasSlot(ap)) warnings.push(`${label}.adversary 使用父模型别名 (${aRaw})，未启用独立跨家族对抗审查`);
  if (!isParentAliasSlot(wp) && !isParentAliasSlot(ap)) {
    const [wf, af] = [wp?.family || extractModelFamily(wRaw), ap?.family || extractModelFamily(aRaw)];
    if (wf && af && wf === af) {
      const msg = `${label}: workhorse (${wf}) 与 adversary (${af}) 属于同一模型家族`;
      if (allowSingle) warnings.push(`${msg}（已启用 singleFamily 单家族豁免）`); else pushErr(`${msg}（非 singleFamily 模式必须为不同模型家族）`);
    }
  }
}

function parseCandidateModelsInput(rawText, harness) {
  const trimmed = stripAnsiAndControl(String(rawText || "")).replace(/^\uFEFF/, "").trim();
  const mk = (p, m, optionKey = null, supportedEfforts = null) => ({ providerInstanceId: p, model: m, optionKey, supportedEfforts });
  if (!trimmed) return { items: [], inferredPreferProvider: null };
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.providers)) {
      const act = parsed.providers.filter((p) => p?.canRunChildTask === true && Array.isArray(p.models) && p.models.length);
      const tProvs = harness === "t3" && act.some((p) => p.providerInstanceId !== "pi" && p.driverKind !== "pi") ? act.filter((p) => p.providerInstanceId !== "pi" && p.driverKind !== "pi") : act;
      const items = [];
      for (const p of tProvs) for (const m of p.models) if (m?.id) {
        const opt = Array.isArray(m.options) ? ["thought_level", "reasoningEffort", "effort", "thinking"].map((k) => m.options.find((o) => o?.id === k && Array.isArray(o.values))).find(Boolean) : null;
        items.push(mk(p.providerInstanceId || p.driverKind || "", String(m.id).trim(), opt?.id || null, opt?.values || null));
      }
      return { items, inferredPreferProvider: parsed.inheritedProviderInstanceId || null };
    }
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    const items = arr.map((e) => {
      if (typeof e === "string") {
        const s = e.trim();
        const sl = s.indexOf("/");
        return sl > 0 && !s.startsWith("auto/") && !s.startsWith("magpie-") ? mk(s.slice(0, sl), s.slice(sl + 1)) : mk("", s);
      }
      return e && typeof e === "object" && (e.model || e.id) ? mk(String(e.providerInstanceId || e.provider || "").trim(), String(e.model || e.id).trim(), e.optionKey || null, Array.isArray(e.supportedEfforts) ? e.supportedEfforts : null) : null;
    }).filter((x) => x?.model);
    return { items, inferredPreferProvider: null };
  }
  const items = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l || /^[-=─━]+$/.test(l) || /^provider\s+model\b/i.test(l) || /^(?:warning|warn|error|err|note|info|hint|total|deprecated|usage)\b\s*[:\-]/i.test(l)) continue;
    const c = l.split(/\s+/);
    if (c[0] && !/:$/.test(c[0])) items.push(mk(c.length >= 2 ? c[0] : "", c.length >= 2 ? c[1] : c[0]));
  }
  return { items, inferredPreferProvider: null };
}

function clampEffort(targetEffort, maxRuleEffort, supported, ladder) {
  const effLad = Array.isArray(ladder) ? ladder.filter((e) => !["low", "minimal", "off", "none"].includes(String(e).toLowerCase())) : [];
  const lad = effLad.length ? effLad : ["medium", "high", "xhigh"];
  const idx = (e) => lad.indexOf(String(e || "").toLowerCase());
  const ruleIdx = idx(enforceEffortFloor(maxRuleEffort));
  const clamped = Math.min(Math.max(0, idx(enforceEffortFloor(targetEffort))), ruleIdx >= 0 ? Math.min(lad.length - 1, ruleIdx) : lad.length - 1);
  if (Array.isArray(supported) && supported.length) {
    const sup = new Set(supported.map((s) => String(s).toLowerCase()));
    for (let i = clamped; i >= 0; i--) if (sup.has(lad[i])) return enforceEffortFloor(lad[i]);
    for (let i = clamped + 1; i < lad.length; i++) if (sup.has(lad[i])) return enforceEffortFloor(lad[i]);
  }
  return enforceEffortFloor(lad[clamped] || "medium");
}

function formatRecommendedEntry(entry, slot, harness, targetEff, ladder) {
  if (!entry) return null;
  const effort = clampEffort(targetEff, slot === "fast" ? entry.fastMaxEffort : entry.flagshipMaxEffort, entry.supportedEfforts, ladder);
  if (harness === "t3") return { family: entry.family, modelHint: entry.baseModel, effort, providerInstanceId: entry.providerInstanceId, model: entry.model, ...(entry.optionKey ? { options: { [entry.optionKey]: effort } } : {}) };
  if (harness === "antigravity") { const clean = entry.baseModel.replace(/-(?:low|medium|high|xhigh)$/i, ""); return { family: entry.family, modelHint: clean, effort, model: "inherit", swarmModel: `${clean}-${effort}` }; }
  return { family: entry.family, modelHint: entry.baseModel, effort, ...(entry.providerInstanceId ? { providerInstanceId: entry.providerInstanceId } : {}), model: entry.model };
}

async function cmdRecommendModels(args) {
  const { flags } = parseCommandFlags("recommend-models", args);
  if (flags.help) return usage();
  const [harness, catalog, budgetKey] = [normalizeHarnessName(flags.harness || detectActiveHarness()), loadModelsCatalog(), String(flags.budget || "medium").trim().toLowerCase()];
  const budgetSpec = catalog.budgets?.[budgetKey];
  if (!budgetSpec) failErr({ ok: false, error: `未知 budget "${budgetKey}"，可选：${Object.keys(catalog.budgets || {}).join(", ")}` });

  let rawText = typeof flags.models === "string" ? flags.models : "";
  if (!rawText) {
    const fa = typeof flags["models-file"] === "string" ? flags["models-file"] : null;
    rawText = fa === "-" ? await curIo().readStdin() : fa ? fs.readFileSync(path.resolve(fa), "utf8") : !curIo().stdinIsTTY() ? await curIo().readStdin() : "";
  }
  if (!rawText?.trim()) failErr({ ok: false, error: "缺少输入模型清单：请通过 stdin、--models 或 --models-file 传入" });
  let parsed;
  try { parsed = parseCandidateModelsInput(rawText, harness); } catch (e) { failErr({ ok: false, error: `模型清单解析失败：${e.message}` }); }
  const { extractModelFamily } = guardMod || await getGuard();

  const preferProvider = String(flags["prefer-provider"] || parsed.inferredPreferProvider || "").trim().toLowerCase();
  const ladder = (Array.isArray(catalog.effortLadder) ? catalog.effortLadder : ["medium", "high", "xhigh"]).filter((e) => !["low", "minimal", "off", "none"].includes(String(e).toLowerCase()));
  const [excludeRes, optInRes] = [(catalog.tierRules?.excludeFromSubagents || []).map((p) => new RegExp(p, "i")), (catalog.tierRules?.optInOnly || []).map((p) => new RegExp(p, "i"))];
  const scoreBy = (bm, rules, ds, de) => { for (const r of rules || []) if (new RegExp(r.pattern, "i").test(bm)) return { matched: true, score: Number(r.score) || ds, maxEffort: r.maxEffort || de }; return { matched: false, score: ds, maxEffort: de }; };

  const [dedupMap, skippedDuplicates, warnings] = [new Map(), [], []];
  for (const item of parsed.items) {
    const low = item.model.toLowerCase();
    let baseModel = (low.split("/").pop() || low).trim();
    if (harness === "antigravity") baseModel = baseModel.replace(/-(?:low|medium|high|xhigh)$/i, "");
    if (!baseModel || isParentAlias(baseModel) || excludeRes.some((re) => re.test(baseModel) || re.test(low))) continue;
    const routePriority = harness === "t3" ? (!low.includes("/") ? 4 : low.startsWith("auto/") ? 2 : 1) : (low.startsWith("auto/") ? 3 : !low.includes("/") ? 2 : 1);
    const [fl, fa] = [scoreBy(baseModel, catalog.tierRules?.flagship, 70, "xhigh"), scoreBy(baseModel, catalog.tierRules?.fastQuality, 65, "high")];
    const providerBonus = preferProvider && item.providerInstanceId.toLowerCase() === preferProvider ? 2 : 0;
    const cand = {
      key: `${item.providerInstanceId}\0${item.model}`.toLowerCase(), dedupKey: harness === "t3" || harness === "antigravity" ? baseModel : `${item.providerInstanceId.toLowerCase()}\0${baseModel}`,
      providerInstanceId: item.providerInstanceId, model: item.model, baseModel, family: extractModelFamily(baseModel), optionKey: item.optionKey, supportedEfforts: item.supportedEfforts,
      routePriority, providerBonus, flagshipScore: fl.score + providerBonus, flagshipMaxEffort: fl.maxEffort, fastScore: fa.score + providerBonus, fastMaxEffort: fa.maxEffort,
      matchedFastRule: fa.matched, isOptIn: optInRes.some((re) => re.test(baseModel) || re.test(low)),
    };
    const ex = dedupMap.get(cand.dedupKey);
    if (!ex) dedupMap.set(cand.dedupKey, cand);
    else if (cand.routePriority > ex.routePriority || (cand.routePriority === ex.routePriority && cand.providerBonus > ex.providerBonus)) {
      skippedDuplicates.push({ dropped: ex.model, kept: cand.model, reason: "duplicate_base_model" }); dedupMap.set(cand.dedupKey, cand);
    } else skippedDuplicates.push({ dropped: cand.model, kept: ex.model, reason: "duplicate_base_model" });
  }

  const deduped = [...dedupMap.values()];
  const optIn = deduped.filter((m) => m.isOptIn);
  let [eligible, fallbackToOptIn] = [deduped.filter((m) => !m.isOptIn), false];
  if (!eligible.length && optIn.length) { eligible = optIn; fallbackToOptIn = true; warnings.push("未检测到 Tier S/A 旗舰候选，已兜底使用 opt-in 轻量/第三方模型。"); }
  if (!eligible.length) failErr({ ok: false, error: "过滤后没有可用于子代理的候选模型", harness });
  const flagRanked = [...eligible].sort((a, b) => b.flagshipScore - a.flagshipScore || b.fastScore - a.fastScore);
  const [whP, restWh] = [flagRanked[0], flagRanked.slice(1)];
  const whDiff = restWh.find((m) => m.family && whP.family && m.family !== whP.family);
  const whB = whDiff && restWh[0] && restWh[0].flagshipScore - whDiff.flagshipScore <= 6 ? whDiff : restWh[0] || null;
  const diffWh = flagRanked.filter((m) => (whP.family && m.family ? m.family !== whP.family : m.key !== whP.key));
  const [singleFamily, advP] = [!diffWh.length, diffWh[0] || restWh[0] || whP];
  if (singleFamily) warnings.push(`当前可用模型仅单一家族 (${whP.family || "unknown"})，已自动标记 singleFamily: true。`);
  const restAdv = flagRanked.filter((m) => m.key !== advP.key);
  const advB = restAdv.find((m) => m.family !== whP.family && m.family !== advP.family) || restAdv.find((m) => m.family !== whP.family) || restAdv[0] || null;
  const fastRanked = [...eligible].sort((a, b) => b.fastScore - a.fastScore || (a.key === whP.key ? 1 : 0) - (b.key === whP.key ? 1 : 0) || b.flagshipScore - a.flagshipScore);
  const fastP = (fastRanked[0].key === whP.key && fastRanked.find((m) => m.key !== whP.key && m.matchedFastRule)) || fastRanked[0];
  const restFast = fastRanked.filter((m) => m.key !== fastP.key);
  const fastB = restFast.find((m) => fastP.family && m.family && m.family !== fastP.family) || restFast[0] || null;
  const effs = budgetSpec.efforts || { fast: "medium", workhorse: "high", adversary: "high" };
  const mkSlot = (p, b, s, e) => ({ prefer: formatRecommendedEntry(p, s, harness, e, ladder), ...(b ? { backup: formatRecommendedEntry(b, s, harness, e, ladder) } : {}) });
  outJson({
    ok: true, harness, budget: budgetKey, budgetLabel: budgetSpec.label, singleFamily, fallbackToOptIn, warnings,
    harnessConfig: { budget: budgetKey, ...(singleFamily ? { singleFamily: true } : {}), slots: { fast: mkSlot(fastP, fastB, "fast", effs.fast), workhorse: mkSlot(whP, whB, "workhorse", effs.workhorse), adversary: mkSlot(advP, advB, "adversary", effs.adversary) } },
    optInModels: optIn.map((m) => ({ ...(m.providerInstanceId ? { providerInstanceId: m.providerInstanceId } : {}), model: m.model, family: m.family })), skippedDuplicates,
  });
}

function probeGitWorkTree(targetRepo, preFast) {
  const fast = preFast !== undefined ? preFast : fastGitStatus(targetRepo);
  if (fast) return { isGitRepo: fast.isGitRepo, hasHeadCommit: fast.hasHeadCommit, dirtyFilesCount: fast.entries.length };
  const snap = readRepoGitSnapshot(targetRepo);
  return snap.isGit ? { isGitRepo: true, hasHeadCommit: snap.hasHeadCommit, dirtyFilesCount: snap.entries.length } : { ...probeGitHead(targetRepo), dirtyFilesCount: 0 };
}

const FORMAL_DIRS = [".agents/skills", ".pi/skills", ".claude/skills", ".cursor/skills", ".codex/skills", "skills"];
const formalMetaCache = new Map();
function parseFormalSkillMeta(skillPath, fallbackName) {
  const text = readCachedText(skillPath);
  if (!text) return null;
  const hit = formalMetaCache.get(skillPath);
  if (hit && hit.text === text) return hit.meta;
  const cache = (meta) => { if (formalMetaCache.size >= 256) formalMetaCache.clear(); formalMetaCache.set(skillPath, { text, meta }); return meta; };
  const [syncMatch, covStart] = [text.match(/sync commit[^`\r\n]{0,40}`([0-9a-f]{7,40})`/i), text.search(/^#{2,3}\s+coverage record/im)];
  if (!syncMatch && covStart < 0) return cache(null);
  let covText = "";
  if (covStart >= 0) {
    const rest = text.slice(covStart);
    const nl = rest.indexOf("\n");
    const nextH = nl >= 0 ? rest.slice(nl + 1).search(/^#{1,2}\s/m) : -1;
    covText = nextH >= 0 ? rest.slice(0, nl + 1 + nextH) : rest;
  }
  const rawCands = [...covText.matchAll(/`([^`\r\n]+)`/g)]
    .map((m) => m[1].trim().replace(/:\d+(?:-\d+)?$/, "").replace(/\\/g, "/"))
    .filter((c) => c && c !== syncMatch?.[1] && !c.includes("\0") && !path.win32.isAbsolute(c));
  return cache({ name: text.match(/^name:\s*(.+)$/m)?.[1]?.trim() || fallbackName, syncCommit: syncMatch ? syncMatch[1] : null, rawCands });
}

function detectFormalChecks(targetRepo, canDiff, rootSet, agentSet) {
  const [checks, seen] = [[], new Set()];
  for (const rel of FORMAL_DIRS) {
    const top = rel.split("/")[0];
    if ((rootSet && !rootSet.has(top)) || (top === ".agents" && agentSet && !agentSet.has("skills"))) continue;
    let entries;
    try { entries = fs.readdirSync(path.join(targetRepo, rel), { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillPath = path.join(targetRepo, rel, ent.name, "SKILL.md");
      const meta = parseFormalSkillMeta(skillPath, ent.name);
      if (!meta) continue;
      const key = path.resolve(skillPath).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const candidates = new Set();
      for (const c of meta.rawCands) {
        const abs = path.resolve(targetRepo, c);
        const rt = path.relative(targetRepo, abs);
        if (rt && rt !== ".." && !rt.startsWith(".." + path.sep) && !path.isAbsolute(rt)) candidates.add(rt.split(path.sep).join("/"));
      }
      const skillDirRel = path.relative(targetRepo, path.dirname(skillPath)).split(path.sep).join("/");
      const existingFiles = [...candidates].filter((f) => isFileFast(path.join(targetRepo, f)));
      // 登记路径要先与基线比对，不能因文件已删除或改名而漏掉它。
      const diffFiles = [...candidates].filter((f) => !(f === skillDirRel || f.startsWith(`${skillDirRel}/`)));
      let [status, changedFiles] = [meta.syncCommit ? "unknown" : "no-sync-commit", []];
      if (meta.syncCommit && canDiff) {
        const fastRes = fastDiffCommitFiles(targetRepo, meta.syncCommit, existingFiles, diffFiles);
        if (fastRes) ({ status, changedFiles } = fastRes);
        else try {
          const gitPaths = (...args) => execFileSync("git", ["-C", targetRepo, "--literal-pathspecs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).split("\0").filter(Boolean);
          const ref = `${meta.syncCommit}^{commit}`;
          const tracked = new Set(diffFiles.length ? gitPaths("ls-tree", "-rz", "--name-only", ref, "--", ...diffFiles) : []);
          if (!diffFiles.length) gitPaths("rev-parse", "--verify", "--quiet", ref);
          const covered = diffFiles.filter((f) => tracked.has(f) || existingFiles.includes(f));
          const changed = new Set(covered.length ? gitPaths("diff", "--no-renames", "--name-only", "-z", ref, "--", ...covered) : []);
          changedFiles = covered.filter((f) => changed.has(f) || !tracked.has(f) || !existingFiles.includes(f));
          status = !covered.length ? "no-coverage" : changedFiles.length ? "stale" : "in-sync";
        } catch { status = "unknown-commit"; }
      }
      const missingFiles = changedFiles.filter((f) => !existingFiles.includes(f));
      const coveredFiles = [...existingFiles, ...missingFiles];
      checks.push({ name: meta.name, skillPath, syncCommit: meta.syncCommit, coveredFiles, existingFiles, missingFiles, status, changedFiles });
    }
  }
  return checks;
}

function detectProjectProfile(targetRepo, verifyCtlPath, verifySkillPath, rootSet = null, agentSet = null, preFast = undefined, readProjectConfigCached) {
  const { isGitRepo, hasHeadCommit, dirtyFilesCount } = probeGitWorkTree(targetRepo, preFast);
  let [packageManager, appShape] = [null, "empty"];
  const detectedCmds = { test: null, lint: null, typecheck: null, build: null, dev: null };
  const hasRoot = (n) => (rootSet ? rootSet.has(n) : fs.existsSync(path.join(targetRepo, n)));

  if (hasRoot("package.json")) {
    packageManager = hasRoot("pnpm-lock.yaml") ? "pnpm" : hasRoot("yarn.lock") ? "yarn" : hasRoot("bun.lockb") || hasRoot("bun.lock") ? "bun" : "npm";
    const rp = packageManager === "npm" ? "npm run" : packageManager;
    try {
      const pkg = JSON.parse(readCachedText(path.join(targetRepo, "package.json")) || "");
      const sc = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      if (sc.test) detectedCmds.test = packageManager === "npm" ? "npm test" : `${packageManager} test`;
      if (sc.lint) detectedCmds.lint = `${rp} lint`;
      detectedCmds.typecheck = sc.typecheck ? `${rp} typecheck` : sc["type-check"] ? `${rp} type-check` : hasRoot("tsconfig.json") ? "npx tsc --noEmit" : null;
      if (sc.build) detectedCmds.build = `${rp} build`;
      detectedCmds.dev = sc.dev ? `${rp} dev` : sc.start ? `${rp} start` : null;
      const dk = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
      appShape = dk.some((d) => /^(react|next|vue|nuxt|svelte|vite|astro|solid-js|@angular\/core|tailwindcss|electron)$/i.test(d)) ? "web" : dk.some((d) => /^(express|fastify|koa|hono|@nestjs\/core|elysia)$/i.test(d)) ? "api" : pkg.bin ? "cli" : "lib";
    } catch { appShape = "lib"; }
  } else if (hasRoot("pyproject.toml") || hasRoot("requirements.txt")) {
    packageManager = hasRoot("uv.lock") ? "uv" : hasRoot("poetry.lock") ? "poetry" : "pip";
    detectedCmds.test = packageManager === "uv" ? "uv run pytest" : "pytest"; appShape = "lib";
  } else if (hasRoot("Cargo.toml")) { packageManager = "cargo"; Object.assign(detectedCmds, { test: "cargo test", build: "cargo build", lint: "cargo clippy" }); appShape = "cli"; }
  else if (hasRoot("go.mod")) { packageManager = "go"; Object.assign(detectedCmds, { test: "go test ./...", build: "go build ./..." }); appShape = "api"; }
  else appShape = (rootSet ? [...rootSet].some((n) => n !== ".git") : (() => { try { return fs.readdirSync(targetRepo).some((n) => n !== ".git"); } catch { return false; } })()) ? "unknown" : "empty";

  const pcfg = !agentSet || agentSet.has("zee.project.json") ? readProjectConfigCached(path.join(targetRepo, ".agents", "zee.project.json")) : null;
  const hasDenyCommands = Boolean(Array.isArray(pcfg?.denyCommands) && pcfg.denyCommands.length > 0);
  const rt = typeof pcfg?.trustLevel === "string" ? pcfg.trustLevel.trim().toUpperCase() : "";
  const configuredTrust = rt === "T1" || rt === "T2" || rt === "T3" ? rt : null;

  const [hasVerify, hasTest, hasStatic] = [Boolean(verifyCtlPath || verifySkillPath), Boolean(detectedCmds.test), Boolean(detectedCmds.lint || detectedCmds.typecheck)];
  const [vf1, vf2] = [path.join(targetRepo, ".agents", "verify-features", "README.md"), verifySkillPath ? path.join(path.dirname(verifySkillPath), "features", "README.md") : ""];
  const verifyFeaturesMap = (!agentSet || agentSet.has("verify-features")) && isFileFast(vf1) ? vf1 : vf2 && isFileFast(vf2) ? vf2 : null;
  const [verifiability, recommendedTrust] = hasVerify && hasTest && hasStatic && hasDenyCommands ? ["ready", "T3"] : hasVerify && hasTest && (hasStatic || hasDenyCommands) ? ["ready", "T2"] : hasVerify || hasTest ? ["partial", "T1"] : ["minimal", "T1"];

  const [rank, targetTrust] = [{ T1: 1, T2: 2, T3: 3 }, configuredTrust || "T1"];
  const trustGateGaps = [
    ...(rank[targetTrust] >= 2 ? [!hasVerify ? "缺少 .agents/verify-ctl.mjs 或 verify-* 技能" : "", !hasTest ? "缺少可运行的测试命令 (detectedCmds.test)" : "", !hasStatic && !hasDenyCommands ? "缺少 lint/typecheck 静态检查或 .agents/zee.project.json denyCommands" : ""] : []),
    ...(rank[targetTrust] >= 3 ? [!hasStatic ? "T3 必须具备 lint 或 typecheck 静态检查" : "", !hasDenyCommands ? "T3 必须在 .agents/zee.project.json 中配置非空 denyCommands" : ""] : []),
  ].filter(Boolean);
  return { isGitRepo, hasHeadCommit, dirtyFilesCount, packageManager, appShape, detectedCmds, verifyCtlPath, verifyFeaturesMap, verifiability, configuredTrust, recommendedTrust, effectiveTrust: rank[targetTrust] <= rank[recommendedTrust] ? targetTrust : recommendedTrust, trustGateGaps, formalChecks: detectFormalChecks(targetRepo, isGitRepo && hasHeadCommit, rootSet, agentSet) };
}

async function cmdDoctor(args) {
  const { flags, positional } = parseCommandFlags("doctor", args);
  if (flags.help) return usage();
  if (flags["probe-execution"] !== undefined) {
    const mode = flags["probe-execution"];
    if (!flags.repo?.trim() || !["read", "write"].includes(mode) || positional.length || Object.keys(flags).some(k => !["repo", "probe-execution"].includes(k))) {
      failInvalidArgs("单独使用 doctor --repo <目标工作目录> --probe-execution read|write");
    }
    let result;
    try { result = probeExecution(path.resolve(flags.repo), mode); }
    catch (e) { failErr({ ok: false, code: "EXECUTION_PROBE_FAILED", probe: mode, error: e.code || "探测未通过" }); }
    return outJson(result);
  }
  const [{ extractModelFamily, getInvalidProjectConfigWarning }, { listActiveCooldowns }, { readProjectConfigCached, readZeeConfigCached, resolveZeeConfigPath }] = [guardMod || await getGuard(), healthMod || await getHealth(), cfgMod || await getCfg()];
  const renderCliHudSnapshot = flags.hud ? (hudMod || await getHud()).renderCliHudSnapshot : null;
  const [activeHarness, runtimeProvider, configPath] = [normalizeHarnessName(flags.harness || detectActiveHarness()), detectRuntimeProvider(), resolveZeeConfigPath(flags.config)];
  const rawRepo = typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0];
  const joinRecall = Boolean(flags["with-recall"]);
  if (!joinRecall && [...RECALL_VALUES, ...RECALL_SWITCHES].some((k) => flags[k] !== undefined)) failInvalidArgs("doctor 的检索参数需同时指定 --with-recall");
  if (joinRecall && !rawRepo?.trim()) failInvalidArgs("合并检索时请用 --repo 指定仓库");
  const [targetRepo, wantHud, maxWidth, errors, warnings] = [rawRepo ? path.resolve(rawRepo) : null, Boolean(flags.hud), Math.max(36, Number(flags["max-width"]) || 88), [], []];
  let [cfg, configuredHarnesses, activeHarnessConfigured] = [null, [], false];

  const loaded = readZeeConfigCached(configPath);
  if (!loaded.ok && loaded.code === "CONFIG_NOT_FOUND") warnings.push(`未配置 ${configPath}（零配置单兵开箱可用；多模型异构请按需运行 /zee-setup 为 ${activeHarness} 配置 3 槽位）`);
  else if (!loaded.ok) errors.push(`配置文件解析失败: ${loaded.error}`);
  else {
    cfg = loaded.value;
    const isObj = (v) => v === undefined || (Boolean(v) && typeof v === "object" && !Array.isArray(v));
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) errors.push("配置文件字段类型错误: 顶层配置必须为 JSON 对象");
    else {
      const [hv, sv, rv] = [isObj(cfg.harnesses), isObj(cfg.slots), isObj(cfg.roles)];
      for (const [okField, name] of [[hv, "harnesses"], [sv, "slots"], [rv, "roles"]]) if (!okField) errors.push(`配置文件字段类型错误: ${name} 必须为 JSON 对象`);
      configuredHarnesses = hv && sv ? listConfiguredHarnesses(cfg) : [];
      const activeKeys = new Set(getHarnessKeys(activeHarness));
      const hasHSlots = Boolean(hv && cfg.harnesses && Object.values(cfg.harnesses).some((h) => h && typeof h === "object" && !Array.isArray(h) && h.slots && typeof h.slots === "object" && !Array.isArray(h.slots)));
      if (hv && cfg.harnesses) for (const [hk, hc] of Object.entries(cfg.harnesses)) {
        if (!hc || typeof hc !== "object" || Array.isArray(hc)) errors.push(`配置文件字段类型错误: harnesses.${hk} 必须为 JSON 对象`);
        else if (!isObj(hc.slots)) errors.push(`配置文件字段类型错误: harnesses.${hk}.slots 必须为 JSON 对象`);
        else if (hc.slots) validateSlotTable(hc.slots, `harnesses.${hk}.slots`, Boolean(hc.singleFamily) || hk === "agy" || hk === "antigravity", errors, warnings, activeKeys.has(hk) || activeHarness === "local", extractModelFamily);
      }
      if (sv && cfg.slots) validateSlotTable(cfg.slots, "slots", Boolean(cfg.singleFamily), errors, warnings, !hasHSlots || activeHarness === "local", extractModelFamily);
      if (hv && sv && rv && !hasHSlots && !cfg.slots) (cfg.roles ? warnings : errors).push(cfg.roles ? "当前为 legacy v2 roles 配置，建议升级为按宿主隔离的 3 槽位 schema v3 (harnesses.<h>.slots)" : "zee-config.json 缺少 harnesses / slots (v3) 或 roles (v2)");
      const [hs, hKeys, se] = [hv ? getHarnessSection(cfg, activeHarness) : null, getHarnessKeys(activeHarness), sv && cfg.slots ? ["fast", "workhorse", "adversary"].map((k) => cfg.slots[k]).filter(Boolean) : []];
      activeHarnessConfigured = Boolean((hs?.section?.slots && isObj(hs.section.slots) && Object.keys(hs.section.slots).length) || (se.length && se.every((s) => { const p = s?.prefer || s; return hasBindings(p) ? hKeys.some((k) => Boolean(p.bindings[k])) : Boolean(p?.modelHint || p?.model || p?.providerInstanceId); })) || (rv && cfg.roles));
      if (!activeHarnessConfigured) warnings.push(`当前宿主 (${activeHarness}) 尚未配置专属模型槽位（已有宿主：${configuredHarnesses.join(", ") || "无"}），可直接单兵开箱运行或按需跑 /zee-setup。`);
    }
  }
  const runsRoot = getRunsRoot();
  let busWritable = verifiedWritableRoots.has(runsRoot) && isDirFast(runsRoot);
  if (!busWritable) try { fs.mkdirSync(runsRoot, { recursive: true }); const p = path.join(runsRoot, `.probe-${process.pid}`); fs.writeFileSync(p, "ok\n", "utf8"); fs.unlinkSync(p); verifiedWritableRoots.add(runsRoot); busWritable = true; } catch { busWritable = false; }
  let [repoStatus, projectProfile, topActiveRuns, topSystemicFindings, topHudLines] = [null, null, [], [], null];
  if (targetRepo) {
    const fast = fastGitStatus(targetRepo);
    let rootSet = fast?.rootNames || null;
    if (!rootSet) try { rootSet = new Set(fs.readdirSync(targetRepo)); } catch {}
    if (!rootSet) errors.push(`目标仓库路径不存在：${targetRepo}`);
    else {
      let agentSet = fast?.agentNames || null;
      if (!agentSet) { agentSet = new Set(); if (rootSet.has(".agents")) try { agentSet = new Set(fs.readdirSync(path.join(targetRepo, ".agents"))); } catch {} }
      let [verifySkill, verifyCtlPath] = [null, agentSet.has("verify-ctl.mjs") ? path.join(targetRepo, ".agents", "verify-ctl.mjs") : null];
      for (const sub of PROJECT_SKILLS_SUBDIRS) {
        const top = sub.split(/[\\/]/)[0];
        if (!rootSet.has(top) || (top === ".agents" && !agentSet.has("skills"))) continue;
        let ents = [];
        try { ents = fs.readdirSync(path.join(targetRepo, sub), { withFileTypes: true }); } catch {}
        for (const e of ents) if (e.isDirectory() && /^verify-/i.test(e.name)) {
          const sd = path.join(targetRepo, sub, e.name);
          if (!verifySkill && isFileFast(path.join(sd, "SKILL.md"))) verifySkill = path.join(sd, "SKILL.md");
          if (!verifyCtlPath) try { const ctl = fs.readdirSync(path.join(sd, "scripts")).find((f) => /^verify-ctl\.(?:mjs|js|py|sh)$/i.test(f)); if (ctl) verifyCtlPath = path.join(sd, "scripts", ctl); } catch {}
        }
      }
      const projectJson = agentSet.has("zee.project.json");
      const pWarn = projectJson ? getInvalidProjectConfigWarning(targetRepo) : null;
      if (pWarn) warnings.push(pWarn);
      projectProfile = detectProjectProfile(targetRepo, verifyCtlPath, verifySkill, rootSet, agentSet, fast, readProjectConfigCached);
      const gitWarn = !projectProfile.isGitRepo ? "目标目录尚非 Git 仓库，0→1 自动驾驶请使用 init-run --ensure-git 自动初始化基线。"
        : !projectProfile.hasHeadCommit ? "目标仓库尚无基线 commit（HEAD 不存在），启用 worktree 或 /zee-night 前请用 init-run --ensure-git 建基线提交。"
        : projectProfile.dirtyFilesCount > 0 ? `目标仓库存在 ${projectProfile.dirtyFilesCount} 项未提交改动，新建 worktree 仅基于 HEAD，未提交改动不会同步到子代理工作树。` : "";
      if (gitWarn) warnings.push(gitWarn);
      for (const fc of projectProfile.formalChecks) {
        if (fc.status === "stale") warnings.push(`形式化校验 ${fc.name} 已过期：覆盖文件自 sync commit ${fc.syncCommit} 后有改动（${fc.changedFiles.join(", ")}），收口前按 /zee-prove maintain 复核。`);
        else if (fc.status === "no-coverage") warnings.push(`形式化校验 ${fc.name} 缺少可核对的覆盖文件，收口前按 /zee-prove maintain 复核。`);
        else if (fc.status !== "in-sync") warnings.push(`形式化校验 ${fc.name} 的 sync commit 无法核对（${fc.status}），收口前按 /zee-prove maintain 复核。`);
      }
      if (projectProfile.configuredTrust && projectProfile.effectiveTrust !== projectProfile.configuredTrust) warnings.push(`项目请求 trustLevel=${projectProfile.configuredTrust}，但可验证性护栏未齐，已强制降级为 effectiveTrust=${projectProfile.effectiveTrust}（缺口：${projectProfile.trustGateGaps.join("；")}）。`);
      const rawRuns = findActiveRunsForRepo(targetRepo, 86400_000);
      topActiveRuns = rawRuns.slice(0, 3).map(({ state: st, busDir }) => summarizeRun(st, busDir, path.basename(busDir)));
      topSystemicFindings = agentSet.has("gardening-queue.jsonl") ? readFindingClusters(targetRepo).filter((g) => g.openCount >= 3).map(({ pattern, openCount, lastSummary, severity }) => ({ pattern, openCount, lastSummary, severity, systemic: true })).sort((a, b) => b.openCount - a.openCount || a.pattern.localeCompare(b.pattern)).slice(0, 5) : [];
      const hr = rawRuns[0];
      if (wantHud) topHudLines = renderCliHudSnapshot({ state: hr ? hr.state : null, decisions: hr ? readDecisionsFromRun(hr.busDir, hr.state?.slug || "run") : [], events: hr ? readEventsFromRun(hr.busDir, 10) : [], maxWidth });
      repoStatus = { repoRoot: targetRepo, projectJson, verifyCtl: Boolean(verifyCtlPath), verifySkill, hasHeadCommit: projectProfile.hasHeadCommit };
    }
  }
  const cooldowns = listActiveCooldowns();
  const recall = joinRecall ? buildRecallReport(targetRepo, flags) : null;
  const ok = errors.length === 0 && busWritable && (!recall || recall.ok);
  if (wantHud && !topHudLines) topHudLines = renderCliHudSnapshot({ state: null, maxWidth });
  outJson({ ok, zeeVersion: ZEE_VERSION, activeHarness, runtimeProvider, configPath, configExists: Boolean(cfg), configuredHarnesses, activeHarnessConfigured, busWritable, runsRoot, errors, warnings, repoStatus, projectProfile, ...(targetRepo ? { activeRuns: topActiveRuns, systemicFindings: topSystemicFindings } : {}), ...(topHudLines ? { hudLines: topHudLines, hud: topHudLines.join("\n") } : {}), providerHealth: { activeCount: cooldowns.length, cooldowns }, ...(recall ? { recall } : {}) });
  exitCli(ok ? 0 : 1);
}

const DISPATCH_TABLE = {
  "local-check": cmdLocalCheck,
  "read-changes": cmdReadChanges,
  "quick-check": cmdQuickCheck, "init-run": cmdInitRun, "update-state": cmdUpdateState, "log-decision": cmdLogDecision, "list-runs": cmdListRuns,
  recall: cmdRecall, finding: cmdFinding, "worktree-create": cmdWorktreeCreate, "cleanup-worktrees": cmdCleanupWorktrees,
  "sandbox-export": cmdSandboxExport, "sandbox-clean": cmdSandboxClean, "gate-tamper-diff": cmdGateTamperDiff,
  "recommend-models": cmdRecommendModels, "resolve-model": cmdResolveModel, "provider-health": cmdProviderHealth, doctor: cmdDoctor,
};

export async function dispatchCommand(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") usage();
    else if (DISPATCH_TABLE[cmd]) await DISPATCH_TABLE[cmd](rest);
    else failInvalidArgs(`未知子命令 "${cmd}"`, `支持的 15 个子命令：${Object.keys(SUBCOMMAND_SCHEMAS).join(", ")}`);
    return 0;
  } catch (err) {
    if (err instanceof CliExit) return err.exitCode;
    printErr(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return 1;
  }
}

let envMirror = null;
const envObjCache = new WeakMap();
function replaceProcessEnv(next) {
  const norm = process.platform === "win32" ? (k) => k.toLowerCase() : (k) => k;
  envMirror ??= new Map(Object.entries(process.env).filter(([, v]) => v !== undefined).map(([k, v]) => [norm(k), [k, v]]));
  let targetMap = envObjCache.get(next);
  if (!targetMap) envObjCache.set(next, (targetMap = new Map(Object.entries(next).filter(([, v]) => v != null).map(([k, v]) => [norm(k), [k, String(v)]]))));
  const undo = [];
  for (const [nk, [origK, curV]] of envMirror) if (!targetMap.has(nk)) { undo.push([nk, [origK, curV]]); delete process.env[origK]; envMirror.delete(nk); }
  for (const [nk, pair] of targetMap) {
    const cur = envMirror.get(nk);
    if (!cur || cur[1] !== pair[1]) { undo.push([nk, cur || null]); process.env[pair[0]] = pair[1]; envMirror.set(nk, pair); }
  }
  return () => {
    for (let i = undo.length - 1; i >= 0; i--) {
      const [nk, prev] = undo[i];
      const cur = envMirror.get(nk);
      if (!prev) { if (cur) delete process.env[cur[0]]; envMirror.delete(nk); } else { process.env[prev[0]] = prev[1]; envMirror.set(nk, prev); }
    }
  };
}

async function runInProcess(args, io) {
  const [stdout, stderr] = [[], []];
  const stdinText = io.stdin == null ? null : Buffer.isBuffer(io.stdin) ? io.stdin.toString("utf8") : String(io.stdin);
  const localIo = { writeOut: (t) => { stdout.push(t); io.stdout?.(t); }, writeErr: (t) => { stderr.push(t); io.stderr?.(t); }, readStdin: async () => stdinText ?? "", stdinIsTTY: () => stdinText === null };
  if (!io.env && !io.cwd) return { code: await ioStore.run(localIo, () => dispatchCommand(args.map(String))), stdout: stdout.join(""), stderr: stderr.join("") };
  const [prevCwd, restoreEnv] = [process.cwd(), io.env ? replaceProcessEnv(io.env) : null];
  if (io.cwd) clearRepoCaches({ keepIndex: true });
  try {
    if (io.cwd) process.chdir(io.cwd);
    return { code: await ioStore.run(localIo, () => dispatchCommand(args.map(String))), stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    if (io.cwd) try { process.chdir(prevCwd); } catch {}
    restoreEnv?.();
  }
}
export function run(args, io = {}) {
  if (!io.env && !io.cwd && exclusiveDepth === 0) return runInProcess(args, io);
  exclusiveDepth++;
  const task = runQueue.then(() => runInProcess(args, io)).finally(() => { exclusiveDepth--; });
  runQueue = task.then(() => {}, () => {});
  return task;
}
const isMainCliEntry = process.argv[1] && (() => { try { return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1])); } catch { return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } })();
if (isMainCliEntry) { const c = await dispatchCommand(process.argv.slice(2)); flushAppendPool(); process.exit(c); }
