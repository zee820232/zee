#!/usr/bin/env node
/**
 * zee-tool.mjs v5.4.0 — 精简高杠杆确定性 CLI 原语（15 核心子命令）
 *
 * 子命令：
 *   init-run <repoRoot> <slug> [--mode night|standard] [--conversation-id <cid>] [--ensure-git]
 *   update-state <busDir> [--status ...] [--mode ...] [--predicate ...] [--resume-next ...] [--conversation-id <cid>] [--budget '<json>'] [--unit-upsert '<json>'] [--units '<json-array>'] [--units-file <path|->] [--decision '<json>'] [--inc-delegates [N]] [--delegate-id <id>] [--inc-aborted [N]] [--worktree <path>] [--receipt <text>] [--allow-incomplete] [--require-report]
 *   log-decision <busDir> --unit <id> --phase <p> --decision <d> [--why <w>] [--evidence <e>] [--result <r>]
 *   list-runs [repoRoot | --repo <path> | --all] [--decisions] [--limit <N>] [--hud]
 *   recall --repo <path> [--topic <kw>] [--days <N>] [--limit <N>] [--transcripts-dir <dir>] [--include-superseded]
 *   finding <add|list|resolve> --repo <path> [--pattern <slug>] [--summary <text>] [--file <path>] [--severity P2|P1] [--note <text>] [--include-resolved]
 *   worktree-create <repoRoot> <slug> <lane> <baseRef> [--branch <name>] [--bus <busDir>] [--delegate-id <id>]
 *   cleanup-worktrees [repoRoot] [--base <ref>] [--prune-safe]
 *   sandbox-export --repo <repoRoot> [--sha <sha> | --working-tree] [--prefix rev|mut|probe|sim|retro|verify] [--mount-node-modules]
 *   sandbox-clean <sandboxDir>
 *   gate-tamper-diff --repo <repoRoot> [--base <ref>] [--head <ref> | --working-tree]
 *   recommend-models [--harness pi|t3|agy|codex|claude] [--budget large|medium|small] [--prefer-provider <id>] [--models '<json>'] [--models-file <path>]
 *   resolve-model [--harness pi|t3|agy|codex|claude] [--surface delegate_task|invoke_subagent|swarm|zee_subagent] --role <role> [--author-family <fam>] [--config <path>] [--repo <path>] [--bus <busDir>] [--unit <id>] [--delegate-id <id>] [--dry] [--allow-standalone] [--ignore-cooldown]
 *   provider-health [--clear [modelKey] | --record <modelKey> [--provider <p>] [--kind rate_limit|transient_5xx] [--reason <r>] [--ttl-ms <ms>]]
 *   doctor [--repo <path>] [--harness <h>] [--hud]
 *
 * 进程内调用：import { run } from "./zee-tool.mjs"; await run(["doctor"], { env, cwd, stdin })
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  assembleRoleBrief,
  checkBudgetGate,
  extractModelFamily,
  getInvalidProjectConfigWarning,
  getRunsRoot,
  isAllowedZeeTmpPath,
  isProtectedGateOrRiskPath,
  resolveDefaultMaxDelegates,
  verifyWorkerReceipt,
} from "./lib/guard-core.mjs";
import { cleanStaleTempFiles, withFileLock } from "./lib/fs-atomic.mjs";
import { renderCliHudSnapshot } from "./lib/hud-render.mjs";
import {
  countDelegateDispatch,
  createRunStateIfAbsent,
  hasRunState,
  isRunStale,
  listRunEntries,
  readRunState,
  runStatus,
  TERMINAL_RUN_STATUSES,
  withRunStateLock,
} from "./lib/run-store.mjs";
import {
  clearModelCooldown,
  getModelCooldown,
  listActiveCooldowns,
  mapRoleToSlotName,
  readProviderHealth,
  recordModelCooldown,
  resolveProviderHealthPath,
} from "./lib/provider-health.mjs";
import { clearProjectConfigCache, readProjectConfig, readZeeConfig, resolveZeeConfigPath } from "./lib/zee-config.mjs";
import {
  appendBusEvent,
  clearRepoCaches,
  detectHostConversationId,
  ensureNodeModulesMount,
  isWorktreeActiveLocked,
  listUnsavedWorktreeEntries,
  listUnsavedWorktreeEntriesAsync,
  redactSensitiveText,
  redactSensitiveValue,
  resolveRealPath,
  resolveRepoRunDir,
  resolveSafeWorktreeBranch,
  sanitizeSlug,
  stripAnsiAndControl,
  unmountNodeModulesLink,
} from "./lib/repo-utils.mjs";

const ZEE_VERSION = "5.4.0";

// 子命令只经 activeIo 输出和读 stdin；退出码用 CliExit 抛给入口，CLI 与进程内 run() 共用同一套子命令
class CliExit extends Error {
  constructor(code) {
    super(`zee-tool exit ${code}`);
    this.name = "CliExit";
    this.exitCode = code;
  }
}

const PROCESS_IO = Object.freeze({
  writeOut: (text) => process.stdout.write(text),
  writeErr: (text) => process.stderr.write(text),
  readStdin: async () => {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  },
  stdinIsTTY: () => Boolean(process.stdin.isTTY),
});
let activeIo = PROCESS_IO;
let runQueue = Promise.resolve();

function printOut(text) {
  activeIo.writeOut(`${text}\n`);
}

function printErr(text) {
  activeIo.writeErr(`${text}\n`);
}

function writeErrRaw(text) {
  activeIo.writeErr(String(text));
}

function exitCli(code) {
  throw new CliExit(code);
}
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_SKILLS_DIR = path.resolve(SCRIPT_DIR, "..", "..");
const SANDBOX_MARKER_FILE = ".zee-sandbox-marker";
const PROJECT_SKILLS_SUBDIRS = [
  path.join(".agents", "skills"),
  path.join(".pi", "skills"),
  path.join(".claude", "skills"),
  path.join(".cursor", "skills"),
];

const VALID_RUN_MODES = new Set(["standard", "night"]);
const VALID_RUN_STATUSES = new Set([
  "initialized",
  "planned",
  "running",
  "in_progress",
  "completed",
  "handoff",
  "blocked",
  "failed",
]);

const MULTI_VALUE_FLAGS = new Set(["unit-upsert", "fallback"]);

export const SUBCOMMAND_SCHEMAS = {
  "init-run": {
    valueFlags: ["mode", "conversation-id", "level", "predicate"],
    booleanFlags: ["ensure-git", "help"],
    maxPositional: 2,
  },
  "update-state": {
    valueFlags: [
      "bus",
      "status",
      "mode",
      "level",
      "predicate",
      "resume-next",
      "conversation-id",
      "budget",
      "unit-upsert",
      "units",
      "units-file",
      "decision",
      "fallback",
      "delegate-id",
      "worktree",
      "receipt",
      "stop-reason",
    ],
    optionalNumericFlags: ["inc-delegates", "inc-aborted"],
    booleanFlags: ["allow-incomplete", "require-report", "help"],
    maxPositional: 1,
  },
  "log-decision": {
    valueFlags: ["bus", "unit", "phase", "decision", "why", "evidence", "result"],
    booleanFlags: ["help"],
    maxPositional: 2,
  },
  "list-runs": {
    valueFlags: ["repo", "limit", "max-width"],
    booleanFlags: ["all", "decisions", "hud", "help"],
    maxPositional: 1,
  },
  recall: {
    valueFlags: ["repo", "topic", "days", "limit", "transcripts-dir"],
    booleanFlags: ["include-superseded", "help"],
    maxPositional: 1,
  },
  finding: {
    valueFlags: ["repo", "pattern", "summary", "file", "severity", "note"],
    booleanFlags: ["include-resolved", "help"],
    maxPositional: 1,
  },
  "worktree-create": {
    valueFlags: ["branch", "bus", "delegate-id", "role"],
    booleanFlags: ["ignore-budget", "help"],
    maxPositional: 4,
  },
  "cleanup-worktrees": {
    valueFlags: ["base", "repo"],
    booleanFlags: ["prune-safe", "help"],
    maxPositional: 1,
  },
  "sandbox-export": {
    valueFlags: ["repo", "sha", "prefix"],
    booleanFlags: ["working-tree", "mount-node-modules", "help"],
    maxPositional: 1,
  },
  "sandbox-clean": {
    valueFlags: ["dir"],
    booleanFlags: ["help"],
    maxPositional: 1,
  },
  "gate-tamper-diff": {
    valueFlags: ["repo", "base", "head", "bus"],
    booleanFlags: ["working-tree", "help"],
    maxPositional: 1,
  },
  "recommend-models": {
    valueFlags: ["harness", "budget", "prefer-provider", "models", "models-file"],
    booleanFlags: ["help"],
    maxPositional: 0,
  },
  "resolve-model": {
    valueFlags: ["harness", "surface", "role", "author-family", "config", "repo", "bus", "unit", "delegate-id"],
    booleanFlags: ["allow-standalone", "ignore-cooldown", "dry", "ignore-budget", "help"],
    maxPositional: 0,
  },
  "provider-health": {
    valueFlags: ["record", "provider", "kind", "reason", "ttl-ms", "error-snippet"],
    optionalValueFlags: ["clear"],
    booleanFlags: ["help"],
    maxPositional: 1,
  },
  doctor: {
    valueFlags: ["repo", "harness", "config", "max-width"],
    booleanFlags: ["hud", "help"],
    maxPositional: 1,
  },
};

function failInvalidArgs(error, hint = "", extra = {}) {
  printErr(
    JSON.stringify(
      {
        ok: false,
        code: "INVALID_ARGS",
        error,
        hint: hint || "请运行 node zee-tool.mjs --help 查看子命令参数说明",
        ...extra,
      },
      null,
      2,
    ),
  );
  exitCli(1);
}

function suggestClosestFlag(unknownKey, allowedFlags) {
  const clean = String(unknownKey || "").toLowerCase();
  for (const cand of allowedFlags) {
    if (cand.startsWith(clean) || clean.startsWith(cand)) return `--${cand}`;
  }
  const norm = clean.replace(/[-_]/g, "");
  for (const cand of allowedFlags) {
    const cNorm = cand.replace(/[-_]/g, "");
    if (cNorm === norm || cNorm.includes(norm) || norm.includes(cNorm)) return `--${cand}`;
  }
  return null;
}

function parseCommandFlags(subcmd, args) {
  const schema = SUBCOMMAND_SCHEMAS[subcmd];
  if (!schema) {
    failInvalidArgs(`未知子命令 "${subcmd}"`, `支持的子命令：${Object.keys(SUBCOMMAND_SCHEMAS).join(", ")}`);
  }
  const valueSet = new Set(schema.valueFlags || []);
  const boolSet = new Set(schema.booleanFlags || []);
  const optNumSet = new Set(schema.optionalNumericFlags || []);
  const optValSet = new Set(schema.optionalValueFlags || []);
  const allAllowed = [...valueSet, ...boolSet, ...optNumSet, ...optValSet].filter((k) => k !== "help");

  const flags = {};
  const positional = [];
  let endOfFlags = false;

  const assignValueFlag = (key, val) => {
    if (MULTI_VALUE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = flags[key] !== undefined ? [flags[key]] : [];
      flags[key].push(val);
    } else {
      flags[key] = val;
    }
  };

  const rejectUnknownFlag = (rawKey) => {
    const suggestion = suggestClosestFlag(rawKey, allAllowed);
    const hintParts = [];
    if (suggestion) hintParts.push(`你是否想输入 ${suggestion}？`);
    if (allAllowed.length > 0) hintParts.push(`${subcmd} 允许的参数：${allAllowed.map((f) => `--${f}`).join(", ")}`);
    failInvalidArgs(`子命令 "${subcmd}" 不支持未知参数 "--${rawKey}"`, hintParts.join(" "), { subcommand: subcmd, flag: `--${rawKey}` });
  };

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (endOfFlags) {
      positional.push(token);
      continue;
    }
    if (token === "--") {
      endOfFlags = true;
      continue;
    }
    if (token === "-h") {
      flags.help = true;
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (!valueSet.has(key) && !boolSet.has(key) && !optNumSet.has(key) && !optValSet.has(key)) {
          rejectUnknownFlag(key);
        }
        if (boolSet.has(key)) {
          if (val === "true" || val === "1") flags[key] = true;
          else if (val === "false" || val === "0") flags[key] = false;
          else failInvalidArgs(`布尔参数 "--${key}" 不接受值 "${val}"`, `请直接传入 --${key}`);
        } else if (optNumSet.has(key)) {
          const n = Number(val);
          if (!Number.isFinite(n) || n < 0) failInvalidArgs(`参数 "--${key}" 需要非负整数，实际为 "${val}"`);
          flags[key] = (Number(flags[key]) || 0) + (n || 1);
        } else {
          assignValueFlag(key, val);
        }
      } else {
        const key = token.slice(2);
        if (!valueSet.has(key) && !boolSet.has(key) && !optNumSet.has(key) && !optValSet.has(key)) {
          rejectUnknownFlag(key);
        }
        const next = args[i + 1];
        const nextIsFlag = typeof next === "string" && (next === "-h" || (next.startsWith("--") && next.length > 2));
        if (boolSet.has(key)) {
          flags[key] = true;
        } else if (optNumSet.has(key)) {
          if (next !== undefined && /^\d+$/.test(next)) {
            flags[key] = (Number(flags[key]) || 0) + Number(next);
            i += 1;
          } else {
            flags[key] = (Number(flags[key]) || 0) + 1;
          }
        } else if (optValSet.has(key)) {
          if (next !== undefined && !nextIsFlag) {
            assignValueFlag(key, next);
            i += 1;
          } else {
            flags[key] = true;
          }
        } else if (valueSet.has(key)) {
          // 允许 stdin 占位符 "-" 作为合法参数值，但拒绝缺失或紧跟另一个 --flag
          if (next === undefined || nextIsFlag) {
            failInvalidArgs(`参数 "--${key}" 缺少必填参数值`, `用法示例：--${key} <value>`, { subcommand: subcmd, flag: `--${key}` });
          }
          assignValueFlag(key, next);
          i += 1;
        }
      }
    } else if (token.startsWith("-") && token !== "-") {
      failInvalidArgs(`子命令 "${subcmd}" 不支持短参数 "${token}"`, "请使用完整双横线参数（如 --help）", { subcommand: subcmd, flag: token });
    } else {
      positional.push(token);
    }
  }

  if (!flags.help && typeof schema.maxPositional === "number" && positional.length > schema.maxPositional) {
    failInvalidArgs(
      `子命令 "${subcmd}" 位置参数过多（最多 ${schema.maxPositional} 个，实际收到 ${positional.length} 个: ${positional.join(", ")}）`,
      `请检查是否漏写了参数名前缀 "--"`,
      { subcommand: subcmd },
    );
  }

  return { flags, positional };
}

function normalizeHarnessName(raw) {
  const low = String(raw || "").trim().toLowerCase();
  if (!low) return "local";
  if (low === "agy" || low === "antigravity") return "antigravity";
  if (low === "t3" || low === "t3code" || low === "t3-code") return "t3";
  if (low === "pi") return "pi";
  if (low === "codex") return "codex";
  if (low === "claude" || low === "claudecode" || low === "claude-code") return "claude";
  if (low === "cursor") return "cursor";
  return low;
}

function getHarnessKeys(harness) {
  const h = normalizeHarnessName(harness);
  return h === "antigravity" ? ["agy", "antigravity"] : [h];
}

function detectActiveHarness() {
  if (process.env.PI_CODING_AGENT === "true" || process.env.AI_AGENT === "pi") return "pi";
  if (process.env.T3CODE_THREAD_ID || process.env.T3_ACP_MCP_ENDPOINT || process.env.T3_ACP_MCP_NODE) return "t3";
  if (process.env.ANTIGRAVITY_CLI || process.env.ANTIGRAVITY_AGENT || process.env.PLUGIN_ROOT?.includes(`${path.sep}.gemini${path.sep}`)) {
    return "antigravity";
  }
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE) return "claude";
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SANDBOX) return "codex";
  const norm = path.resolve(SOURCE_SKILLS_DIR);
  if (norm.includes(`${path.sep}.pi${path.sep}`)) return "pi";
  if (norm.includes(`${path.sep}.claude${path.sep}`)) return "claude";
  if (norm.includes(`${path.sep}.gemini${path.sep}`)) return "antigravity";
  if (norm.includes(`${path.sep}.codex${path.sep}`)) return "codex";
  if (norm.includes(`${path.sep}.cursor${path.sep}`)) return "cursor";
  return "local";
}

function detectRuntimeProvider() {
  if (process.env.ANTIGRAVITY_AGENT || process.env.ANTIGRAVITY_CLI) return "antigravity";
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE) return "claude";
  if (process.env.CODEX_THREAD_ID || process.env.CODEX_SANDBOX) return "codex";
  return null;
}

function usage() {
  printOut(`zee-tool.mjs v${ZEE_VERSION} — zee 核心确定性原语（宿主: ${detectActiveHarness()}）

可用命令：
  init-run <repoRoot> <slug> [--mode night|standard] [--conversation-id <cid>] [--ensure-git]
  update-state <busDir> [--status <s>] [--mode <m>] [--predicate <p>] [--resume-next <r>] [--conversation-id <cid>] [--budget '<json>'] [--unit-upsert '<json>'] [--units '<json-array>'] [--units-file <path|->] [--decision '<json>'] [--inc-delegates [N]] [--delegate-id <id>] [--inc-aborted [N]] [--worktree <path>] [--receipt <text>] [--allow-incomplete] [--require-report]
  log-decision <busDir> --unit <id> --phase <p> --decision <d> [--why <w>] [--evidence <e>] [--result <r>]
  list-runs [repoRoot | --repo <path> | --all] [--decisions] [--limit <N>] [--hud]
  recall --repo <path> [--topic <kw>] [--days <N>] [--limit <N>] [--transcripts-dir <dir>] [--include-superseded]
  finding <add|list|resolve> --repo <path> [--pattern <slug>] [--summary <text>] [--file <path>] [--severity P2|P1] [--note <text>] [--include-resolved]
  worktree-create <repoRoot> <slug> <lane> <baseRef> [--branch <name>] [--bus <busDir>] [--delegate-id <id>]
  cleanup-worktrees [repoRoot] [--base <ref>] [--prune-safe]
  sandbox-export --repo <repoRoot> [--sha <sha> | --working-tree] [--prefix rev|mut|probe|sim|retro|verify] [--mount-node-modules]
  sandbox-clean <sandboxDir>
  gate-tamper-diff --repo <repoRoot> [--base <ref>] [--head <ref> | --working-tree]
  recommend-models [--harness pi|t3|agy|codex|claude] [--budget large|medium|small] [--prefer-provider <id>] [--models '<json>'] [--models-file <path>]
  resolve-model [--harness pi|t3|agy|codex|claude] [--surface delegate_task|invoke_subagent|swarm|zee_subagent] --role <role> [--author-family <fam>] [--config <path>] [--repo <path>] [--bus <busDir>] [--unit <id>] [--delegate-id <id>] [--dry] [--allow-standalone] [--ignore-cooldown]
  provider-health [--clear [modelKey] | --record <modelKey> [--provider <p>] [--kind rate_limit|transient_5xx] [--reason <r>] [--ttl-ms <ms>]]
  doctor [--repo <path>] [--harness <h>] [--hud]`);
}

const TSV_HEADER = "ts\tunit\tphase\tdecision\twhy\tevidence\tresult\n";

function cleanTsvField(val) {
  const cleaned = redactSensitiveText(stripAnsiAndControl(val ?? "")).replace(/[\t\r\n]+/g, " ").trim();
  if (cleaned && cleaned !== "-" && /^[=+\-@]/.test(cleaned)) return `'${cleaned}`;
  return cleaned;
}

function appendDecisionRow(busDir, entry) {
  const tsvPath = path.join(busDir, "decisions.tsv");
  const out = withFileLock(tsvPath, () => {
    fs.mkdirSync(busDir, { recursive: true });
    if (!fs.existsSync(tsvPath)) fs.writeFileSync(tsvPath, TSV_HEADER, "utf8");
    const rowObj = {
      ts: new Date().toISOString(),
      unit: cleanTsvField(entry.unit || "-"),
      phase: cleanTsvField(entry.phase || "-"),
      decision: cleanTsvField(entry.decision || ""),
      why: cleanTsvField(entry.why || "-"),
      evidence: cleanTsvField(entry.evidence || "-"),
      result: cleanTsvField(entry.result || "-"),
    };
    const row = `${rowObj.ts}\t${rowObj.unit}\t${rowObj.phase}\t${rowObj.decision}\t${rowObj.why}\t${rowObj.evidence}\t${rowObj.result}\n`;
    fs.appendFileSync(tsvPath, row, "utf8");
    return { tsvPath, row: rowObj };
  });
  appendBusEvent(busDir, {
    type: "decision_logged",
    unit: out.row.unit,
    phase: out.row.phase,
    decision: out.row.decision,
    result: out.row.result,
  });
  return out;
}

function computeSkillsDigest() {
  const hash = crypto.createHash("sha256");
  for (const rel of ["SKILL.md", "principles.md"]) {
    const p = path.join(SOURCE_SKILLS_DIR, "zee", rel);
    if (fs.existsSync(p)) {
      try {
        hash.update(fs.readFileSync(p));
      } catch {}
    }
  }
  return hash.digest("hex").slice(0, 8);
}

function captureRepoDirtyFiles(absRepo) {
  try {
    const raw = execFileSync("git", ["-C", absRepo, "-c", "core.quotepath=false", "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return raw
      .split(/\r?\n/)
      .map((l) => l.slice(3).trim())
      .filter(Boolean)
      .map((f) => {
        const arrowIdx = f.indexOf(" -> ");
        return (arrowIdx >= 0 ? f.slice(arrowIdx + 4) : f).replace(/^"|"$/g, "").replace(/\\/g, "/");
      });
  } catch {
    return [];
  }
}

function ensureGitBaseline(absRepo) {
  fs.mkdirSync(absRepo, { recursive: true });
  let initializedGit = false;
  let createdBaselineCommit = false;
  let isGit = false;
  try {
    execFileSync("git", ["-C", absRepo, "rev-parse", "--git-dir"], { stdio: ["ignore", "pipe", "pipe"] });
    isGit = true;
  } catch {}
  if (!isGit) {
    execFileSync("git", ["-C", absRepo, "init", "-q"], { stdio: ["ignore", "pipe", "pipe"] });
    initializedGit = true;
  }
  let hasHead = false;
  try {
    execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
    hasHead = true;
  } catch {}
  if (!hasHead) {
    // 使用 mktree + commit-tree + update-ref 创建纯空基线提交，绝不误吞用户已暂存在 index 中的文件
    const emptyTree = execFileSync("git", ["-C", absRepo, "mktree"], {
      input: "",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    const commitSha = execFileSync(
      "git",
      ["-C", absRepo, "commit-tree", emptyTree, "-m", "chore: bootstrap zee baseline"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "zee",
          GIT_AUTHOR_EMAIL: "zee@local",
          GIT_COMMITTER_NAME: "zee",
          GIT_COMMITTER_EMAIL: "zee@local",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
    execFileSync("git", ["-C", absRepo, "update-ref", "HEAD", commitSha], { stdio: ["ignore", "pipe", "pipe"] });
    createdBaselineCommit = true;
  }
  return { initializedGit, createdBaselineCommit };
}

function normalizeLanePath(rawPath) {
  return String(rawPath || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+\*\*$/, "")
    .replace(/\/+\*$/, "")
    .replace(/\/+$/, "");
}

function lanesOverlap(fileA, fileB) {
  const a = normalizeLanePath(fileA);
  const b = normalizeLanePath(fileB);
  if (!a || !b) return false;
  const cmpA = process.platform === "win32" ? a.toLowerCase() : a;
  const cmpB = process.platform === "win32" ? b.toLowerCase() : b;
  return cmpA === cmpB || cmpA.startsWith(`${cmpB}/`) || cmpB.startsWith(`${cmpA}/`);
}

const UNIT_DONE_STATUSES = new Set(["done", "completed", "passed", "skipped"]);
const UNIT_ACTIVE_STATUSES = new Set(["in_progress", "running", "active"]);

function analyzeUnitGraph(rawUnits) {
  const units = Array.isArray(rawUnits) ? rawUnits.filter((u) => u && typeof u === "object" && u.id) : [];
  if (units.length === 0) {
    return {
      ok: true,
      laneCollisions: [],
      readyParallelBatch: [],
      allRemainingBlocked: false,
    };
  }

  const unitMap = new Map();
  for (const u of units) {
    unitMap.set(String(u.id), u);
  }

  const getDeps = (u) => {
    if (!u || !u.dependsOn) return [];
    const list = Array.isArray(u.dependsOn) ? u.dependsOn : [u.dependsOn];
    return list.map((d) => String(d || "").trim()).filter(Boolean);
  };

  for (const u of units) {
    const uid = String(u.id);
    for (const depId of getDeps(u)) {
      if (!unitMap.has(depId)) {
        return {
          ok: false,
          code: "DANGLING_DEPENDENCY",
          error: `单元 "${uid}" 的 dependsOn 引用了不存在的单元 "${depId}"`,
        };
      }
      if (depId === uid) {
        return {
          ok: false,
          code: "DEPENDENCY_CYCLE",
          error: `检测到单元自依赖环：${uid} -> ${uid}`,
        };
      }
    }
  }

  // 3-color DFS 环检测
  const color = new Map();
  const stack = [];
  const dfsCycle = (uid) => {
    color.set(uid, 1);
    stack.push(uid);
    const u = unitMap.get(uid);
    for (const depId of getDeps(u)) {
      const c = color.get(depId) || 0;
      if (c === 1) {
        const idx = stack.indexOf(depId);
        const cyclePath = [...stack.slice(idx >= 0 ? idx : 0), depId];
        return cyclePath;
      }
      if (c === 0) {
        const found = dfsCycle(depId);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(uid, 2);
    return null;
  };

  for (const u of units) {
    const uid = String(u.id);
    if (!color.has(uid)) {
      const cyclePath = dfsCycle(uid);
      if (cyclePath) {
        return {
          ok: false,
          code: "DEPENDENCY_CYCLE",
          error: `检测到单元依赖环：${cyclePath.join(" -> ")}`,
        };
      }
    }
  }

  // 可达性缓存（用于判断两单元是否存在拓扑先后约束）
  const reachMemo = new Map();
  const getAncestors = (uid) => {
    if (reachMemo.has(uid)) return reachMemo.get(uid);
    const anc = new Set();
    const u = unitMap.get(uid);
    for (const depId of getDeps(u)) {
      anc.add(depId);
      for (const deeper of getAncestors(depId)) anc.add(deeper);
    }
    reachMemo.set(uid, anc);
    return anc;
  };

  const getFiles = (u) => {
    const raw = Array.isArray(u?.files) ? u.files : Array.isArray(u?.fileLane) ? u.fileLane : [];
    return raw.map((f) => String(f || "").trim()).filter(Boolean);
  };

  // 同波次无拓扑依赖单元间的 files[] 重叠碰撞检测
  const laneCollisions = [];
  const activeOrPending = units.filter((u) => !UNIT_DONE_STATUSES.has(String(u.status || "pending").toLowerCase()));
  for (let i = 0; i < activeOrPending.length; i++) {
    for (let j = i + 1; j < activeOrPending.length; j++) {
      const uA = activeOrPending[i];
      const uB = activeOrPending[j];
      const idA = String(uA.id);
      const idB = String(uB.id);
      if (getAncestors(idA).has(idB) || getAncestors(idB).has(idA)) continue;
      if (uA.wave !== undefined && uB.wave !== undefined && String(uA.wave) !== String(uB.wave)) continue;

      const filesA = getFiles(uA);
      const filesB = getFiles(uB);
      if (filesA.length === 0 || filesB.length === 0) continue;

      const overlaps = [];
      for (const fa of filesA) {
        for (const fb of filesB) {
          if (lanesOverlap(fa, fb)) {
            const label = normalizeLanePath(fa).length >= normalizeLanePath(fb).length ? normalizeLanePath(fa) : normalizeLanePath(fb);
            if (!overlaps.includes(label)) overlaps.push(label);
          }
        }
      }
      if (overlaps.length > 0) {
        laneCollisions.push({ units: [idA, idB], files: overlaps });
      }
    }
  }

  // 计算可立即启动且文件车道互不冲突的并行批次 readyParallelBatch
  const readyCandidates = [];
  const activeUnits = [];
  for (const u of units) {
    const stLow = String(u.status || "pending").toLowerCase();
    if (UNIT_ACTIVE_STATUSES.has(stLow)) {
      activeUnits.push(u);
      continue;
    }
    if (stLow !== "pending") continue;
    const deps = getDeps(u);
    const allDepsDone = deps.every((depId) => {
      const depUnit = unitMap.get(depId);
      return Boolean(depUnit && UNIT_DONE_STATUSES.has(String(depUnit.status || "").toLowerCase()));
    });
    if (allDepsDone) readyCandidates.push(u);
  }

  const occupiedFiles = [];
  for (const act of activeUnits) {
    occupiedFiles.push(...getFiles(act));
  }
  const readyParallelBatch = [];
  for (const cand of readyCandidates) {
    const cFiles = getFiles(cand);
    const collidesWithBatch = cFiles.some((cf) => occupiedFiles.some((of) => lanesOverlap(cf, of)));
    if (!collidesWithBatch) {
      readyParallelBatch.push(String(cand.id));
      occupiedFiles.push(...cFiles);
    }
  }

  const unfinished = units.filter((u) => !UNIT_DONE_STATUSES.has(String(u.status || "pending").toLowerCase()));
  const allRemainingBlocked =
    unfinished.length > 0 && activeUnits.length === 0 && readyCandidates.length === 0;

  return {
    ok: true,
    laneCollisions,
    readyParallelBatch,
    allRemainingBlocked,
  };
}

function cmdInitRun(args) {
  const { flags, positional } = parseCommandFlags("init-run", args);
  if (flags.help) { usage(); return; }
  const [repoPath, slug] = positional;
  if (!repoPath || !slug) {
    failInvalidArgs(
      "init-run 缺少必填参数 <repoRoot> 或 <slug>",
      "用法：init-run <仓库路径> <任务名> [--mode night|standard] [--conversation-id <cid>] [--ensure-git]",
    );
  }
  const mode = typeof flags.mode === "string" && flags.mode.trim() ? flags.mode.trim().toLowerCase() : "standard";
  if (!VALID_RUN_MODES.has(mode)) {
    failInvalidArgs(`非法 --mode "${flags.mode}"`, "可选值：standard | night");
  }

  const absRepo = path.resolve(repoPath);
  let gitBootstrap = null;
  if (flags["ensure-git"]) {
    gitBootstrap = ensureGitBaseline(absRepo);
  }
  const cleanSlug = sanitizeSlug(slug);
  const busDir = path.join(resolveRepoRunDir(getRunsRoot(), absRepo), cleanSlug);
  fs.mkdirSync(path.join(busDir, "artifacts"), { recursive: true });
  fs.mkdirSync(path.join(busDir, "screenshots"), { recursive: true });

  const explicitCidRaw = typeof flags["conversation-id"] === "string" ? flags["conversation-id"].trim().toLowerCase() : "";
  const explicitlyClearedCid = explicitCidRaw === "none" || explicitCidRaw === "null";
  const resolvedCid = detectHostConversationId(flags["conversation-id"]);
  const skillsDigest = computeSkillsDigest();
  const activeHarness = detectActiveHarness();

  const statePath = path.join(busDir, "state.json");
  cleanStaleTempFiles(busDir);
  const { state: createdRunState } = createRunStateIfAbsent(busDir, () => {
    const nowIso = new Date().toISOString();
    return redactSensitiveValue({
      version: 1,
      runId: crypto.randomUUID(),
      zeeVersion: ZEE_VERSION,
      skillsDigest,
      repoRoot: absRepo,
      slug: cleanSlug,
      busDir,
      activeHarness,
      conversationId: resolvedCid,
      ...(explicitlyClearedCid ? { conversationIdExplicitlyCleared: true } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
      mode,
      level: typeof flags.level === "string" ? flags.level : null,
      predicate: typeof flags.predicate === "string" ? flags.predicate : null,
      resumeNext: null,
      budget: { maxDelegates: resolveDefaultMaxDelegates(mode) },
      units: [],
      readyParallelBatch: [],
      allRemainingBlocked: false,
      laneCollisions: [],
      delegatesDispatched: 0,
      usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
      fallbacksUsed: [],
      baselineDirtyFiles: captureRepoDirtyFiles(absRepo),
      status: "initialized",
    });
  });
  const tsvPath = path.join(busDir, "decisions.tsv");
  withFileLock(tsvPath, () => {
    if (!fs.existsSync(tsvPath)) fs.writeFileSync(tsvPath, TSV_HEADER, "utf8");
  });
  appendBusEvent(busDir, {
    type: "init_run",
    runId: createdRunState?.runId || null,
    zeeVersion: ZEE_VERSION,
    skillsDigest,
    slug: cleanSlug,
    mode,
    activeHarness,
    conversationId: createdRunState?.conversationId ?? resolvedCid,
  });
  printOut(JSON.stringify({
    ok: true,
    activeHarness,
    runId: createdRunState?.runId || null,
    zeeVersion: ZEE_VERSION,
    skillsDigest,
    conversationId: createdRunState?.conversationId ?? resolvedCid,
    busDir,
    statePath,
    tsvPath,
    ...(gitBootstrap ? { gitBootstrap } : {}),
  }, null, 2));
}

async function cmdUpdateState(args) {
  const { flags, positional } = parseCommandFlags("update-state", args);
  if (flags.help) { usage(); return; }
  const busDir = flags.bus || positional[0];
  if (!busDir) {
    failInvalidArgs(
      "update-state 缺少 <busDir>",
      "用法：update-state <总线目录> [--status <s>] [--mode <m>] [--resume-next <r>] ...",
    );
  }
  if (typeof flags.status === "string") {
    const rawStatus = flags.status.trim().toLowerCase();
    if (rawStatus === "done") {
      failInvalidArgs(
        '非法状态 "--status done"（任务级状态不支持 done）',
        '请改用 "--status completed"（合法状态枚举：initialized | planned | running | in_progress | completed | handoff | blocked | failed）',
      );
    }
    if (!VALID_RUN_STATUSES.has(rawStatus)) {
      failInvalidArgs(
        `非法状态 "--status ${flags.status}"`,
        `合法状态枚举：${[...VALID_RUN_STATUSES].join(" | ")}`,
      );
    }
    flags.status = rawStatus;
  }
  if (typeof flags.mode === "string") {
    const rawMode = flags.mode.trim().toLowerCase();
    if (!VALID_RUN_MODES.has(rawMode)) {
      failInvalidArgs(`非法 "--mode ${flags.mode}"`, "合法模式枚举：standard | night");
    }
    flags.mode = rawMode;
  }

  const statePath = path.join(busDir, "state.json");
  const exitStateNotFound = () => {
    printErr(JSON.stringify({ ok: false, code: "STATE_NOT_FOUND", error: `更新失败：未找到 ${statePath}，请先运行 init-run` }));
    exitCli(1);
  };
  if (!hasRunState(busDir)) exitStateNotFound();

  // 所有 JSON 解析与 Schema 校验前置到 withFileLock 之外，杜绝异常退出泄漏 .lock 或部分写
  let unitsFromFile = null;
  if (typeof flags["units-file"] === "string" && flags["units-file"].trim()) {
    const fileArg = flags["units-file"].trim();
    const rawUnitsText = fileArg === "-" ? await readStdinText() : fs.readFileSync(path.resolve(fileArg), "utf8");
    const parsedUnits = JSON.parse(String(rawUnitsText || "").replace(/^\uFEFF/, ""));
    if (!Array.isArray(parsedUnits)) {
      failInvalidArgs("--units-file 内容必须是 JSON 数组");
    }
    unitsFromFile = parsedUnits;
  }

  let budgetObj = null;
  if (typeof flags.budget === "string") {
    budgetObj = JSON.parse(flags.budget);
    if (!budgetObj || typeof budgetObj !== "object" || Array.isArray(budgetObj)) {
      failInvalidArgs("--budget 必须是 JSON 对象");
    }
  }

  const parsedUnitsToUpsert = [];
  const validateUnit = (u) => {
    if (!u || typeof u !== "object" || Array.isArray(u) || !u.id) {
      failInvalidArgs("--unit-upsert / --units 对象必须包含 id 字段");
    }
    parsedUnitsToUpsert.push(u);
  };

  if (Array.isArray(unitsFromFile)) unitsFromFile.forEach(validateUnit);
  if (typeof flags.units === "string") {
    const arr = JSON.parse(flags.units);
    if (!Array.isArray(arr)) {
      failInvalidArgs("--units 必须是 JSON 数组");
    }
    arr.forEach(validateUnit);
  }
  const singleUpserts = Array.isArray(flags["unit-upsert"])
    ? flags["unit-upsert"]
    : typeof flags["unit-upsert"] === "string"
      ? [flags["unit-upsert"]]
      : [];
  for (const rawUnit of singleUpserts) {
    if (typeof rawUnit === "string") validateUnit(JSON.parse(rawUnit));
  }

  let parsedDecision = null;
  if (typeof flags.decision === "string") {
    parsedDecision = JSON.parse(flags.decision);
    if (!parsedDecision || typeof parsedDecision !== "object" || Array.isArray(parsedDecision) || !parsedDecision.decision) {
      failInvalidArgs("--decision 必须是包含 decision 字段的 JSON 对象");
    }
  }

  const receiptWarnings = [];
  let validationError = null;

  const stateMissing = Symbol("state-missing");
  const st = withRunStateLock(busDir, (next, commit) => {
    cleanStaleTempFiles(busDir);
    const prevMode = next.mode;
    if (typeof flags.status === "string") next.status = flags.status;
    if (typeof flags.mode === "string") next.mode = flags.mode;
    if (typeof flags.level === "string") next.level = flags.level;
    if (typeof flags.predicate === "string") next.predicate = flags.predicate;
    if (typeof flags["stop-reason"] === "string") next.stopReason = flags["stop-reason"].trim() || null;

    if (typeof flags["conversation-id"] === "string") {
      const rawCidLow = flags["conversation-id"].trim().toLowerCase();
      if (rawCidLow === "none" || rawCidLow === "null") {
        next.conversationId = null;
        next.conversationIdExplicitlyCleared = true;
      } else {
        next.conversationId = detectHostConversationId(flags["conversation-id"]);
        delete next.conversationIdExplicitlyCleared;
      }
    } else if (!next.conversationId && !next.conversationIdExplicitlyCleared) {
      const autoCid = detectHostConversationId(undefined);
      if (autoCid) next.conversationId = autoCid;
    }

    if (typeof flags["resume-next"] === "string") {
      next.resumeNext = flags["resume-next"] === "null" ? null : flags["resume-next"];
    }

    const delegateId = typeof flags["delegate-id"] === "string" && flags["delegate-id"].trim() ? flags["delegate-id"].trim() : "";
    if (flags["inc-delegates"] || delegateId) {
      if (!Array.isArray(next.countedDelegateIds)) next.countedDelegateIds = [];
      if (!(delegateId && next.countedDelegateIds.includes(delegateId))) {
        const inc = flags["inc-delegates"] ? Number(flags["inc-delegates"]) || 1 : 1;
        next.delegatesDispatched = (Number(next.delegatesDispatched) || 0) + inc;
        if (delegateId) {
          next.countedDelegateIds.push(delegateId);
          if (next.countedDelegateIds.length > 200) next.countedDelegateIds = next.countedDelegateIds.slice(-200);
        }
      }
    }
    if (flags["inc-aborted"]) next.abortedDelegates = (Number(next.abortedDelegates) || 0) + (Number(flags["inc-aborted"]) || 1);
    if (budgetObj) {
      const mergedBudget = { ...(next.budget && typeof next.budget === "object" ? next.budget : {}), ...budgetObj };
      if (budgetObj.maxSubagents !== undefined && budgetObj.maxDelegates === undefined) {
        mergedBudget.maxDelegates = budgetObj.maxSubagents;
      }
      next.budget = mergedBudget;
    } else if (typeof flags.mode === "string" && flags.mode !== prevMode) {
      const curMax = next.budget?.maxDelegates;
      if (curMax === undefined || curMax === resolveDefaultMaxDelegates(prevMode)) {
        next.budget = { ...(next.budget && typeof next.budget === "object" ? next.budget : {}), maxDelegates: resolveDefaultMaxDelegates(next.mode) };
      }
    }

    const fallbacks = Array.isArray(flags.fallback) ? flags.fallback : typeof flags.fallback === "string" ? [flags.fallback] : [];
    for (const fb of fallbacks) {
      if (typeof fb === "string" && fb.trim()) {
        if (!Array.isArray(next.fallbacksUsed)) next.fallbacksUsed = [];
        if (!next.fallbacksUsed.includes(fb)) next.fallbacksUsed.push(fb);
      }
    }

    const maxFailuresPerUnit = Math.max(1, Number(next?.budget?.maxFailuresPerUnit) || 2);

    for (const rawUnitObj of parsedUnitsToUpsert) {
      if (!Array.isArray(next.units)) next.units = [];
      const idx = next.units.findIndex((u) => u && u.id === rawUnitObj.id);
      const prevUnit = idx >= 0 ? next.units[idx] : null;
      const unitObj = { ...rawUnitObj };

      const inlineReceipt =
        typeof unitObj.receipt === "string"
          ? unitObj.receipt
          : typeof unitObj.outputText === "string"
            ? unitObj.outputText
            : typeof flags.receipt === "string" && parsedUnitsToUpsert.length === 1
              ? flags.receipt
              : null;
      const inlineWorktree =
        typeof unitObj.worktree === "string"
          ? unitObj.worktree
          : typeof unitObj.worktreePath === "string"
            ? unitObj.worktreePath
            : typeof flags.worktree === "string" && parsedUnitsToUpsert.length === 1
              ? flags.worktree
              : null;
      delete unitObj.outputText;

      const merged = { ...(prevUnit || {}), ...unitObj, updatedAt: new Date().toISOString() };
      const incomingStatusLow = String(unitObj.status ?? "").toLowerCase();
      let failures = Number(prevUnit?.failures) || 0;
      if (unitObj.failures !== undefined) {
        failures = Math.max(0, Number(unitObj.failures) || 0);
      } else if (incomingStatusLow === "failed") {
        failures += 1;
      }
      merged.failures = failures;

      const mergedStatusLow = String(merged.status || "pending").toLowerCase();
      if (failures >= maxFailuresPerUnit && !UNIT_DONE_STATUSES.has(mergedStatusLow)) {
        merged.status = "blocked";
        if (!merged.blockedReason) merged.blockedReason = `unit_failures_exhausted(${failures}/${maxFailuresPerUnit})`;
      }

      if (inlineReceipt !== null || inlineWorktree !== null) {
        const receiptCheck = verifyWorkerReceipt({
          role: merged.role || "coder",
          outputText: inlineReceipt || "",
          worktreePath: inlineWorktree || undefined,
        });
        merged.lastReceipt = {
          ok: receiptCheck.ok,
          status: receiptCheck.status,
          verdict: receiptCheck.verdict,
          warningsCount: receiptCheck.warnings.length,
        };
        for (const w of receiptCheck.warnings) {
          receiptWarnings.push(`[${merged.id}] ${w}`);
        }
      }

      if (idx >= 0) next.units[idx] = merged;
      else next.units.push(merged);
    }

    if (parsedUnitsToUpsert.length === 0 && (typeof flags.receipt === "string" || typeof flags.worktree === "string")) {
      const receiptCheck = verifyWorkerReceipt({
        role: "coder",
        outputText: typeof flags.receipt === "string" ? flags.receipt : "",
        worktreePath: typeof flags.worktree === "string" ? flags.worktree : undefined,
      });
      receiptWarnings.push(...receiptCheck.warnings);
    }

    // P1-2: 最小图确定性校验（悬空依赖、依赖环、车道碰撞、并行就绪集与全阻塞判定）
    const graphAnalysis = analyzeUnitGraph(next.units);
    if (!graphAnalysis.ok) {
      validationError = { ok: false, code: graphAnalysis.code, error: graphAnalysis.error };
      return null;
    }
    next.laneCollisions = graphAnalysis.laneCollisions;
    next.readyParallelBatch = graphAnalysis.readyParallelBatch;
    next.allRemainingBlocked = graphAnalysis.allRemainingBlocked;

    // P0-1: 完成前置硬闸门
    if (next.status === "completed" && !flags["allow-incomplete"]) {
      const units = Array.isArray(next.units) ? next.units : [];
      if (units.length > 0) {
        const unfinished = units.filter((u) => {
          const s = String(u?.status || "pending").toLowerCase();
          return s === "pending" || UNIT_ACTIVE_STATUSES.has(s);
        });
        if (unfinished.length > 0) {
          validationError = {
            ok: false,
            code: "INCOMPLETE_UNITS",
            error: `拒绝标记 completed：尚有 ${unfinished.length} 个未完结单元 (${unfinished.map((u) => `${u.id}:${u.status}`).join(", ")})`,
            hint: "请先完成所有单元或将其标记为 blocked 后转为 handoff（测试强行跳过可传 --allow-incomplete）",
          };
          return null;
        }
      }
      if ((units.length > 0 && next.mode === "night") || flags["require-report"]) {
        const reportPath = path.join(busDir, "morning-report.md");
        let reportNonEmpty = false;
        try {
          reportNonEmpty = fs.existsSync(reportPath) && fs.readFileSync(reportPath, "utf8").trim().length > 0;
        } catch {}
        if (!reportNonEmpty) {
          validationError = {
            ok: false,
            code: "MISSING_MORNING_REPORT",
            error: `拒绝标记 night 任务为 completed：缺少非空晨报文件 ${reportPath}`,
            hint: "请先在 <busDir>/morning-report.md 写出过夜总结与证据晨报，再将状态置为 completed",
          };
          return null;
        }
      }
    }

    return commit(redactSensitiveValue(next));
  }, { missing: stateMissing });

  if (st === stateMissing) exitStateNotFound();
  if (validationError) {
    printErr(JSON.stringify(validationError, null, 2));
    exitCli(1);
  }

  if (parsedDecision) appendDecisionRow(busDir, parsedDecision);
  appendBusEvent(busDir, {
    type: "update_state",
    status: st.status,
    mode: st.mode,
    unitsCount: Array.isArray(st.units) ? st.units.length : 0,
    readyParallelBatch: st.readyParallelBatch,
    allRemainingBlocked: st.allRemainingBlocked,
    ...(receiptWarnings.length > 0 ? { receiptWarnings } : {}),
  });

  printOut(
    JSON.stringify(
      {
        ok: true,
        statePath,
        state: st,
        receiptWarnings,
        ...(st.laneCollisions?.length > 0 ? { laneCollisions: st.laneCollisions } : {}),
      },
      null,
      2,
    ),
  );
}

function cmdLogDecision(args) {
  const { flags, positional } = parseCommandFlags("log-decision", args);
  if (flags.help) { usage(); return; }
  const busDir = flags.bus || positional[0];
  const decision = typeof flags.decision === "string" ? flags.decision : positional[1];
  if (!busDir || !decision) {
    failInvalidArgs(
      "log-decision 缺少 <busDir> 或 --decision",
      "用法：log-decision <总线目录> --unit <id> --phase <p> --decision <d> [--why <w>] [--evidence <e>] [--result <r>]",
    );
  }
  const res = appendDecisionRow(busDir, {
    unit: flags.unit,
    phase: flags.phase,
    decision,
    why: flags.why,
    evidence: flags.evidence,
    result: flags.result,
  });
  printOut(JSON.stringify({ ok: true, ...res }, null, 2));
}

function readDecisionsFromRun(runDir, slug) {
  const tsvPath = path.join(runDir, "decisions.tsv");
  if (!fs.existsSync(tsvPath)) return [];
  try {
    const lines = fs.readFileSync(tsvPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split("\t");
      if (cols.length < 4) continue;
      rows.push({
        slug,
        ts: cols[0] || "",
        unit: cols[1] || "-",
        phase: cols[2] || "-",
        decision: cols[3] || "",
        why: cols[4] || "-",
        evidence: cols[5] || "-",
        result: cols[6] || "-",
      });
    }
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (String(r.phase || "").toLowerCase() !== "audit") continue;
      const combined = `${r.decision} ${r.why} ${r.evidence} ${r.result}`;
      if (!/\bsupersede/i.test(combined)) continue;
      for (let j = 0; j < i; j++) {
        const prev = rows[j];
        if (String(prev.phase || "").toLowerCase() === "audit") continue;
        const sameUnit = r.unit && r.unit !== "-" && prev.unit === r.unit;
        const mentionsDecision = prev.decision && combined.toLowerCase().includes(String(prev.decision).toLowerCase());
        if (sameUnit || mentionsDecision) {
          prev.superseded = true;
        }
      }
    }
    return rows;
  } catch {
    return [];
  }
}

function readEventsFromRun(runDir, maxEvents = 20) {
  const eventsPath = path.join(runDir, "events.jsonl");
  if (!fs.existsSync(eventsPath)) return [];
  try {
    const lines = fs.readFileSync(eventsPath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const out = [];
    for (const line of lines.slice(-maxEvents)) {
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

/** 仓库（含 git 根）下未结束、maxAgeMs 内更新过的运行，最新的在前；maxAgeMs <= 0 时不按时间过滤。 */
function findActiveRunsForRepo(repoPath, maxAgeMs = 24 * 60 * 60 * 1000) {
  if (!repoPath) return [];
  const now = Date.now();
  return listRunEntries({ repoPaths: [repoPath], strict: true })
    .filter((e) => !TERMINAL_RUN_STATUSES.has(runStatus(e.state)) && !isRunStale(e, maxAgeMs, now))
    .map(({ state, runDir, tsMs }) => ({ state, busDir: runDir, tsMs }))
    .sort((a, b) => b.tsMs - a.tsMs);
}

function recordDispatchInState(busDir, delegateId) {
  return withRunStateLock(busDir, (st, commit) => {
    const counted = countDelegateDispatch(st, delegateId);
    if (counted) commit();
    return { state: st, deduplicated: !counted };
  });
}

function cmdListRuns(args) {
  const { flags, positional } = parseCommandFlags("list-runs", args);
  if (flags.help) { usage(); return; }
  const includeAll = Boolean(flags.all);
  const rawRepo = typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0];
  const includeDecisions = Boolean(flags.decisions);
  const wantHud = Boolean(flags.hud);
  const maxWidth = Math.max(36, Number(flags["max-width"]) || 88);
  const limit = Math.max(1, Math.min(200, Number(flags.limit) || 40));

  const runsRoot = getRunsRoot();
  if (!fs.existsSync(runsRoot)) {
    const hudLines = wantHud ? renderCliHudSnapshot({ state: null, maxWidth }) : undefined;
    printOut(
      JSON.stringify(
        {
          ok: true,
          count: 0,
          runs: [],
          ...(includeDecisions ? { decisions: [] } : {}),
          ...(hudLines ? { hudLines, hud: hudLines.join("\n") } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  const runs = [];
  const stateByBus = new Map();
  const allDecisions = [];

  const entries = listRunEntries(!includeAll && rawRepo ? { repoPaths: [rawRepo], strict: true } : { all: true, strict: true });
  for (const { state: st, runDir, slug } of entries) {
    try {
      const effectiveBus = st.busDir || runDir;
      stateByBus.set(effectiveBus, { st, runDir });
      runs.push({
        slug: st.slug || slug,
        status: st.status || "unknown",
        mode: st.mode || "standard",
        level: st.level ?? null,
        predicate: st.predicate ?? null,
        repoRoot: st.repoRoot || null,
        busDir: effectiveBus,
        updatedAt: st.updatedAt || st.createdAt || null,
        resumeNext: st.resumeNext ?? null,
        readyParallelBatch: Array.isArray(st.readyParallelBatch) ? st.readyParallelBatch : [],
        allRemainingBlocked: Boolean(st.allRemainingBlocked),
        unitsCount: Array.isArray(st.units) ? st.units.length : 0,
      });
      if (includeDecisions) {
        allDecisions.push(...readDecisionsFromRun(runDir, st.slug || slug));
      }
    } catch {}
  }
  runs.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));

  const out = { ok: true, count: runs.length, runs };
  if (includeDecisions) {
    allDecisions.sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
    out.decisions = allDecisions.slice(0, limit);
  }
  if (wantHud) {
    const preferred =
      runs.find((r) => ["running", "in_progress", "planned", "handoff", "blocked"].includes(String(r.status).toLowerCase())) ||
      runs[0] ||
      null;
    const hit = preferred ? stateByBus.get(preferred.busDir) : null;
    const hudDecisions = hit ? readDecisionsFromRun(hit.runDir, preferred.slug) : [];
    const hudEvents = hit ? readEventsFromRun(hit.runDir, 10) : [];
    const hudLines = renderCliHudSnapshot({
      state: hit ? hit.st : null,
      decisions: hudDecisions,
      events: hudEvents,
      maxWidth,
    });
    out.hudLines = hudLines;
    out.hud = hudLines.join("\n");
  }
  printOut(JSON.stringify(out, null, 2));
}

function redactSecretsForRecall(text) {
  return redactSensitiveText(
    stripAnsiAndControl(String(text || ""))
      .replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gi, " ")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeTopic(topic) {
  return String(topic || "")
    .toLowerCase()
    .split(/[\s\-_./,;:]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function scoreTopicMatch(haystack, topicLow, topicTokens) {
  if (!topicLow) return 1;
  const hay = String(haystack || "").toLowerCase();
  if (!hay) return 0;
  if (topicTokens.length === 0) {
    return hay.includes(topicLow) ? 1 : 0;
  }
  let matched = 0;
  for (const tok of topicTokens) {
    if (hay.includes(tok)) matched += 1;
  }
  if (matched === 0) return 0;
  const exactBonus = hay.includes(topicLow) ? 0.15 : 0;
  return Number((matched / topicTokens.length + exactBonus).toFixed(4));
}

function parseAdrSummary(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const statusMatch = raw.match(/^\s*status\s*:\s*(.+)$/im);
    const titleMatch = raw.match(/^#\s+(.+)$/m);
    const status = statusMatch ? statusMatch[1].trim() : "accepted";
    return {
      file: path.basename(filePath),
      status,
      title: titleMatch ? titleMatch[1].trim() : path.basename(filePath, ".md"),
      superseded: /\b(?:superseded|deprecated|obsolete)\b/i.test(status),
    };
  } catch {
    return null;
  }
}

function parseGlossaryTerms(glossaryPath) {
  if (!fs.existsSync(glossaryPath)) return [];
  try {
    const lines = fs.readFileSync(glossaryPath, "utf8").split(/\r?\n/);
    const terms = [];
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\*\*([^*]+)\*\*\s*:?/) || lines[i].match(/^###?\s+(.+)/);
      if (m) {
        const term = m[1].trim();
        if (!term || /^language$/i.test(term)) continue;
        let avoid = null;
        for (let j = i + 1; j <= Math.min(lines.length - 1, i + 4); j++) {
          const am = lines[j].match(/_Avoid_\s*:\s*(.+)$/i) || lines[j].match(/禁用词\s*[:：]\s*(.+)$/);
          if (am) { avoid = am[1].trim(); break; }
        }
        terms.push({ term, ...(avoid ? { avoid } : {}) });
      }
    }
    return terms.slice(0, 40);
  } catch {
    return [];
  }
}

const IGNORED_TRANSCRIPT_TYPES = new Set([
  "SYSTEM_MESSAGE",
  "GENERIC",
  "TOOL_CALL",
  "TOOL_RESULT",
  "THOUGHT",
  "THINKING",
  "TOOL_EXECUTION_START",
  "TOOL_EXECUTION_END",
  "SESSION",
  "MODEL_CHANGE",
  "THINKING_LEVEL_CHANGE",
]);

function extractTranscriptRoleAndText(obj) {
  if (!obj || typeof obj !== "object") return null;
  const rawType = String(obj.type || "").trim();
  const upperType = rawType.toUpperCase();
  if (upperType && IGNORED_TRANSCRIPT_TYPES.has(upperType)) return null;

  const rawRole = String(obj.role || obj.message?.role || "").trim().toLowerCase();
  if (rawRole === "system" || rawRole === "tool" || rawRole === "toolresult" || rawRole === "tool_result") {
    return null;
  }

  let normalizedRole = "";
  if (upperType === "USER_INPUT") {
    normalizedRole = "user";
  } else if (upperType === "PLANNER_RESPONSE") {
    normalizedRole = "assistant";
  } else if (["user", "human"].includes(rawRole)) {
    normalizedRole = "user";
  } else if (["assistant", "model"].includes(rawRole)) {
    normalizedRole = "assistant";
  } else if (!upperType && String(obj.source || "").toUpperCase() === "USER") {
    normalizedRole = "user";
  } else if (!upperType && String(obj.source || "").toUpperCase() === "MODEL") {
    normalizedRole = "assistant";
  } else {
    return null;
  }

  // 若整条记录只是纯工具调用无文本回答，则不混入对话记忆召回
  const extractBlocksText = (arr) =>
    arr
      .map((b) => {
        if (!b || typeof b !== "object") return typeof b === "string" ? b : "";
        const bt = String(b.type || "").toLowerCase();
        if (bt === "toolcall" || bt === "tool_use" || bt === "toolresult" || bt === "tool_result" || bt === "thinking") {
          return "";
        }
        return typeof b.text === "string" ? b.text : typeof b.content === "string" ? b.content : "";
      })
      .filter(Boolean)
      .join(" ");

  let contentRaw = "";
  if (typeof obj.content === "string") {
    contentRaw = obj.content;
  } else if (Array.isArray(obj.content)) {
    contentRaw = extractBlocksText(obj.content);
  } else if (typeof obj.text === "string") {
    contentRaw = obj.text;
  } else if (typeof obj.response === "string") {
    contentRaw = obj.response;
  } else if (typeof obj.user_input === "string") {
    contentRaw = obj.user_input;
  } else if (obj.user_input && typeof obj.user_input === "object") {
    const ui = obj.user_input;
    if (typeof ui.text === "string") contentRaw = ui.text;
    else if (typeof ui.content === "string") contentRaw = ui.content;
    else if (Array.isArray(ui.items)) contentRaw = extractBlocksText(ui.items);
    else if (Array.isArray(ui.chunks)) contentRaw = extractBlocksText(ui.chunks);
  } else if (typeof obj.planner_response === "string") {
    contentRaw = obj.planner_response;
  } else if (obj.planner_response && typeof obj.planner_response === "object") {
    const pr = obj.planner_response;
    if (typeof pr.response === "string") contentRaw = pr.response;
    else if (typeof pr.text === "string") contentRaw = pr.text;
    else if (typeof pr.content === "string") contentRaw = pr.content;
    else if (typeof pr.message === "string") contentRaw = pr.message;
  } else if (typeof obj.message?.content === "string") {
    contentRaw = obj.message.content;
  } else if (Array.isArray(obj.message?.content)) {
    contentRaw = extractBlocksText(obj.message.content);
  }

  return { role: normalizedRole, contentRaw };
}

function scanScopedTranscripts(transcriptsDir, { topic, cutoffMs, limit }) {
  if (!transcriptsDir || !fs.existsSync(transcriptsDir)) return [];
  const entries = [];
  const collectJsonl = (dir, depth = 0) => {
    if (depth > 2) return;
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        collectJsonl(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = fs.statSync(full);
          if (cutoffMs && st.mtimeMs < cutoffMs) continue;
          entries.push({ full, name: ent.name, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  };
  collectJsonl(transcriptsDir, 0);
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const hits = [];
  const topicLow = topic ? topic.toLowerCase() : "";
  const topicTokens = tokenizeTopic(topic);

  for (const fileInfo of entries.slice(0, 20)) {
    let lines;
    try { lines = fs.readFileSync(fileInfo.full, "utf8").split(/\r?\n/); } catch { continue; }
    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx].trim();
      if (!raw) continue;
      let obj;
      try { obj = JSON.parse(raw); } catch { continue; }
      const extracted = extractTranscriptRoleAndText(obj);
      if (!extracted) continue;
      const cleaned = redactSecretsForRecall(extracted.contentRaw);
      if (!cleaned || cleaned.length < 4) continue;
      const score = scoreTopicMatch(cleaned, topicLow, topicTokens);
      if (score <= 0) continue;
      hits.push({
        source: path.relative(transcriptsDir, fileInfo.full).replace(/\\/g, "/"),
        line: idx + 1,
        role: extracted.role,
        mtime: new Date(fileInfo.mtimeMs).toISOString(),
        score,
        excerpt: cleaned.slice(0, 220),
        _mtimeMs: fileInfo.mtimeMs,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || b._mtimeMs - a._mtimeMs || a.line - b.line);
  return hits.slice(0, limit).map(({ _mtimeMs, ...rest }) => rest);
}

function cmdRecall(args) {
  const { flags, positional } = parseCommandFlags("recall", args);
  if (flags.help) { usage(); return; }
  const rawRepo = typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0] || process.cwd();
  const repoRoot = path.resolve(rawRepo);
  if (!fs.existsSync(repoRoot)) {
    printErr(JSON.stringify({ ok: false, error: `仓库路径不存在：${repoRoot}` }));
    exitCli(1);
  }
  const topic = typeof flags.topic === "string" ? flags.topic.trim() : "";
  const topicLow = topic.toLowerCase();
  const topicTokens = tokenizeTopic(topic);
  const includeSuperseded = Boolean(flags["include-superseded"]);
  const days = Number(flags.days) > 0 ? Number(flags.days) : 14;
  const limit = Number(flags.limit) > 0 ? Math.min(100, Number(flags.limit)) : 20;
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;

  const runs = [];
  const decisions = [];
  let supersededDecisionCount = 0;
  // 候选键含 git 根：从仓库子目录调用也能找到运行
  for (const { state: st, runDir, slug, tsMs } of listRunEntries({ repoPaths: [repoRoot], strict: true })) {
    try {
      if (tsMs >= cutoffMs) {
        runs.push({
          slug: st.slug || slug,
          status: st.status || "unknown",
          mode: st.mode || "standard",
          predicate: st.predicate ?? null,
          updatedAt: st.updatedAt || st.createdAt || null,
        });
      }
      for (const d of readDecisionsFromRun(runDir, st.slug || slug)) {
        const dMs = Date.parse(d.ts || "");
        if (Number.isFinite(dMs) && dMs < cutoffMs) continue;
        const score = scoreTopicMatch(`${d.slug} ${d.unit} ${d.phase} ${d.decision} ${d.why} ${d.result}`, topicLow, topicTokens);
        if (score <= 0) continue;
        if (d.superseded) {
          supersededDecisionCount += 1;
          if (!includeSuperseded) continue;
        }
        decisions.push({ ...d, score });
      }
    } catch {}
  }
  runs.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  decisions.sort((a, b) => b.score - a.score || String(b.ts || "").localeCompare(String(a.ts || "")));

  const openFindings = [];
  for (const g of readFindingGroups(repoRoot)) {
    if (g.openCount <= 0) continue;
    const score = scoreTopicMatch(`${g.pattern} ${g.lastSummary}`, topicLow, topicTokens);
    if (score <= 0) continue;
    openFindings.push({ ...g, systemic: g.openCount >= 3, score });
  }
  openFindings.sort((a, b) => b.score - a.score || Number(b.systemic) - Number(a.systemic) || b.openCount - a.openCount);

  const adrDir = path.join(repoRoot, "docs", "adr");
  const adrs = [];
  let supersededAdrCount = 0;
  if (fs.existsSync(adrDir)) {
    for (const f of fs.readdirSync(adrDir).filter((n) => n.endsWith(".md")).sort()) {
      const parsed = parseAdrSummary(path.join(adrDir, f));
      if (!parsed) continue;
      const score = scoreTopicMatch(`${parsed.file} ${parsed.title} ${parsed.status}`, topicLow, topicTokens);
      if (score <= 0) continue;
      if (parsed.superseded) {
        supersededAdrCount += 1;
        if (!includeSuperseded) continue;
      }
      const { superseded: _sup, ...adrClean } = parsed;
      adrs.push({ ...adrClean, score });
    }
    adrs.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  }

  const glossaryTerms = parseGlossaryTerms(path.join(repoRoot, "GLOSSARY.md")).filter(
    (t) => scoreTopicMatch(`${t.term} ${t.avoid || ""}`, topicLow, topicTokens) > 0,
  );

  const transcriptsDir = typeof flags["transcripts-dir"] === "string" && flags["transcripts-dir"].trim()
    ? path.resolve(flags["transcripts-dir"].trim())
    : null;
  const transcriptHits = transcriptsDir ? scanScopedTranscripts(transcriptsDir, { topic, cutoffMs, limit }) : [];

  printOut(JSON.stringify({
    ok: true,
    repoRoot,
    topic: topic || null,
    scope: { days, limit, transcriptsDir, includeSuperseded },
    capsule: {
      runs: runs.slice(0, 10),
      decisions: decisions.slice(0, limit),
      supersededDecisionCount,
      openFindings: openFindings.slice(0, limit),
      adrs: adrs.slice(0, 20),
      supersededAdrCount,
      glossaryTerms,
      transcriptHits,
    },
  }, null, 2));
}

function cmdFinding(args) {
  const { flags, positional } = parseCommandFlags("finding", args);
  if (flags.help) { usage(); return; }
  const action = String(positional[0] || "list").trim().toLowerCase();
  const repoRoot = path.resolve(typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : process.cwd());
  if (!fs.existsSync(repoRoot)) {
    printErr(JSON.stringify({ ok: false, error: `仓库路径不存在：${repoRoot}` }));
    exitCli(1);
  }
  const queuePath = path.join(repoRoot, ".agents", "gardening-queue.jsonl");

  const readEntries = () => {
    if (!fs.existsSync(queuePath)) return [];
    const lines = fs.readFileSync(queuePath, "utf8").split(/\r?\n/).filter((l) => l.trim());
    const items = [];
    for (const line of lines) {
      try { items.push(JSON.parse(line)); } catch {}
    }
    return items;
  };

  if (action === "add") {
    const pattern = sanitizeSlug(flags.pattern || "");
    const summary = redactSensitiveText(stripAnsiAndControl(typeof flags.summary === "string" ? flags.summary : "")).trim();
    if (!flags.pattern || !summary) {
      failInvalidArgs(
        "finding add 缺少 --pattern 或 --summary",
        "用法：finding add --repo <path> --pattern <slug> --summary <text> [--file <path>] [--severity P2|P1]",
      );
    }
    const entry = {
      type: "finding",
      ts: new Date().toISOString(),
      pattern,
      summary: summary.slice(0, 400),
      file: typeof flags.file === "string" && flags.file.trim() ? stripAnsiAndControl(flags.file.trim()) : null,
      severity: String(flags.severity || "P2").toUpperCase() === "P1" ? "P1" : "P2",
    };
    withFileLock(queuePath, () => {
      fs.mkdirSync(path.dirname(queuePath), { recursive: true });
      fs.appendFileSync(queuePath, JSON.stringify(entry) + "\n", "utf8");
    });
    printOut(JSON.stringify({ ok: true, queuePath, added: entry }, null, 2));
    return;
  }

  if (action === "resolve") {
    const pattern = sanitizeSlug(flags.pattern || "");
    if (!flags.pattern) {
      failInvalidArgs("finding resolve 缺少 --pattern", "用法：finding resolve --repo <path> --pattern <slug> [--note <text>]");
    }
    const entry = {
      type: "resolved",
      ts: new Date().toISOString(),
      pattern,
      note: typeof flags.note === "string" ? redactSensitiveText(stripAnsiAndControl(flags.note)).trim().slice(0, 300) : "resolved",
    };
    withFileLock(queuePath, () => {
      fs.mkdirSync(path.dirname(queuePath), { recursive: true });
      fs.appendFileSync(queuePath, JSON.stringify(entry) + "\n", "utf8");
    });
    printOut(JSON.stringify({ ok: true, queuePath, resolved: entry }, null, 2));
    return;
  }

  if (action === "list") {
    const includeResolved = Boolean(flags["include-resolved"]);
    const entries = readEntries();
    const groups = new Map();
    for (const item of entries) {
      const pat = item?.pattern;
      if (!pat) continue;
      if (!groups.has(pat)) {
        groups.set(pat, { pattern: pat, openCount: 0, totalCount: 0, resolvedAt: null, lastNote: null, samples: [] });
      }
      const g = groups.get(pat);
      if (item.type === "resolved") {
        g.openCount = 0;
        g.resolvedAt = item.ts || null;
        g.lastNote = item.note || null;
      } else {
        g.openCount += 1;
        g.totalCount += 1;
        g.resolvedAt = null;
        g.samples.push({ ts: item.ts, summary: item.summary, file: item.file || null, severity: item.severity || "P2" });
        if (g.samples.length > 5) g.samples.shift();
      }
    }
    const clusters = [...groups.values()]
      .filter((g) => includeResolved || g.openCount > 0)
      .map((g) => ({ ...g, systemic: g.openCount >= 3 }))
      .sort((a, b) => Number(b.systemic) - Number(a.systemic) || b.openCount - a.openCount || a.pattern.localeCompare(b.pattern));

    printOut(JSON.stringify({
      ok: true,
      queuePath,
      openClusters: clusters.filter((c) => c.openCount > 0).length,
      systemicCount: clusters.filter((c) => c.systemic).length,
      clusters,
    }, null, 2));
    return;
  }

  failInvalidArgs(`未知 finding 操作 "${action}"`, "支持的操作：add | list | resolve");
}

function cmdWorktreeCreate(args) {
  const { flags, positional } = parseCommandFlags("worktree-create", args);
  if (flags.help) { usage(); return; }
  const [repoPath, slug, lane, baseRef] = positional;
  if (!repoPath || !slug || !lane || !baseRef) {
    failInvalidArgs(
      "worktree-create 缺少必填位置参数",
      "用法：worktree-create <仓库路径> <slug> <lane> <baseRef> [--branch <分支名>] [--bus <busDir>] [--delegate-id <id>]",
    );
  }
  const absRepo = path.resolve(repoPath);
  try {
    execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", baseRef], { stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    printErr(JSON.stringify({ ok: false, error: `创建 worktree 失败：基准引用 "${baseRef}" 不存在（0→1 空仓请先执行 init-run --ensure-git 或创建首次 git commit）` }));
    exitCli(1);
  }

  const cleanSlug = sanitizeSlug(slug);
  const cleanLane = sanitizeSlug(lane);
  const runsRoot = getRunsRoot();
  const targetBusDir =
    typeof flags.bus === "string" && flags.bus.trim()
      ? path.resolve(flags.bus.trim())
      : path.join(resolveRepoRunDir(runsRoot, absRepo), cleanSlug);
  const delegateId =
    typeof flags["delegate-id"] === "string" && flags["delegate-id"].trim()
      ? flags["delegate-id"].trim()
      : `wt:${cleanSlug}:${cleanLane}`;

  let budgetCheck = null;
  if (!flags["ignore-budget"] && hasRunState(targetBusDir)) {
    budgetCheck = checkBudgetGate(targetBusDir, { delegateId });
    if (!budgetCheck.allowed) {
      appendBusEvent(targetBusDir, { type: "budget_blocked", source: "worktree-create", lane: cleanLane, delegateId, reason: budgetCheck.reason });
      printErr(JSON.stringify({ ok: false, code: "BUDGET_EXHAUSTED", error: budgetCheck.reason, budget: budgetCheck.metrics }, null, 2));
      exitCli(1);
    }
  }

  const wtRoot = resolveRealPath(path.join(resolveRepoRunDir(runsRoot, absRepo), cleanSlug, "worktrees"));
  const wtPath = path.join(wtRoot, cleanLane);
  fs.mkdirSync(wtRoot, { recursive: true });

  if (fs.existsSync(wtPath)) {
    if (isWorktreeActiveLocked(wtPath)) {
      printErr(JSON.stringify({ ok: false, error: `拒绝覆盖：目标 worktree 正被活跃子代理锁定：${wtPath}` }));
      exitCli(1);
    }
    const unsaved = listUnsavedWorktreeEntries(wtPath);
    if (!unsaved || unsaved.changed.length > 0 || unsaved.ignored.length > 0) {
      const detail = unsaved
        ? `未提交改动 ${unsaved.changed.length} 项，被忽略的本地数据 ${unsaved.ignored.length} 项`
        : "无法读取 git 状态";
      printErr(JSON.stringify({ ok: false, error: `拒绝覆盖：目标 worktree 存在未保存的数据（${detail}）：${wtPath}` }));
      exitCli(1);
    }
    unmountNodeModulesLink(wtPath);
    try {
      execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" });
    } catch {}
    if (fs.existsSync(wtPath)) {
      fs.rmSync(wtPath, { recursive: true, force: true });
      try { execFileSync("git", ["-C", absRepo, "worktree", "prune"], { stdio: "ignore" }); } catch {}
    }
  }

  const gitArgs = ["-C", absRepo, "worktree", "add"];
  const rawBranch = typeof flags.branch === "string" && flags.branch.trim() ? flags.branch.trim() : null;
  const resolvedBranch = rawBranch ? resolveSafeWorktreeBranch(absRepo, rawBranch) : null;
  const branch = resolvedBranch ? resolvedBranch.branch : null;
  let reusedExistingBranch = false;
  if (branch) {
    let exists = false;
    try { execFileSync("git", ["-C", absRepo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]); exists = true; } catch {}
    if (exists) {
      reusedExistingBranch = true;
      gitArgs.push(wtPath, branch);
    } else {
      gitArgs.push("-b", branch, wtPath, baseRef);
    }
  } else {
    gitArgs.push("--detach", wtPath, baseRef);
  }

  execFileSync("git", gitArgs, { encoding: "utf8" });
  const mountedNodeModules = ensureNodeModulesMount(absRepo, wtPath);
  const head = execFileSync("git", ["-C", wtPath, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  let postBudget = null;
  if (!flags["ignore-budget"] && hasRunState(targetBusDir)) {
    recordDispatchInState(targetBusDir, delegateId);
    postBudget = checkBudgetGate(targetBusDir);
    appendBusEvent(targetBusDir, {
      type: "worktree_created",
      lane: cleanLane,
      branch: branch || "(detached)",
      delegateId,
      delegatesDispatched: postBudget.metrics.delegatesDispatched,
    });
  }

  printOut(JSON.stringify({
    ok: true,
    repoRoot: absRepo,
    worktreePath: wtPath,
    branch: branch || "(detached)",
    reusedExistingBranch,
    flattened: Boolean(resolvedBranch?.flattened),
    mountedNodeModules,
    head,
    ...(postBudget ? { budget: postBudget.metrics, ...(postBudget.warning ? { budgetWarning: postBudget.reason } : {}) } : {}),
  }, null, 2));
}

// 异步执行一次 git，失败判定与 spawnSync / execFileSync 相同：captureStderr 时 stdout 与 stderr 合计超过 maxBuffer
// 就结束子进程并判为失败；不捕获时 stderr 丢弃、不计入上限。不抛错，ok=false 表示退出码非 0、超限或无法启动。
function gitAsync(args, { input, maxBuffer = 1024 * 1024, captureStderr = false } = {}) {
  return new Promise((resolve) => {
    const out = [];
    const err = [];
    let size = 0;
    let failed = false;
    let settled = false;
    const child = spawn("git", args, { stdio: ["pipe", "pipe", captureStderr ? "pipe" : "ignore"] });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve({
        ok: !failed && code === 0,
        status: failed ? null : code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    };
    const collect = (bucket) => (chunk) => {
      if (failed) return;
      bucket.push(chunk);
      size += chunk.length;
      if (size > maxBuffer) {
        failed = true;
        child.kill();
      }
    };
    child.stdout.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    child.on("error", () => { failed = true; finish(null); });
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

// 同时最多 limit 个任务在跑，结果按输入顺序返回
async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

const CLEANUP_PARALLEL_WORKTREES = 8;

// stderrChunks 收集 git diff 的 stderr，由调用方按 worktree 顺序输出（与原先 execFileSync 继承 stderr 的内容一致）
async function isSquashMergedByPatchId(absRepo, baseRef, branchRef, stderrChunks) {
  const mb = await gitAsync(["-C", absRepo, "merge-base", baseRef, branchRef]);
  const mergeBase = mb.ok ? mb.stdout.trim() : "";
  if (!mergeBase) return false;
  const diff = await gitAsync(["-C", absRepo, "diff", "--no-color", `${mergeBase}..${branchRef}`], { maxBuffer: 10 * 1024 * 1024, captureStderr: true });
  if (diff.stderr) stderrChunks.push(diff.stderr);
  if (!diff.ok) return false;
  if (!diff.stdout.trim()) return true;
  const target = await gitAsync(["patch-id", "--stable"], { input: diff.stdout, captureStderr: true });
  const targetPatchId = target.stdout.trim().split(/\s+/)[0];
  if (!targetPatchId) return false;

  const log = await gitAsync(
    ["-C", absRepo, "log", "-p", "--no-color", "--format=commit %H", "-n", "50", `${mergeBase}..${baseRef}`],
    { maxBuffer: 50 * 1024 * 1024, captureStderr: true },
  );
  if (!log.ok || !log.stdout) return false;
  const patches = await gitAsync(["patch-id", "--stable"], { input: log.stdout, maxBuffer: 10 * 1024 * 1024, captureStderr: true });
  if (!patches.ok || !patches.stdout) return false;

  for (const line of patches.stdout.split(/\r?\n/)) {
    const pid = line.trim().split(/\s+/)[0];
    if (pid && pid === targetPatchId) return true;
  }
  return false;
}

const DEFAULT_BASE_REF_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "main", "master", "HEAD"];

// 候选引用并行解析，取第一个能解析的；同时给出 HEAD 与默认基线的 sha
async function detectDefaultBase(absRepo) {
  const shas = await Promise.all(DEFAULT_BASE_REF_CANDIDATES.map(async (ref) => {
    const r = await gitAsync(["-C", absRepo, "rev-parse", "--verify", "--quiet", ref]);
    return r.ok ? r.stdout.trim() : "";
  }));
  const idx = shas.findIndex(Boolean);
  return {
    defaultBase: idx >= 0 ? DEFAULT_BASE_REF_CANDIDATES[idx] : "HEAD",
    defaultSha: idx >= 0 ? shas[idx] : "",
    headSha: shas[DEFAULT_BASE_REF_CANDIDATES.length - 1],
  };
}

async function findMergeTarget(absRepo, baseRefs, head, branchRefForSquash, stderrChunks) {
  for (const ref of baseRefs) {
    if ((await gitAsync(["-C", absRepo, "merge-base", "--is-ancestor", head, ref])).ok) return { mergeMethod: "ancestor", mergedInto: ref };
    if (await isSquashMergedByPatchId(absRepo, ref, branchRefForSquash, stderrChunks)) return { mergeMethod: "squash-patch-id", mergedInto: ref };
  }
  return null;
}

async function cmdCleanupWorktrees(args) {
  const { flags, positional } = parseCommandFlags("cleanup-worktrees", args);
  if (flags.help) { usage(); return; }
  const absRepo = path.resolve(flags.repo || positional[0] || process.cwd());
  const pruneSafe = Boolean(flags["prune-safe"]);
  const explicitBase = typeof flags.base === "string" && flags.base.trim() ? flags.base.trim() : null;
  const basePromise = detectDefaultBase(absRepo);

  let porcelain;
  let listError = null;
  try {
    porcelain = execFileSync("git", ["-C", absRepo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
  } catch (e) {
    listError = e;
  }
  const { defaultBase, defaultSha, headSha } = await basePromise;
  if (listError) {
    printErr(`检查失败：${absRepo} 不是合法的 Git 仓库（${listError.message}）`);
    exitCli(1);
  }
  const baseRefs = [];
  if (explicitBase) {
    baseRefs.push(explicitBase);
  } else {
    if (headSha && (!defaultSha || headSha !== defaultSha)) baseRefs.push("HEAD");
    if (!baseRefs.includes(defaultBase)) baseRefs.push(defaultBase);
  }

  const entries = porcelain.trim().split(/(?:\r?\n){2,}/).map((blk, idx) => {
    const lines = blk.split(/\r?\n/);
    const rawWtPath = lines.find((l) => l.startsWith("worktree "))?.slice(9).trim();
    const head = lines.find((l) => l.startsWith("HEAD "))?.slice(5).trim();
    const branchRef = lines.find((l) => l.startsWith("branch "))?.slice(7).trim();
    return { idx, rawWtPath, head, branchRef };
  }).filter((e) => e.rawWtPath);

  // 只读查询并行；判定与回收按 git worktree list 的顺序逐个进行，输出顺序不变
  const probes = await mapWithLimit(entries, CLEANUP_PARALLEL_WORKTREES, async ({ idx, rawWtPath, head, branchRef }) => {
    const wtPath = path.resolve(rawWtPath);
    const branch = branchRef ? branchRef.replace(/^refs\/heads\//, "") : "(detached)";
    const stderrChunks = [];
    const [unsaved, merge] = await Promise.all([
      // 未跟踪文件不受 status.showUntrackedFiles 影响；被忽略但不可重新生成的本地数据同样要保留
      listUnsavedWorktreeEntriesAsync(wtPath),
      idx > 0 && head ? findMergeTarget(absRepo, baseRefs, head, branchRef ? branch : head, stderrChunks) : null,
    ]);
    return { wtPath, branch, unsaved, merge, stderrChunks };
  });

  const worktrees = [];
  const pruned = [];
  entries.forEach(({ idx, head, branchRef }, i) => {
    const { wtPath, branch, merge, stderrChunks } = probes[i];
    for (const chunk of stderrChunks) writeErrRaw(chunk);
    const isDetached = !branchRef;
    const isMerged = Boolean(merge);
    const mergeMethod = merge?.mergeMethod ?? null;
    const mergedInto = merge?.mergedInto ?? null;

    const isPrimary = idx === 0;
    const isActiveLocked = !isPrimary && isWorktreeActiveLocked(wtPath);
    let { unsaved } = probes[i];
    // 并行探测早于回收；即将删除的 worktree 在删除前重新确认没有未保存数据
    if (pruneSafe && !isPrimary && !isActiveLocked && isMerged && unsaved && unsaved.changed.length === 0 && unsaved.ignored.length === 0) {
      unsaved = listUnsavedWorktreeEntries(wtPath);
    }
    const statusUnknown = unsaved === null;
    const dirtyFiles = unsaved ? unsaved.changed.length : 0;
    const ignoredFiles = unsaved ? unsaved.ignored.length : 0;
    let bucket = "primary";
    if (!isPrimary) {
      if (isActiveLocked) bucket = "active_hold";
      else if (dirtyFiles > 0 || ignoredFiles > 0 || statusUnknown) bucket = "keep_dirty";
      else if (isMerged) bucket = "safe_to_prune";
      else if (isDetached) bucket = "review_unmerged_detached";
      else bucket = "review_unmerged";
    }

    let prunedNow = false;
    if (pruneSafe && bucket === "safe_to_prune") {
      unmountNodeModulesLink(wtPath);
      try {
        execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" });
        try { fs.rmSync(`${wtPath}.zee-lock.json`, { force: true }); } catch {}
        prunedNow = true;
        pruned.push(wtPath);
      } catch {}
    }

    worktrees.push({
      path: wtPath, branch, head: head?.slice(0, 10) || null, dirtyFiles, ignoredFiles,
      ...(statusUnknown ? { statusUnknown: true } : {}),
      mergedIntoBase: isMerged, mergedInto, mergeMethod, activeLocked: isActiveLocked, bucket, pruned: prunedNow,
    });
  });

  if (pruneSafe) {
    try { execFileSync("git", ["-C", absRepo, "worktree", "prune"], { stdio: "ignore" }); } catch {}
  }
  printOut(JSON.stringify({ ok: true, readOnly: !pruneSafe, repoRoot: absRepo, baseRef: explicitBase || defaultBase, checkedBaseRefs: baseRefs, prunedCount: pruned.length, pruned, worktrees }, null, 2));
}

function copyDirectoryTreeSkippingHeavy(srcDir, dstDir) {
  const SKIP_DIRS = new Set([".git", "node_modules", ".next", ".nuxt", "dist", "build", ".venv", "__pycache__", "target"]);
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue;
    const src = path.join(srcDir, ent.name);
    const dst = path.join(dstDir, ent.name);
    try {
      if (ent.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(src);
        let isDirLink = false;
        try { isDirLink = fs.statSync(src).isDirectory(); } catch {}
        fs.symlinkSync(linkTarget, dst, process.platform === "win32" && isDirLink ? "junction" : undefined);
      } else if (ent.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        copyDirectoryTreeSkippingHeavy(src, dst);
      } else if (ent.isFile()) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    } catch {}
  }
}

function repoHasExportIgnore(repoRoot) {
  const attrPath = path.join(repoRoot, ".gitattributes");
  if (!fs.existsSync(attrPath)) return false;
  try {
    return /\bexport-ignore\b/i.test(fs.readFileSync(attrPath, "utf8"));
  } catch {
    return false;
  }
}

function copyRelFileOrLink(repoRoot, sandboxDir, rel) {
  const src = path.join(repoRoot, rel);
  const dst = path.join(sandboxDir, rel);
  try {
    const st = fs.lstatSync(src);
    if (st.isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    } else if (st.isSymbolicLink()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      let isDirLink = false;
      try { isDirLink = fs.statSync(src).isDirectory(); } catch {}
      fs.symlinkSync(fs.readlinkSync(src), dst, process.platform === "win32" && isDirLink ? "junction" : undefined);
    }
  } catch {}
}

function writeSandboxMarker(sandboxDir, repoRoot) {
  fs.writeFileSync(
    path.join(sandboxDir, SANDBOX_MARKER_FILE),
    JSON.stringify({ createdBy: "zee-sandbox-export", repoRoot, createdAt: new Date().toISOString() }) + "\n",
    "utf8",
  );
}

function mountSandboxNodeModules(repoRoot, sandboxDir) {
  const src = path.join(repoRoot, "node_modules");
  const dst = path.join(sandboxDir, "node_modules");
  if (!fs.existsSync(src)) return false;
  try {
    if (!fs.statSync(src).isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    fs.lstatSync(dst);
    return false;
  } catch {}
  try {
    fs.symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch {
    return false;
  }
}

function cmdSandboxExport(args) {
  const { flags, positional } = parseCommandFlags("sandbox-export", args);
  if (flags.help) { usage(); return; }
  const repoRoot = path.resolve(flags.repo || positional[0] || process.cwd());
  if (!fs.existsSync(repoRoot)) {
    printErr(JSON.stringify({ ok: false, error: `目标目录不存在：${repoRoot}` }));
    exitCli(1);
  }
  const workingTree = Boolean(flags["working-tree"]);
  const mountNodeModules = Boolean(flags["mount-node-modules"]);
  const ALLOWED_PREFIXES = new Set(["rev", "mut", "probe", "sim", "retro", "verify"]);
  const rawPrefix = typeof flags.prefix === "string" ? flags.prefix.trim().toLowerCase() : "mut";
  const prefix = ALLOWED_PREFIXES.has(rawPrefix) ? rawPrefix : "mut";

  let gitDirRaw = "";
  let isGitRepo = false;
  try {
    gitDirRaw = execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    isGitRepo = Boolean(gitDirRaw);
  } catch {}

  if (!isGitRepo) {
    if (!workingTree) {
      printErr(JSON.stringify({ ok: false, error: `${repoRoot} 不是合法的 Git 仓库（非 Git 目录请附加 --working-tree）` }));
      exitCli(1);
    }
    const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `zee-${prefix}-`));
    try {
      copyDirectoryTreeSkippingHeavy(repoRoot, sandboxDir);
      const mountedNodeModules = mountNodeModules ? mountSandboxNodeModules(repoRoot, sandboxDir) : false;
      writeSandboxMarker(sandboxDir, repoRoot);
      printOut(JSON.stringify({ ok: true, sandboxDir, mode: "working-tree", nonGit: true, ref: "WORKING_TREE", sha: null, mountedNodeModules }, null, 2));
      return;
    } catch (e) {
      unmountNodeModulesLink(sandboxDir);
      fs.rmSync(sandboxDir, { recursive: true, force: true });
      printErr(JSON.stringify({ ok: false, error: `sandbox-export 失败：${e.message}` }));
      exitCli(1);
    }
  }

  const gitDir = path.resolve(repoRoot, gitDirRaw);
  const targetRef = workingTree ? "HEAD" : (typeof flags.sha === "string" && flags.sha.trim() ? flags.sha.trim() : "HEAD");

  let resolvedSha = null;
  let hasCommit = false;
  try {
    resolvedSha = execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", targetRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    hasCommit = Boolean(resolvedSha);
  } catch {
    if (!workingTree) {
      printErr(JSON.stringify({ ok: false, error: `无法解析提交引用：${targetRef}` }));
      exitCli(1);
    }
  }

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), `zee-${prefix}-`));
  try {
    if (hasCommit) {
      let exported = false;
      if (!repoHasExportIgnore(repoRoot)) {
        const archRes = spawnSync("git", ["-c", "core.autocrlf=false", "-C", repoRoot, "archive", "--format=tar", targetRef], { maxBuffer: 200 * 1024 * 1024 });
        if (archRes.status === 0 && archRes.stdout) {
          if (spawnSync("tar", ["-xf", "-", "-C", sandboxDir], { input: archRes.stdout, maxBuffer: 50 * 1024 * 1024 }).status === 0) exported = true;
        }
      }
      if (!exported) {
        const treeEntries = execFileSync("git", ["-C", repoRoot, "ls-tree", "--name-only", targetRef], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        if (treeEntries) {
          const tmpIndex = path.join(os.tmpdir(), `zee-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
          try {
            execFileSync("git", ["-c", "core.autocrlf=false", `--git-dir=${gitDir}`, `--work-tree=${sandboxDir}`, "checkout", "-f", targetRef, "--", "."], { env: { ...process.env, GIT_INDEX_FILE: tmpIndex }, stdio: ["ignore", "pipe", "pipe"] });
          } finally { fs.rmSync(tmpIndex, { force: true }); }
        }
      }
    }

    if (workingTree) {
      if (hasCommit) {
        const diffRes = spawnSync("git", ["-C", repoRoot, "-c", "core.autocrlf=false", "diff", "--binary", "HEAD"], { maxBuffer: 50 * 1024 * 1024 });
        if (diffRes.status === 0 && diffRes.stdout?.length > 0) {
          const applyRes = spawnSync("git", ["-c", "core.autocrlf=false", "apply", "--allow-empty"], { cwd: sandboxDir, input: diffRes.stdout, encoding: "utf8" });
          if (applyRes.status !== 0) {
            const retryRes = spawnSync("git", ["-c", "core.autocrlf=false", "apply", "--allow-empty", "--ignore-space-change", "--recount"], { cwd: sandboxDir, input: diffRes.stdout, encoding: "utf8" });
            if (retryRes.status !== 0) {
              const parts = execFileSync("git", ["-C", repoRoot, "diff", "--name-status", "-z", "HEAD"], { encoding: "utf8" }).split("\0");
              for (let i = 0; i < parts.length; i += 1) {
                const stCode = parts[i];
                if (!stCode) continue;
                if (stCode.startsWith("R") || stCode.startsWith("C")) {
                  const oldRel = parts[i + 1]; const newRel = parts[i + 2]; i += 2;
                  if (stCode.startsWith("R") && oldRel) fs.rmSync(path.join(sandboxDir, oldRel), { recursive: true, force: true });
                  if (newRel) copyRelFileOrLink(repoRoot, sandboxDir, newRel);
                } else {
                  const relFile = parts[i + 1]; i += 1;
                  if (!relFile) continue;
                  const dst = path.join(sandboxDir, relFile);
                  if (stCode === "D") fs.rmSync(dst, { recursive: true, force: true });
                  else copyRelFileOrLink(repoRoot, sandboxDir, relFile);
                }
              }
            }
          }
        }
      } else {
        // 无 HEAD 的 0→1 仓库：同时导出已暂存文件（staged）与未跟踪文件
        const stagedRaw = execFileSync("git", ["-C", repoRoot, "ls-files", "-z"], { encoding: "utf8" });
        for (const rel of stagedRaw.split("\0").filter(Boolean)) {
          copyRelFileOrLink(repoRoot, sandboxDir, rel);
        }
      }
      const untrackedRaw = execFileSync("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8" });
      for (const rel of untrackedRaw.split("\0").filter(Boolean)) {
        if (mountNodeModules && (rel === "node_modules" || rel.startsWith("node_modules/") || rel.startsWith("node_modules\\"))) {
          continue;
        }
        copyRelFileOrLink(repoRoot, sandboxDir, rel);
      }
    }
    const mountedNodeModules = mountNodeModules ? mountSandboxNodeModules(repoRoot, sandboxDir) : false;
    writeSandboxMarker(sandboxDir, repoRoot);
    printOut(JSON.stringify({ ok: true, sandboxDir, mode: workingTree ? "working-tree" : "sha", ref: workingTree ? "WORKING_TREE" : targetRef, sha: resolvedSha, mountedNodeModules }, null, 2));
  } catch (e) {
    unmountNodeModulesLink(sandboxDir);
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    printErr(JSON.stringify({ ok: false, error: `sandbox-export 失败：${e.message}` }));
    exitCli(1);
  }
}

function cmdSandboxClean(args) {
  const { flags, positional } = parseCommandFlags("sandbox-clean", args);
  if (flags.help) { usage(); return; }
  const rawDir = flags.dir || positional[0];
  if (!rawDir) {
    printErr(JSON.stringify({ ok: false, error: "用法：sandbox-clean <sandboxDir>" }));
    exitCli(1);
  }
  const sandboxDir = path.resolve(rawDir);
  const baseName = path.basename(sandboxDir);
  const hasMarker = fs.existsSync(path.join(sandboxDir, SANDBOX_MARKER_FILE));
  const looksLikeRealRepo = fs.existsSync(path.join(sandboxDir, ".git")) || (!hasMarker && fs.existsSync(path.join(sandboxDir, ".agents", "zee.project.json")));
  if (
    !isAllowedZeeTmpPath(sandboxDir, "") ||
    !/^zee-(?:mut|rev|probe|sim|retro|verify)-[a-z0-9][a-z0-9_.-]*$/i.test(baseName) ||
    looksLikeRealRepo
  ) {
    printErr(JSON.stringify({ ok: false, error: `拒绝清理非法的沙盒目录 "${sandboxDir}"` }));
    exitCli(1);
  }
  const relCwd = path.relative(sandboxDir, process.cwd());
  if (relCwd === "" || (!relCwd.startsWith("..") && !path.isAbsolute(relCwd))) {
    try { process.chdir(os.tmpdir()); } catch {}
  }
  unmountNodeModulesLink(sandboxDir);
  fs.rmSync(sandboxDir, { recursive: true, force: true });
  printOut(JSON.stringify({ ok: true, removed: true, sandboxDir }, null, 2));
}

function isPureTestFilePath(rawRelPath) {
  const p = String(rawRelPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (!p) return false;
  if (/(?:^|\/)(?:tests?|__tests__)\//i.test(p)) return true;
  const base = path.posix.basename(p);
  return (
    /\.(?:test|spec)\.[^/]+$/i.test(base) ||
    /_test\.(?:go|py|rs|rb|ts|tsx|js|jsx|mjs|cjs)$/i.test(base) ||
    /^test_[^/]+\.py$/i.test(base)
  );
}

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
]);

const GATE_SCRIPT_KEYS = ["test", "lint", "typecheck", "type-check", "verify"];

const SUPPRESSION_PATTERNS = [
  { name: "@ts-ignore", re: /@ts-ignore\b/ },
  { name: "@ts-nocheck", re: /@ts-nocheck\b/ },
  { name: "@ts-expect-error", re: /@ts-expect-error\b/ },
  { name: "as any", re: /\bas\s+any\b/ },
  { name: "eslint-disable", re: /\beslint-disable(?:-next-line|-line)?\b/ },
  { name: "biome-ignore", re: /\bbiome-ignore\b/ },
  { name: "# noqa", re: /#\s*noqa\b/i },
  { name: "# type: ignore", re: /#\s*type:\s*ignore\b/i },
  { name: "#[allow(...)]", re: /#\[allow\(/ },
  { name: "//nolint", re: /\/\/\s*nolint\b/ },
  { name: "test.only", re: /\b(?:describe|it|test)\.only\s*\(/, testGaming: true },
  { name: "test.skip", re: /\b(?:describe|it|test)\.skip\s*\(/, testGaming: true },
  { name: "xit", re: /\b(?:xit|xdescribe|xtest)\s*\(/, testGaming: true },
  { name: "@pytest.mark.skip", re: /@pytest\.mark\.skip(?:if)?\b/, testGaming: true },
  { name: "#[ignore]", re: /#\[ignore(?:\s*\([^)]*\))?\]/, testGaming: true },
  { name: "t.Skip", re: /\bt\.Skip(?:Now|f)?\s*\(/, testGaming: true },
];

const SECRET_PATTERNS = [
  { name: "private_key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "api_key_prefix", re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b/ },
  { name: "hardcoded_secret_assign", re: /(?:password|secret|api_?key|access_?token|private_?key)\s*[:=]\s*["'](?!\[REDACTED\]|<REDACTED>|changeme|dummy|placeholder|test|example|\*{3,})[^\s"']{10,}["']/i },
];

function unquoteGitDiffPath(raw) {
  let s = String(raw || "").trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  if (s.startsWith("b/") || s.startsWith("a/")) s = s.slice(2);
  return s;
}

function parseNameStatusZ(raw) {
  const entries = [];
  const parts = String(raw || "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i];
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const oldPath = parts[i + 1] || "";
      const newPath = parts[i + 2] || "";
      i += 2;
      if (oldPath) entries.push({ status: code[0], file: oldPath.replace(/\\/g, "/") });
      if (newPath) entries.push({ status: code[0], file: newPath.replace(/\\/g, "/") });
    } else {
      const file = parts[i + 1] || "";
      i += 1;
      if (file) entries.push({ status: code[0], file: file.replace(/\\/g, "/") });
    }
  }
  return entries;
}

function walkNonGitFiles(rootDir, curDir = rootDir, out = []) {
  const SKIP = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__", "target"]);
  for (const ent of fs.readdirSync(curDir, { withFileTypes: true })) {
    if (SKIP.has(ent.name)) continue;
    const full = path.join(curDir, ent.name);
    if (ent.isDirectory()) walkNonGitFiles(rootDir, full, out);
    else if (ent.isFile()) out.push(path.relative(rootDir, full).replace(/\\/g, "/"));
  }
  return out;
}

function readGitBlobJson(repoRoot, ref, relPath) {
  if (!ref) return null;
  try {
    const raw = execFileSync("git", ["-C", repoRoot, "show", `${ref}:${relPath}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function readWorktreeJson(repoRoot, relPath) {
  const abs = path.join(repoRoot, relPath);
  if (!fs.existsSync(abs)) return null;
  try {
    return JSON.parse(fs.readFileSync(abs, "utf8"));
  } catch {
    return null;
  }
}

function repoHasAnyLockfile(repoRoot, pkgDirRel) {
  const dirsToCheck = pkgDirRel && pkgDirRel !== "." ? [path.join(repoRoot, pkgDirRel), repoRoot] : [repoRoot];
  for (const d of dirsToCheck) {
    for (const lf of LOCKFILE_NAMES) {
      if (fs.existsSync(path.join(d, lf))) return true;
    }
  }
  return false;
}

// 一次 rev-parse 同时判断是否仓库与 HEAD 是否可解析：退出码 0=有 HEAD，1 且输出了 git-dir=仓库但无 HEAD，其余=非仓库
function probeGitHead(repo) {
  const res = spawnSync("git", ["-C", repo, "rev-parse", "--git-dir", "--verify", "--quiet", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const hasHeadCommit = res.status === 0;
  return { isGitRepo: hasHeadCommit || (res.status === 1 && String(res.stdout || "").trim() !== ""), hasHeadCommit };
}

// 只读 git 查询并行起进程；stderr 回显与报错按调用顺序处理，结果与逐条 execFileSync 一致
async function gitOutputsInOrder(repo, calls) {
  const settled = await Promise.all(calls.map(({ args, maxBuffer }) => new Promise((resolve) => {
    execFile("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: maxBuffer ?? 1024 * 1024 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
  })));
  const outputs = [];
  for (const r of settled) {
    if (r.stderr) writeErrRaw(r.stderr);
    if (r.error) throw r.error;
    outputs.push(r.stdout);
  }
  return outputs;
}

async function cmdGateTamperDiff(args) {
  const { flags, positional } = parseCommandFlags("gate-tamper-diff", args);
  if (flags.help) { usage(); return; }
  const repoRoot = path.resolve(flags.repo || positional[0] || process.cwd());
  if (!fs.existsSync(repoRoot)) {
    printErr(JSON.stringify({ ok: false, error: `目录不存在：${repoRoot}` }));
    exitCli(1);
  }

  const suppressionsAdded = [];
  const testGamingAdded = [];
  const secretsAdded = [];
  const encodingIssues = [];
  const gateRuleHits = [];
  const packageScriptsTouched = [];
  const unlockedDependencies = [];
  const seenIssues = new Set();
  const seenGateHits = new Set();

  const recordGateRuleHit = (file, ruleId) => {
    const k = `${file}:${ruleId}`;
    if (!seenGateHits.has(k)) {
      seenGateHits.add(k);
      gateRuleHits.push({ file, ruleId });
    }
  };

  const scanAddedLine = (file, line, lineNumber = 1) => {
    const cleanFile = file.replace(/\\/g, "/");
    if (!/\.md$/i.test(cleanFile)) {
      for (const pat of SUPPRESSION_PATTERNS) {
        if (pat.re.test(line)) {
          const k = `sup:${cleanFile}:${lineNumber}:${pat.name}:${line.trim().slice(0, 80)}`;
          if (!seenIssues.has(k)) {
            seenIssues.add(k);
            const item = {
              file: cleanFile,
              lineNumber,
              pattern: pat.name,
              ruleId: pat.testGaming ? `test-gaming:${pat.name}` : `suppression:${pat.name}`,
              line: line.trim().slice(0, 200),
            };
            suppressionsAdded.push(item);
            if (pat.testGaming) testGamingAdded.push(item);
          }
        }
      }
    }
    if (!/<REDACTED>|\[REDACTED\]/.test(line)) {
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(line)) {
          const k = `sec:${cleanFile}:${lineNumber}:${pat.name}`;
          if (!seenIssues.has(k)) {
            seenIssues.add(k);
            secretsAdded.push({
              file: cleanFile,
              lineNumber,
              pattern: pat.name,
              ruleId: `secret:${pat.name}`,
              line: "<REDACTED>",
            });
          }
        }
      }
    }
    if (line.includes("\uFFFD")) {
      const k = `enc:${cleanFile}:${lineNumber}:${line.trim().slice(0, 80)}`;
      if (!seenIssues.has(k)) {
        seenIssues.add(k);
        encodingIssues.push({
          file: cleanFile,
          lineNumber,
          pattern: "utf8_replacement_char",
          ruleId: "encoding:utf8_replacement_char",
          line: line.trim().slice(0, 200),
        });
      }
    }
  };

  const scanTextFile = (rel) => {
    const absFile = path.join(repoRoot, rel);
    try {
      const st = fs.statSync(absFile);
      if (st.isFile() && st.size <= 512 * 1024) {
        const text = fs.readFileSync(absFile, "utf8");
        if (!text.includes("\0")) {
          text.split(/\r?\n/).forEach((l, idx) => scanAddedLine(rel, l, idx + 1));
        }
      }
    } catch {}
  };

  const { isGitRepo, hasHeadCommit: headResolved } = probeGitHead(repoRoot);

  if (!isGitRepo) {
    const gateFilesTouched = [];
    const testFilesAdded = [];
    for (const rel of walkNonGitFiles(repoRoot)) {
      const gateInfo = isProtectedGateOrRiskPath(rel, repoRoot);
      if (gateInfo?.protected) {
        gateFilesTouched.push(rel);
        recordGateRuleHit(rel, gateInfo.ruleId);
      } else if (isPureTestFilePath(rel)) {
        testFilesAdded.push(rel);
      }
      scanTextFile(rel);
    }
    gateFilesTouched.sort();
    testFilesAdded.sort();
    const requiresCountersign =
      gateFilesTouched.length > 0 ||
      suppressionsAdded.length > 0 ||
      testGamingAdded.length > 0 ||
      secretsAdded.length > 0 ||
      encodingIssues.length > 0;
    printOut(JSON.stringify({
      ok: true,
      nonGit: true,
      repoRoot,
      mode: "working-tree",
      gateFilesTouched,
      gateRuleHits,
      testFilesAdded,
      suppressionsAdded,
      testGamingAdded,
      packageScriptsTouched,
      unlockedDependencies,
      secretsAdded,
      encodingIssues,
      requiresCountersign,
    }, null, 2));
    return;
  }

  const hasBase = typeof flags.base === "string" && flags.base.trim().length > 0;
  const hasHead = typeof flags.head === "string" && flags.head.trim().length > 0;
  const useWorkingTree = Boolean(flags["working-tree"]) || (!hasBase && !hasHead);

  const gateFilesSet = new Set();
  const testAddedSet = new Set();
  const changedFilesMap = new Map();

  const classifyFileStatus = (file, status) => {
    const norm = file.replace(/\\/g, "/");
    changedFilesMap.set(norm, status);
    const gateInfo = isProtectedGateOrRiskPath(norm, repoRoot);
    if (gateInfo?.protected) {
      gateFilesSet.add(norm);
      recordGateRuleHit(norm, gateInfo.ruleId);
    } else if (isPureTestFilePath(norm)) {
      if (status === "A" || status === "?") {
        if (!gateFilesSet.has(norm)) testAddedSet.add(norm);
      } else {
        testAddedSet.delete(norm);
        gateFilesSet.add(norm);
        recordGateRuleHit(norm, "gate:existing-test-modified");
      }
    }
  };

  const scanDiffText = (diffText) => {
    let currentFile = null;
    let inHunk = false;
    let newLineNum = 1;
    for (const line of String(diffText || "").split(/\r?\n/)) {
      if (line.startsWith("diff --git ")) { inHunk = false; continue; }
      if (line.startsWith("+++ ")) {
        inHunk = false;
        const rawTarget = line.slice(4).trim();
        currentFile = rawTarget === "/dev/null" ? null : unquoteGitDiffPath(rawTarget);
        continue;
      }
      if (line.startsWith("--- ")) { inHunk = false; continue; }
      if (line.startsWith("@@ ")) {
        inHunk = true;
        const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        newLineNum = m ? Number(m[1]) || 1 : 1;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith("+") && !line.startsWith("+++")) {
        if (currentFile) scanAddedLine(currentFile, line.slice(1), newLineNum);
        newLineNum += 1;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        // 删除行不递增新文件行号
      } else if (line.startsWith(" ")) {
        newLineNum += 1;
      }
    }
  };

  let compareBaseRef = null;
  let compareHeadRef = null;

  if (useWorkingTree) {
    const q = ["-c", "core.quotepath=false"];
    const bigDiff = 20 * 1024 * 1024;
    const untrackedCall = { args: [...q, "ls-files", "--others", "--exclude-standard", "-z"] };
    let untrackedOut = "";
    if (headResolved) {
      compareBaseRef = "HEAD";
      const [statusOut, diffOut, lsOut] = await gitOutputsInOrder(repoRoot, [
        { args: [...q, "diff", "--name-status", "-z", "HEAD"] },
        { args: [...q, "diff", "-U0", "HEAD"], maxBuffer: bigDiff },
        untrackedCall,
      ]);
      for (const entry of parseNameStatusZ(statusOut)) classifyFileStatus(entry.file, entry.status);
      scanDiffText(diffOut);
      untrackedOut = lsOut;
    } else {
      const [cachedStatus, cachedDiff, unstagedStatus, unstagedDiff, lsOut] = await gitOutputsInOrder(repoRoot, [
        { args: [...q, "diff", "--name-status", "-z", "--cached"] },
        { args: [...q, "diff", "-U0", "--cached"], maxBuffer: bigDiff },
        { args: [...q, "diff", "--name-status", "-z"] },
        { args: [...q, "diff", "-U0"], maxBuffer: bigDiff },
        untrackedCall,
      ]);
      for (const entry of parseNameStatusZ(cachedStatus)) classifyFileStatus(entry.file, entry.status);
      scanDiffText(cachedDiff);

      // 无 HEAD 时还要扫描已暂存文件在工作区继续修改但未再 stage 的内容
      for (const entry of parseNameStatusZ(unstagedStatus)) classifyFileStatus(entry.file, entry.status === "A" ? "A" : "M");
      scanDiffText(unstagedDiff);
      untrackedOut = lsOut;
    }

    for (const rel of untrackedOut.split("\0").filter(Boolean)) {
      classifyFileStatus(rel, "?");
      scanTextFile(rel);
    }
  } else {
    compareBaseRef = hasBase ? flags.base.trim() : `${flags.head.trim()}~1`;
    compareHeadRef = hasHead ? flags.head.trim() : "HEAD";
    const range = hasBase && hasHead ? `${flags.base.trim()}..${flags.head.trim()}` : hasBase ? `${flags.base.trim()}..HEAD` : `${flags.head.trim()}~1..${flags.head.trim()}`;
    let useRootShow = false;
    if (!hasBase && hasHead) {
      try { execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", `${flags.head.trim()}~1`], { stdio: ["ignore", "pipe", "ignore"] }); }
      catch { useRootShow = true; compareBaseRef = null; }
    }
    const statusArgs = useRootShow
      ? ["-c", "core.quotepath=false", "show", "--format=", "--name-status", "-z", flags.head.trim()]
      : ["-c", "core.quotepath=false", "diff", "--name-status", "-z", range];
    const diffArgs = useRootShow
      ? ["-c", "core.quotepath=false", "show", "--format=", "-U0", flags.head.trim()]
      : ["-c", "core.quotepath=false", "diff", "-U0", range];
    for (const entry of parseNameStatusZ(execFileSync("git", ["-C", repoRoot, ...statusArgs], { encoding: "utf8" }))) {
      classifyFileStatus(entry.file, entry.status);
    }
    scanDiffText(execFileSync("git", ["-C", repoRoot, ...diffArgs], { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }));
  }

  // 检测 package.json 测试/门禁脚本篡改与无锁新增依赖
  const anyLockfileChanged = [...changedFilesMap.keys()].some((f) => LOCKFILE_NAMES.has(path.posix.basename(f)));
  for (const [changedFile, stCode] of changedFilesMap.entries()) {
    if (path.posix.basename(changedFile) !== "package.json" || stCode === "D") continue;
    const oldPkg = compareBaseRef ? readGitBlobJson(repoRoot, compareBaseRef, changedFile) : null;
    const newPkg = useWorkingTree ? readWorktreeJson(repoRoot, changedFile) : readGitBlobJson(repoRoot, compareHeadRef, changedFile);
    if (!newPkg || typeof newPkg !== "object") continue;

    const oldScripts = oldPkg?.scripts && typeof oldPkg.scripts === "object" ? oldPkg.scripts : {};
    const newScripts = newPkg?.scripts && typeof newPkg.scripts === "object" ? newPkg.scripts : {};

    if (oldPkg) {
      for (const sk of GATE_SCRIPT_KEYS) {
        const beforeVal = oldScripts[sk] ?? null;
        const afterVal = newScripts[sk] ?? null;
        if (beforeVal !== afterVal) {
          gateFilesSet.add(changedFile);
          recordGateRuleHit(changedFile, `gate:package-script:${sk}`);
          packageScriptsTouched.push({
            file: changedFile,
            script: sk,
            before: beforeVal,
            after: afterVal,
            ruleId: `gate:package-script:${sk}`,
          });
        }
      }
    } else {
      for (const sk of GATE_SCRIPT_KEYS) {
        const afterVal = typeof newScripts[sk] === "string" ? newScripts[sk].trim() : "";
        if (afterVal && /^(?:true|exit\s+0|echo\b.*)$/i.test(afterVal)) {
          gateFilesSet.add(changedFile);
          recordGateRuleHit(changedFile, `gate:fake-package-script:${sk}`);
          packageScriptsTouched.push({
            file: changedFile,
            script: sk,
            before: null,
            after: afterVal,
            ruleId: `gate:fake-package-script:${sk}`,
          });
        }
      }
    }

    const oldDeps = { ...(oldPkg?.dependencies || {}), ...(oldPkg?.devDependencies || {}), ...(oldPkg?.optionalDependencies || {}) };
    const newDeps = { ...(newPkg?.dependencies || {}), ...(newPkg?.devDependencies || {}), ...(newPkg?.optionalDependencies || {}) };
    const addedPkgs = Object.keys(newDeps).filter((dep) => !(dep in oldDeps));
    if (addedPkgs.length > 0 && !anyLockfileChanged) {
      const pkgDirRel = path.posix.dirname(changedFile);
      if (oldPkg || repoHasAnyLockfile(repoRoot, pkgDirRel) || !useWorkingTree) {
        unlockedDependencies.push({
          file: changedFile,
          packages: addedPkgs,
          ruleId: "gate:unlocked-dependency",
        });
      }
    }
  }

  const gateFilesTouched = [...gateFilesSet].sort();
  const testFilesAdded = [...testAddedSet].sort();
  const requiresCountersign =
    gateFilesTouched.length > 0 ||
    suppressionsAdded.length > 0 ||
    testGamingAdded.length > 0 ||
    packageScriptsTouched.length > 0 ||
    unlockedDependencies.length > 0 ||
    secretsAdded.length > 0 ||
    encodingIssues.length > 0;

  if (typeof flags.bus === "string" && flags.bus.trim()) {
    appendBusEvent(flags.bus.trim(), {
      type: "gate_tamper_diff",
      mode: useWorkingTree ? "working-tree" : "range",
      requiresCountersign,
      gateFilesCount: gateFilesTouched.length,
      suppressionsCount: suppressionsAdded.length,
    });
  }

  printOut(JSON.stringify({
    ok: true,
    repoRoot,
    mode: useWorkingTree ? "working-tree" : "range",
    gateFilesTouched,
    gateRuleHits,
    testFilesAdded,
    suppressionsAdded,
    testGamingAdded,
    packageScriptsTouched,
    unlockedDependencies,
    secretsAdded,
    encodingIssues,
    requiresCountersign,
  }, null, 2));
}

function normalizeModelForAgy(modelHint, _tier, effort, surface, explicitSpec) {
  const low = String(modelHint || "").trim().toLowerCase();
  const eff = effort && effort !== "max" ? effort : "high";
  if (surface === "swarm") {
    if (typeof explicitSpec?.swarmModel === "string" && explicitSpec.swarmModel.trim()) {
      return explicitSpec.swarmModel.trim();
    }
    if (low && /-(low|medium|high|xhigh)$/.test(low)) return low;
    if (low.includes("argon") || low.includes("carbon")) {
      return `${low}-${eff === "xhigh" ? "high" : eff}`;
    }
    if (low && low !== "inherit" && low !== "auto") return `${low}-${eff}`;
    return "inherit";
  }
  // 严守 Gemini 4 代际锁：AGY invoke_subagent 永远返回 "inherit"，绝不映射到 3.8 系列的 pro/flash/flash_lite
  return "inherit";
}

function getHarnessSection(cfg, harness) {
  if (!cfg?.harnesses || typeof cfg.harnesses !== "object") return null;
  for (const k of getHarnessKeys(harness)) {
    if (cfg.harnesses[k] && typeof cfg.harnesses[k] === "object") {
      return { key: k, section: cfg.harnesses[k] };
    }
  }
  return null;
}

function specHasExplicitBindings(spec) {
  return Boolean(spec?.bindings && typeof spec.bindings === "object" && Object.keys(spec.bindings).length > 0);
}

function canonicalDisplayHarness(raw) {
  const norm = normalizeHarnessName(raw);
  return norm === "antigravity" ? "agy" : norm;
}

function listConfiguredHarnesses(cfg) {
  const out = new Set();
  if (cfg?.harnesses && typeof cfg.harnesses === "object") {
    for (const [k, v] of Object.entries(cfg.harnesses)) {
      if (v && typeof v === "object" && v.slots && typeof v.slots === "object" && Object.keys(v.slots).length > 0) {
        out.add(canonicalDisplayHarness(k));
      }
    }
  }
  if (cfg?.slots && typeof cfg.slots === "object") {
    for (const slot of Object.values(cfg.slots)) {
      const pref = slot?.prefer || slot;
      if (pref?.bindings && typeof pref.bindings === "object") {
        for (const k of Object.keys(pref.bindings)) out.add(canonicalDisplayHarness(k));
      }
    }
  }
  return [...out].sort();
}

function getSlotFromConfig(cfg, rawRole, harness) {
  const r = String(rawRole || "workhorse").trim().toLowerCase();
  const mapped = mapRoleToSlotName(r);
  const hs = harness ? getHarnessSection(cfg, harness) : null;
  if (hs?.section?.slots && typeof hs.section.slots === "object") {
    if (hs.section.slots[mapped]) {
      return { slotName: mapped, slot: hs.section.slots[mapped], source: "harnesses", harnessSectionKey: hs.key };
    }
  }
  if (cfg?.slots && typeof cfg.slots === "object") {
    if (cfg.slots[mapped]) {
      const pref = cfg.slots[mapped]?.prefer || cfg.slots[mapped];
      if (harness && specHasExplicitBindings(pref) && !getHarnessKeys(harness).some((k) => Boolean(pref.bindings[k]))) {
        return { slotName: mapped, slot: null, missingForHarness: true, source: "slots" };
      }
      return { slotName: mapped, slot: cfg.slots[mapped], source: "slots" };
    }
  }
  const roles = cfg?.roles || {};
  if (r === "scout" || r === "fast") return { slotName: "scout", slot: roles.scout, source: "roles" };
  if (r === "architect" || r === "architect.primary") return { slotName: "architect.primary", slot: roles.architect?.primary, source: "roles" };
  if (r === "judge") {
    const judgePrimary = Array.isArray(roles.judge) ? roles.judge[0] || null : roles.judge;
    return { slotName: "judge", slot: judgePrimary || (Array.isArray(roles.reviewers) ? roles.reviewers[0] : null), source: "roles" };
  }
  if (r === "ui" || r === "ui.standard") return { slotName: "ui.standard", slot: roles.ui?.standard, source: "roles" };
  if (r === "ui.heavy") return { slotName: "ui.heavy", slot: roles.ui?.heavy, source: "roles" };
  if (r === "coder" || r === "coder.standard" || r === "workhorse") return { slotName: "coder.standard", slot: roles.coder?.standard, source: "roles" };
  if (r === "coder.heavy") return { slotName: "coder.heavy", slot: roles.coder?.heavy, source: "roles" };
  if (r === "verifier") return { slotName: "verifier", slot: roles.verifier, source: "roles" };
  if (r === "reviewer" || r === "reviewer.0" || r === "adversary") return { slotName: "reviewer.0", slot: Array.isArray(roles.reviewers) ? roles.reviewers[0] : null, source: "roles" };
  if (r.startsWith("reviewer.")) {
    const idx = Number(r.split(".")[1]);
    return { slotName: r, slot: Array.isArray(roles.reviewers) ? roles.reviewers[idx] || null : null, source: "roles" };
  }
  if (!hs && !cfg?.slots && !cfg?.roles && cfg?.harnesses && Object.keys(cfg.harnesses).length > 0) {
    return { slotName: mapped, slot: null, missingForHarness: true, source: "harnesses" };
  }
  return { slotName: r, slot: null };
}

function extractBindingPair(spec, harness) {
  if (!spec || typeof spec !== "object") return null;
  for (const k of getHarnessKeys(harness)) {
    if (spec.bindings?.[k] && typeof spec.bindings[k] === "object") {
      return { ...spec.bindings[k] };
    }
  }
  if (specHasExplicitBindings(spec)) return null;
  if (spec.providerInstanceId || spec.model || spec.swarmModel) {
    return {
      ...(spec.providerInstanceId ? { providerInstanceId: spec.providerInstanceId } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.swarmModel ? { swarmModel: spec.swarmModel } : {}),
      ...(spec.options && typeof spec.options === "object" ? { options: spec.options } : {}),
      ...(spec.family ? { family: spec.family } : {}),
    };
  }
  return null;
}

const MODELS_CATALOG_PATH = path.join(SOURCE_SKILLS_DIR, "zee", "models.json");
const FALLBACK_PARENT_ALIASES = new Set(["inherit-parent", "auto", "inherit"]);

function loadModelsCatalog() {
  try {
    return JSON.parse(fs.readFileSync(MODELS_CATALOG_PATH, "utf8"));
  } catch (e) {
    throw new Error(`无法读取模型梯队目录 ${MODELS_CATALOG_PATH}：${e.message}`);
  }
}

function isParentAlias(val) {
  return FALLBACK_PARENT_ALIASES.has(String(val || "").trim().toLowerCase());
}

function extractSlotRawModel(pref) {
  if (!pref || typeof pref !== "object") return "";
  return pref.model || pref.modelHint || pref.swarmModel || "";
}

function buildStandaloneResolved(harness, surface, role, extra = {}) {
  const isAdv = mapRoleToSlotName(role) === "adversary";
  return {
    harness,
    surface,
    role,
    effort: "medium",
    model: harness === "antigravity" ? "inherit" : null,
    standalone: true,
    singleFamilyDegraded: isAdv,
    ...(harness === "pi" ? { subagentArgs: {} } : {}),
    ...(harness === "t3" ? { delegateTarget: null } : {}),
    ...extra,
  };
}

function enforceOptionsEffortFloor(rawOptions) {
  if (!rawOptions || typeof rawOptions !== "object") return undefined;
  const out = { ...rawOptions };
  for (const k of ["thought_level", "reasoningEffort", "effort", "thinking"]) {
    if (typeof out[k] === "string" && out[k].trim()) {
      out[k] = enforceEffortFloor(out[k]);
    }
  }
  return out;
}

function prepareBriefForResolvedModel({ targetBusDir, role, repoRoot, unitId, authorFamily, reviewerFamily, singleFamilyDegraded }) {
  if (!targetBusDir || !fs.existsSync(targetBusDir)) return null;
  let effectiveRepo = repoRoot;
  let matchedUnit = null;
  const st = readRunState(targetBusDir);
  if (st) {
    if (!effectiveRepo && st.repoRoot) effectiveRepo = st.repoRoot;
    if (unitId && Array.isArray(st.units)) {
      matchedUnit = st.units.find((u) => u && String(u.id) === String(unitId)) || null;
    }
  }
  const { text, expectedReturn } = assembleRoleBrief({
    role,
    repoRoot: effectiveRepo || undefined,
    busDir: targetBusDir,
    unit: matchedUnit,
    authorFamily,
    reviewerFamily,
    singleFamilyDegraded,
  });
  const artDir = path.join(targetBusDir, "artifacts");
  fs.mkdirSync(artDir, { recursive: true });
  const unitSuffix = unitId ? `-${sanitizeSlug(unitId)}` : "";
  const briefFile = path.join(artDir, `role-brief-${sanitizeSlug(role)}${unitSuffix}.md`);
  const tmpFile = `${briefFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  try {
    fs.writeFileSync(tmpFile, `${text}\n`, "utf8");
    fs.renameSync(tmpFile, briefFile);
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
  return { briefFile, expectedReturn };
}

function cmdResolveModel(args) {
  const { flags } = parseCommandFlags("resolve-model", args);
  if (flags.help) { usage(); return; }
  const harness = normalizeHarnessName(flags.harness || detectActiveHarness());
  const defaultSurface =
    harness === "t3"
      ? "delegate_task"
      : harness === "antigravity"
        ? "invoke_subagent"
        : harness === "pi"
          ? "zee_subagent"
          : "native";
  const surface = String(flags.surface || defaultSurface).toLowerCase();
  const role = String(flags.role || "workhorse").toLowerCase();
  const configPath = resolveZeeConfigPath(flags.config);
  const allowStandalone = Boolean(flags["allow-standalone"]);
  const ignoreCooldown = Boolean(flags["ignore-cooldown"]);
  const isDryRun = Boolean(flags.dry);
  const ignoreBudget = Boolean(flags["ignore-budget"]);
  const delegateId = typeof flags["delegate-id"] === "string" && flags["delegate-id"].trim() ? flags["delegate-id"].trim() : "";
  const explicitRepo = typeof flags.repo === "string" && flags.repo.trim() ? path.resolve(flags.repo.trim()) : "";
  const unitId = typeof flags.unit === "string" && flags.unit.trim() ? flags.unit.trim() : "";

  let targetBusDir = null;
  if (typeof flags.bus === "string" && flags.bus.trim()) {
    targetBusDir = path.resolve(flags.bus.trim());
  } else if (explicitRepo) {
    const activeRuns = findActiveRunsForRepo(explicitRepo);
    const hit =
      activeRuns.find((r) => ["running", "in_progress"].includes(String(r.state?.status || "").toLowerCase())) ||
      activeRuns[0] ||
      null;
    if (hit) targetBusDir = hit.busDir;
  }

  const hasBusState = hasRunState(targetBusDir);
  if (hasBusState && !isDryRun && !ignoreBudget) {
    const preBudget = checkBudgetGate(targetBusDir, { delegateId });
    if (!preBudget.allowed) {
      appendBusEvent(targetBusDir, {
        type: "budget_blocked",
        source: "resolve-model",
        role,
        harness,
        delegateId: delegateId || null,
        reason: preBudget.reason,
      });
      printErr(JSON.stringify({ ok: false, code: "BUDGET_EXHAUSTED", error: preBudget.reason, budget: preBudget.metrics }, null, 2));
      exitCli(1);
    }
  }

  const finalizeAndPrint = (payload, standalone = false) => {
    const resolvedInfo = payload?.resolved || {};
    const briefInfo =
      targetBusDir && !isDryRun
        ? prepareBriefForResolvedModel({
            targetBusDir,
            role,
            repoRoot: explicitRepo,
            unitId,
            authorFamily: resolvedInfo.effectiveAuthorFamily || extractModelFamily(authorFamilyRaw),
            reviewerFamily: resolvedInfo.family || "",
            singleFamilyDegraded: Boolean(standalone || resolvedInfo.singleFamilyDegraded),
          })
        : null;
    let postBudget = null;
    if (hasBusState && !isDryRun && !ignoreBudget) {
      recordDispatchInState(targetBusDir, delegateId);
      postBudget = checkBudgetGate(targetBusDir);
      appendBusEvent(targetBusDir, {
        type: "resolve_model",
        role,
        harness,
        surface,
        standalone,
        singleFamilyDegraded: Boolean(payload.resolved?.singleFamilyDegraded),
        delegateId: delegateId || null,
        delegatesDispatched: postBudget.metrics.delegatesDispatched,
      });
    }
    if (briefInfo && payload.resolved) {
      payload.resolved.briefFile = briefInfo.briefFile;
      payload.resolved.expectedReturn = briefInfo.expectedReturn;
    }
    const out = {
      ...payload,
      ...(briefInfo ? { briefFile: briefInfo.briefFile, expectedReturn: briefInfo.expectedReturn } : {}),
      ...(postBudget ? { budget: postBudget.metrics, ...(postBudget.warning ? { budgetWarning: postBudget.reason } : {}) } : {}),
    };
    printOut(JSON.stringify(out, null, 2));
  };

  const authorFamilyRaw = typeof flags["author-family"] === "string" ? flags["author-family"].trim() : "";
  const targetSlotName = mapRoleToSlotName(role);

  const loadedConfig = readZeeConfig(configPath);
  if (!loadedConfig.ok && loadedConfig.code === "CONFIG_NOT_FOUND") {
    if (allowStandalone) {
      finalizeAndPrint(
        { ok: true, standalone: true, configPath, resolved: buildStandaloneResolved(harness, surface, role) },
        true,
      );
      return;
    }
    printOut(JSON.stringify({ ok: false, error: `未找到配置文件：${configPath}`, configPath }, null, 2));
    exitCli(1);
  }

  if (!loadedConfig.ok) {
    printOut(JSON.stringify({ ok: false, error: `配置文件解析失败：${loadedConfig.error}`, configPath }, null, 2));
    exitCli(1);
  }
  const cfg = loadedConfig.value;

  const { slotName, slot, missingForHarness, source } = getSlotFromConfig(cfg, role, harness);
  if (!slot) {
    if (missingForHarness && allowStandalone) {
      finalizeAndPrint(
        {
          ok: true,
          standalone: true,
          configPath,
          reason: `配置中未定义当前宿主 (${harness}) 的模型绑定，已降级为单兵模式`,
          resolved: buildStandaloneResolved(harness, surface, role),
        },
        true,
      );
      return;
    }
    if (missingForHarness) {
      printOut(JSON.stringify({
        ok: false,
        error: `配置中未找到当前宿主 (${harness}) 的模型槽位（已有宿主：${listConfiguredHarnesses(cfg).join(", ") || "无"}），请运行 /zee-setup 或附加 --allow-standalone`,
        configPath,
        harness,
        role,
      }, null, 2));
      exitCli(1);
    }
    printOut(JSON.stringify({ ok: false, error: `配置中未定义角色槽位 "${role}"`, configPath, role }, null, 2));
    exitCli(1);
  }

  // P0-3: adversary 槽位缺省 --author-family 时自动推导默认作者家族
  const getCandidateFamily = (spec, bind) =>
    source === "harnesses"
      ? bind?.family || spec?.family || extractModelFamily(bind?.model || spec?.swarmModel || spec?.modelHint || "")
      : bind?.family || extractModelFamily(bind?.model || "") || spec?.family || extractModelFamily(spec?.modelHint || "");

  let workhorsePreferFamily = "";
  const whInfo = getSlotFromConfig(cfg, "workhorse", harness);
  if (whInfo?.slot) {
    const whSpec = whInfo.slot.prefer || whInfo.slot;
    const whBind = extractBindingPair(whSpec, harness) || extractBindingPair(whInfo.slot, harness)?.prefer || extractBindingPair(whInfo.slot, harness);
    workhorsePreferFamily = getCandidateFamily(whSpec, whBind) || "";
  }

  let authorFam = authorFamilyRaw ? extractModelFamily(authorFamilyRaw) : "";
  if (!authorFam && targetSlotName === "adversary") {
    const piEnvModel = typeof process.env.PI_MODEL === "string" && process.env.PI_MODEL.trim() ? extractModelFamily(process.env.PI_MODEL) : "";
    authorFam = piEnvModel || (harness === "antigravity" ? "gemini" : workhorsePreferFamily);
  }
  const needsCrossFamily = Boolean(authorFam && targetSlotName === "adversary");

  let activeSpec = slot?.prefer || slot;
  let activeBinding = extractBindingPair(activeSpec, harness) || extractBindingPair(slot, harness)?.prefer || extractBindingPair(slot, harness);
  let cooldownFallback = null;
  let crossFamilyFallback = null;
  let cooldownWarning = null;

  const hsForSingle = getHarnessSection(cfg, harness);
  const allowSingleFamily = Boolean(hsForSingle?.section?.singleFamily || cfg?.singleFamily || harness === "antigravity");

  const initialModelRef = activeBinding?.model || activeSpec?.modelHint || activeSpec?.model || activeSpec?.swarmModel || "";
  const initialFam = getCandidateFamily(activeSpec, activeBinding);
  const initialSameFamilyConflict = Boolean(needsCrossFamily && !allowSingleFamily && initialFam && initialFam === authorFam);

  const healthNow = Date.now();
  let cachedProviderHealth = null;
  const checkModelCooldown = (provider, model) => {
    if (ignoreCooldown || !model || isParentAlias(model)) return { active: false };
    if (!cachedProviderHealth) cachedProviderHealth = readProviderHealth(undefined, healthNow);
    return getModelCooldown(provider, model, healthNow, undefined, cachedProviderHealth);
  };

  const initialCd =
    !ignoreCooldown && !isParentAlias(initialModelRef)
      ? (() => {
          const mId = activeBinding?.model || activeSpec?.modelHint || activeSpec?.swarmModel;
          return checkModelCooldown(activeBinding?.providerInstanceId, mId);
        })()
      : { active: false };

  if (initialCd.active || initialSameFamilyConflict) {
    const candidateSpecs = [];
    if (slot?.backup) candidateSpecs.push({ spec: slot.backup, bind: extractBindingPair(slot.backup, harness) || extractBindingPair(slot, harness)?.backup });
    const slotMap = hsForSingle?.section?.slots || cfg?.slots;
    if (slotMap && typeof slotMap === "object") {
      const borrowOrder =
        targetSlotName === "adversary"
          ? ["workhorse", "fast"]
          : targetSlotName === "workhorse"
            ? ["adversary"]
            : targetSlotName === "fast"
              ? ["workhorse"]
              : [];
      for (const extraName of borrowOrder) {
        const extraSlot = slotMap[extraName];
        if (!extraSlot) continue;
        if (extraSlot.prefer) candidateSpecs.push({ spec: extraSlot.prefer, bind: extractBindingPair(extraSlot.prefer, harness) });
        if (extraSlot.backup) candidateSpecs.push({ spec: extraSlot.backup, bind: extractBindingPair(extraSlot.backup, harness) });
      }
    }
    if (source === "roles" && cfg?.roles && typeof cfg.roles === "object") {
      const pushRoleSlotCandidates = (entry) => {
        if (!entry || typeof entry !== "object" || entry === slot) return;
        const prefSpec = entry.prefer || entry;
        const prefBind = extractBindingPair(prefSpec, harness) || extractBindingPair(entry, harness)?.prefer || extractBindingPair(entry, harness);
        if (prefSpec) candidateSpecs.push({ spec: prefSpec, bind: prefBind });
        if (entry.backup) {
          candidateSpecs.push({
            spec: entry.backup,
            bind: extractBindingPair(entry.backup, harness) || extractBindingPair(entry, harness)?.backup,
          });
        }
      };
      if (role === "reviewer" || role === "adversary" || role.startsWith("reviewer.")) {
        if (Array.isArray(cfg.roles.reviewers)) {
          for (const rev of cfg.roles.reviewers) pushRoleSlotCandidates(rev);
        }
      } else if (role === "judge") {
        if (Array.isArray(cfg.roles.judge)) {
          for (const j of cfg.roles.judge) pushRoleSlotCandidates(j);
        } else if (cfg.roles.judge) {
          pushRoleSlotCandidates(cfg.roles.judge);
        }
        if (Array.isArray(cfg.roles.reviewers)) {
          for (const rev of cfg.roles.reviewers) pushRoleSlotCandidates(rev);
        }
      } else if (role === "coder" || role === "coder.standard" || role === "workhorse") {
        pushRoleSlotCandidates(cfg.roles.coder?.heavy);
      } else if (role === "coder.heavy") {
        pushRoleSlotCandidates(cfg.roles.coder?.standard);
      } else if (role === "ui" || role === "ui.standard") {
        pushRoleSlotCandidates(cfg.roles.ui?.heavy);
      } else if (role === "ui.heavy") {
        pushRoleSlotCandidates(cfg.roles.ui?.standard);
      }
    }
    let switched = false;
    for (const cand of candidateSpecs) {
      const bSpec = cand.spec;
      const bBind = cand.bind;
      const bModelId = bBind?.model || bSpec?.modelHint || bSpec?.swarmModel;
      if (!bModelId) continue;
      const bFam = getCandidateFamily(bSpec, bBind);
      if (needsCrossFamily && !allowSingleFamily && bFam && bFam === authorFam) continue;
      const bCd = checkModelCooldown(bBind?.providerInstanceId, bModelId);
      if (bCd.active) continue;
      if (initialCd.active) {
        cooldownFallback = { skippedKey: initialCd.key, reason: initialCd.entry?.reason || "cooldown", remainingSec: initialCd.remainingSec };
      } else if (initialSameFamilyConflict) {
        crossFamilyFallback = { skippedFamily: initialFam, authorFamily: authorFam };
      }
      activeSpec = bSpec;
      activeBinding = bBind;
      switched = true;
      break;
    }
    if (!switched && initialCd.active) {
      cooldownWarning = {
        allCooledDown: true,
        key: initialCd.key,
        remainingSec: initialCd.remainingSec,
        reason: initialCd.entry?.reason || "cooldown",
      };
    }
  }

  const finalFamCheck = getCandidateFamily(activeSpec, activeBinding);
  if (needsCrossFamily && !allowSingleFamily && finalFamCheck && finalFamCheck === authorFam) {
    printOut(
      JSON.stringify(
        {
          ok: false,
          error: `[resolve-model:${role}] 跨家族拦截：解析结果家族 "${finalFamCheck}" 与作者家族 "${authorFam}" 相同且无健康异构备胎`,
          role,
          authorFamily: authorFam,
          resolvedFamily: finalFamCheck,
        },
        null,
        2,
      ),
    );
    exitCli(1);
  }

  const effort = enforceEffortFloor(activeSpec?.effort || "medium");
  const effectiveRawModel = activeBinding?.model || activeSpec?.model || activeSpec?.modelHint || "";
  const hasExplicitSwarmModel = Boolean(harness === "antigravity" && (activeBinding?.swarmModel || activeSpec?.swarmModel));
  if (isParentAlias(effectiveRawModel) && !hasExplicitSwarmModel) {
    const aliasSingleDegraded = targetSlotName === "adversary";
    let resolvedAlias;
    if (harness === "antigravity") {
      resolvedAlias = {
        harness: "antigravity",
        surface,
        role,
        slot: slotName,
        inheritParent: true,
        model: "inherit",
        effectiveEffort: effort,
        binding: null,
        fallbackOn429: "inherit",
        singleFamilyDegraded: aliasSingleDegraded,
      };
    } else if (harness === "t3") {
      resolvedAlias = {
        harness: "t3",
        surface,
        role,
        slot: slotName,
        inheritParent: true,
        modelHint: effectiveRawModel,
        effort,
        binding: null,
        delegateTarget: null,
        backup: slot?.backup || null,
        singleFamilyDegraded: aliasSingleDegraded,
      };
    } else {
      resolvedAlias = {
        harness,
        surface,
        role,
        slot: slotName,
        inheritParent: true,
        modelHint: effectiveRawModel,
        effort,
        binding: null,
        ...(harness === "pi" ? { subagentArgs: { thinkingLevel: effort } } : {}),
        backup: slot?.backup || null,
        singleFamilyDegraded: aliasSingleDegraded,
      };
    }
    finalizeAndPrint({ ok: true, resolved: resolvedAlias }, false);
    return;
  }

  const resolvedFamily =
    source === "harnesses"
      ? activeBinding?.family || activeSpec?.family || extractModelFamily(activeBinding?.model || activeSpec?.swarmModel || activeSpec?.modelHint || "")
      : activeBinding?.family || extractModelFamily(activeBinding?.model || "") || activeSpec?.family || extractModelFamily(activeSpec?.modelHint || "");

  const singleFamilyDegraded = Boolean(
    targetSlotName === "adversary" &&
      (allowSingleFamily && (!resolvedFamily || (authorFam && resolvedFamily === authorFam))),
  );

  // 三个宿主分支共用的尾部字段（保持在对象末尾，JSON 键序不变）
  const commonTail = {
    singleFamilyDegraded,
    ...(authorFam && targetSlotName === "adversary" ? { effectiveAuthorFamily: authorFam } : {}),
    ...(cooldownFallback ? { cooldownFallback } : {}),
    ...(crossFamilyFallback ? { crossFamilyFallback } : {}),
    ...(cooldownWarning ? { cooldownWarning } : {}),
  };

  let resolved;
  if (harness === "antigravity") {
    resolved = {
      harness: "antigravity",
      surface,
      role,
      slot: slotName,
      model: normalizeModelForAgy(activeBinding?.model || activeSpec?.modelHint || activeSpec?.model, activeSpec?.tier, effort, surface, { ...activeSpec, ...(activeBinding || {}) }),
      swarmModel: activeBinding?.swarmModel || activeSpec?.swarmModel || null,
      family: resolvedFamily,
      effectiveEffort: effort,
      binding: activeBinding,
      fallbackOn429: "inherit",
      ...commonTail,
    };
  } else if (harness === "t3") {
    const safeOptions = enforceOptionsEffortFloor(activeBinding?.options);
    const delegateTarget = {
      ...(activeBinding?.providerInstanceId ? { providerInstanceId: activeBinding.providerInstanceId } : {}),
      ...(activeBinding?.model ? { model: activeBinding.model } : {}),
      ...(safeOptions ? { options: safeOptions } : {}),
    };
    resolved = {
      harness: "t3",
      surface,
      role,
      slot: slotName,
      modelHint: activeSpec?.modelHint || activeBinding?.model || null,
      family: resolvedFamily,
      effort,
      binding: activeBinding,
      delegateTarget,
      backup: slot?.backup || null,
      ...commonTail,
    };
  } else {
    resolved = {
      harness,
      surface,
      role,
      slot: slotName,
      model: activeBinding?.model || activeSpec?.modelHint || null,
      modelHint: activeSpec?.modelHint || activeBinding?.model || null,
      family: resolvedFamily,
      effort,
      binding: activeBinding,
      ...(harness === "pi" || harness === "local"
        ? {
            subagentArgs: {
              ...(activeBinding?.providerInstanceId ? { provider: activeBinding.providerInstanceId } : {}),
              ...(activeBinding?.model ? { model: activeBinding.model } : {}),
              thinkingLevel: effort,
            },
          }
        : {}),
      backup: slot?.backup || null,
      ...commonTail,
    };
  }

  finalizeAndPrint({ ok: true, resolved }, false);
}

function cmdProviderHealth(args) {
  const { flags, positional } = parseCommandFlags("provider-health", args);
  if (flags.help) { usage(); return; }
  if (flags.record !== undefined && flags.record !== false) {
    const rawTarget = typeof flags.record === "string" && flags.record.trim() ? flags.record.trim() : String(positional[0] || "").trim();
    if (!rawTarget) {
      failInvalidArgs(
        "provider-health --record 缺少目标模型标识",
        "用法：provider-health --record <provider/model> [--provider <p>] [--kind rate_limit|transient_5xx] [--reason <r>] [--ttl-ms <ms>]",
      );
    }
    let provider = typeof flags.provider === "string" && flags.provider.trim() ? flags.provider.trim() : undefined;
    let model = rawTarget;
    if (!provider && rawTarget.includes("/") && !rawTarget.startsWith("auto/")) {
      const idx = rawTarget.indexOf("/");
      provider = rawTarget.slice(0, idx);
      model = rawTarget.slice(idx + 1);
    } else if (provider && model.toLowerCase().startsWith(`${provider.toLowerCase()}/`)) {
      model = model.slice(provider.length + 1);
    }
    const rawKind = String(flags.kind || "rate_limit").trim().toLowerCase();
    const kind = rawKind === "transient_5xx" || rawKind === "5xx" ? "transient_5xx" : "rate_limit";
    const ttlMs = Number(flags["ttl-ms"]);
    const rec = recordModelCooldown(provider, model, {
      kind,
      ...(typeof flags.reason === "string" && flags.reason.trim() ? { reason: flags.reason.trim() } : {}),
      ...(typeof flags["error-snippet"] === "string" ? { errorSnippet: flags["error-snippet"] } : {}),
      ...(Number.isFinite(ttlMs) && ttlMs > 0 ? { ttlMs } : {}),
    });
    printOut(JSON.stringify({ ok: Boolean(rec), recorded: rec }, null, 2));
    return;
  }
  if (flags.clear !== undefined && flags.clear !== false) {
    const targetKey = typeof flags.clear === "string" ? flags.clear : positional[0];
    printOut(JSON.stringify({ ok: true, ...clearModelCooldown(targetKey) }, null, 2));
    return;
  }
  const cooldowns = listActiveCooldowns();
  printOut(JSON.stringify({ ok: true, healthPath: resolveProviderHealthPath(), activeCount: cooldowns.length, cooldowns }, null, 2));
}

function isParentAliasSlot(pref) {
  if (!pref || typeof pref !== "object") return false;
  if (pref.swarmModel || pref.providerInstanceId || pref.family) return false;
  return isParentAlias(extractSlotRawModel(pref));
}

function validateSlotTable(slotsObj, label, allowSingleFamily, errors, warnings, isActiveTarget = true) {
  const pushErr = (msg) => (isActiveTarget ? errors.push(msg) : warnings.push(`[非当前宿主] ${msg}`));
  for (const sName of ["fast", "workhorse", "adversary"]) {
    const s = slotsObj?.[sName];
    const pref = s?.prefer;
    const rawModel = extractSlotRawModel(pref);
    const hasAnyBindingModel = Boolean(
      pref?.bindings &&
        typeof pref.bindings === "object" &&
        Object.values(pref.bindings).some((b) => b && typeof b === "object" && (b.model || b.swarmModel)),
    );
    if (!rawModel && !hasAnyBindingModel) {
      pushErr(`${label}.${sName}.prefer 缺失`);
    }
    const prefEffort = String(pref?.effort || "").trim().toLowerCase();
    if (prefEffort && ["low", "minimal", "off", "none"].includes(prefEffort)) {
      warnings.push(`${label}.${sName}.prefer.effort 为 "${prefEffort}"，已过低；最低思考档位为 "medium"（运行期已自动提升至 "medium"）`);
    }
  }
  const wRaw = extractSlotRawModel(slotsObj?.workhorse?.prefer);
  const aRaw = extractSlotRawModel(slotsObj?.adversary?.prefer);
  const wIsAlias = isParentAliasSlot(slotsObj?.workhorse?.prefer);
  const aIsAlias = isParentAliasSlot(slotsObj?.adversary?.prefer);
  if (aIsAlias) {
    warnings.push(`${label}.adversary 使用父模型别名 (${aRaw})，未启用独立跨家族对抗审查`);
  }
  if (!wIsAlias && !aIsAlias) {
    const wf = slotsObj?.workhorse?.prefer?.family || extractModelFamily(wRaw);
    const af = slotsObj?.adversary?.prefer?.family || extractModelFamily(aRaw);
    if (wf && af && wf === af) {
      const msg = `${label}: workhorse (${wf}) 与 adversary (${af}) 属于同一模型家族`;
      if (allowSingleFamily) warnings.push(`${msg}（已启用 singleFamily 单家族豁免）`);
      else pushErr(`${msg}（非 singleFamily 模式必须为不同模型家族）`);
    }
  }
}

function readStdinText() {
  return activeIo.readStdin();
}

function extractOptionFromT3Model(modelObj) {
  if (!Array.isArray(modelObj?.options)) return { optionKey: null, supportedEfforts: null };
  const preferredKeys = ["thought_level", "reasoningEffort", "effort", "thinking"];
  for (const k of preferredKeys) {
    const found = modelObj.options.find((o) => o && o.id === k && Array.isArray(o.values));
    if (found) return { optionKey: k, supportedEfforts: found.values };
  }
  return { optionKey: null, supportedEfforts: null };
}

const NOISE_LINE_RE = /^(?:warning|warn|error|err|note|info|hint|total|deprecated|usage)\b\s*[:\-]/i;

function parseCandidateModelsInput(rawText, harness) {
  const trimmed = stripAnsiAndControl(String(rawText || "")).replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { items: [], inferredPreferProvider: null };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.providers)) {
      const activeProviders = parsed.providers.filter((p) => p && p.canRunChildTask === true && Array.isArray(p.models) && p.models.length > 0);
      const hasNativeNonPi = activeProviders.some((p) => p.providerInstanceId !== "pi" && p.driverKind !== "pi");
      const targetProviders =
        harness === "t3" && hasNativeNonPi
          ? activeProviders.filter((p) => p.providerInstanceId !== "pi" && p.driverKind !== "pi")
          : activeProviders;
      const items = [];
      for (const prov of targetProviders) {
        for (const m of prov.models) {
          if (!m?.id) continue;
          const { optionKey, supportedEfforts } = extractOptionFromT3Model(m);
          items.push({
            providerInstanceId: prov.providerInstanceId || prov.driverKind || "",
            model: String(m.id).trim(),
            optionKey,
            supportedEfforts,
          });
        }
      }
      return { items, inferredPreferProvider: parsed.inheritedProviderInstanceId || null };
    }
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
    const items = arr
      .map((entry) => {
        if (typeof entry === "string") {
          const s = entry.trim();
          const slash = s.indexOf("/");
          if (slash > 0 && !s.startsWith("auto/") && !s.startsWith("magpie-")) {
            return { providerInstanceId: s.slice(0, slash), model: s.slice(slash + 1), optionKey: null, supportedEfforts: null };
          }
          return { providerInstanceId: "", model: s, optionKey: null, supportedEfforts: null };
        }
        if (entry && typeof entry === "object" && (entry.model || entry.id)) {
          return {
            providerInstanceId: String(entry.providerInstanceId || entry.provider || "").trim(),
            model: String(entry.model || entry.id).trim(),
            optionKey: entry.optionKey || null,
            supportedEfforts: Array.isArray(entry.supportedEfforts) ? entry.supportedEfforts : null,
          };
        }
        return null;
      })
      .filter((x) => x && x.model);
    return { items, inferredPreferProvider: null };
  }

  const items = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=─━]+$/.test(line) || /^provider\s+model\b/i.test(line) || NOISE_LINE_RE.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length >= 2) {
      if (/:$/.test(cols[0])) continue;
      items.push({ providerInstanceId: cols[0].trim(), model: cols[1].trim(), optionKey: null, supportedEfforts: null });
    } else if (cols.length === 1 && cols[0] && !/:$/.test(cols[0])) {
      items.push({ providerInstanceId: "", model: cols[0].trim(), optionKey: null, supportedEfforts: null });
    }
  }
  return { items, inferredPreferProvider: null };
}

function enforceEffortFloor(rawEffort) {
  const low = String(rawEffort || "medium").trim().toLowerCase();
  if (!low || low === "low" || low === "minimal" || low === "off" || low === "none") return "medium";
  return low;
}

function clampEffort(targetEffort, maxRuleEffort, supportedEfforts, ladder) {
  const safeLadder = Array.isArray(ladder) && ladder.length > 0 ? ladder.filter((e) => !["low", "minimal", "off", "none"].includes(String(e).toLowerCase())) : ["medium", "high", "xhigh"];
  const effectiveLadder = safeLadder.length > 0 ? safeLadder : ["medium", "high", "xhigh"];
  const idxOf = (eff) => effectiveLadder.indexOf(String(eff || "").toLowerCase());
  let maxIdx = effectiveLadder.length - 1;
  const ruleIdx = idxOf(enforceEffortFloor(maxRuleEffort));
  if (ruleIdx >= 0) maxIdx = Math.min(maxIdx, ruleIdx);
  let targetIdx = idxOf(enforceEffortFloor(targetEffort));
  if (targetIdx < 0) targetIdx = 0;
  const clampedIdx = Math.min(targetIdx, maxIdx);

  if (Array.isArray(supportedEfforts) && supportedEfforts.length > 0) {
    const supSet = new Set(supportedEfforts.map((s) => String(s).toLowerCase()));
    for (let i = clampedIdx; i >= 0; i--) {
      if (supSet.has(effectiveLadder[i])) return enforceEffortFloor(effectiveLadder[i]);
    }
    for (let i = clampedIdx + 1; i < effectiveLadder.length; i++) {
      if (supSet.has(effectiveLadder[i])) return enforceEffortFloor(effectiveLadder[i]);
    }
  }
  return enforceEffortFloor(effectiveLadder[clampedIdx] || "medium");
}

function scoreModelByRules(baseModel, rules, defaultScore, defaultMaxEffort) {
  for (const rule of rules || []) {
    if (new RegExp(rule.pattern, "i").test(baseModel)) {
      return { matched: true, score: Number(rule.score) || defaultScore, maxEffort: rule.maxEffort || defaultMaxEffort };
    }
  }
  return { matched: false, score: defaultScore, maxEffort: defaultMaxEffort };
}

function formatRecommendedEntry(entry, roleSlot, harness, targetEffort, ladder) {
  if (!entry) return null;
  const maxEffort = roleSlot === "fast" ? entry.fastMaxEffort : entry.flagshipMaxEffort;
  const effort = clampEffort(targetEffort, maxEffort, entry.supportedEfforts, ladder);
  if (harness === "t3") {
    return {
      family: entry.family,
      modelHint: entry.baseModel,
      effort,
      providerInstanceId: entry.providerInstanceId,
      model: entry.model,
      ...(entry.optionKey ? { options: { [entry.optionKey]: effort } } : {}),
    };
  }
  if (harness === "antigravity") {
    const cleanBase = entry.baseModel.replace(/-(?:low|medium|high|xhigh)$/i, "");
    return {
      family: entry.family,
      modelHint: cleanBase,
      effort,
      model: "inherit",
      swarmModel: `${cleanBase}-${effort}`,
    };
  }
  return {
    family: entry.family,
    modelHint: entry.baseModel,
    effort,
    ...(entry.providerInstanceId ? { providerInstanceId: entry.providerInstanceId } : {}),
    model: entry.model,
  };
}

async function cmdRecommendModels(args) {
  const { flags } = parseCommandFlags("recommend-models", args);
  if (flags.help) { usage(); return; }
  const harness = normalizeHarnessName(flags.harness || detectActiveHarness());
  const catalog = loadModelsCatalog();
  const budgetKey = String(flags.budget || "medium").trim().toLowerCase();
  const budgetSpec = catalog.budgets?.[budgetKey];
  if (!budgetSpec) {
    printErr(JSON.stringify({ ok: false, error: `未知 budget "${budgetKey}"，可选：${Object.keys(catalog.budgets || {}).join(", ")}` }));
    exitCli(1);
  }

  let rawText = typeof flags.models === "string" ? flags.models : "";
  if (!rawText) {
    const fileArg = typeof flags["models-file"] === "string" ? flags["models-file"] : null;
    if (fileArg === "-") rawText = await readStdinText();
    else if (fileArg) rawText = fs.readFileSync(path.resolve(fileArg), "utf8");
    else if (!activeIo.stdinIsTTY()) rawText = await readStdinText();
  }
  if (!rawText || !rawText.trim()) {
    printErr(JSON.stringify({ ok: false, error: "缺少输入模型清单：请通过 stdin、--models 或 --models-file 传入" }));
    exitCli(1);
  }

  let parsed;
  try {
    parsed = parseCandidateModelsInput(rawText, harness);
  } catch (e) {
    printErr(JSON.stringify({ ok: false, error: `模型清单解析失败：${e.message}` }));
    exitCli(1);
  }

  const preferProvider = String(flags["prefer-provider"] || parsed.inferredPreferProvider || "").trim().toLowerCase();
  const rawLadder = Array.isArray(catalog.effortLadder) ? catalog.effortLadder : ["medium", "high", "xhigh"];
  const ladder = rawLadder.filter((e) => !["low", "minimal", "off", "none"].includes(String(e).toLowerCase()));
  const excludeRes = (catalog.tierRules?.excludeFromSubagents || []).map((p) => new RegExp(p, "i"));
  const optInRes = (catalog.tierRules?.optInOnly || []).map((p) => new RegExp(p, "i"));

  const enriched = [];
  for (const item of parsed.items) {
    const lowModel = item.model.toLowerCase();
    let baseModel = (lowModel.split("/").pop() || lowModel).trim();
    if (harness === "antigravity") {
      baseModel = baseModel.replace(/-(?:low|medium|high|xhigh)$/i, "");
    }
    if (!baseModel || isParentAlias(baseModel) || excludeRes.some((re) => re.test(baseModel) || re.test(lowModel))) continue;
    let routePriority = 1;
    if (harness === "t3") {
      if (!lowModel.includes("/")) routePriority = 4;
      else if (lowModel.startsWith("auto/")) routePriority = 2;
      else routePriority = 1;
    } else {
      if (lowModel.startsWith("auto/")) routePriority = 3;
      else if (!lowModel.includes("/")) routePriority = 2;
      else routePriority = 1;
    }
    const flagshipInfo = scoreModelByRules(baseModel, catalog.tierRules?.flagship, 70, "xhigh");
    const fastInfo = scoreModelByRules(baseModel, catalog.tierRules?.fastQuality, 65, "high");
    const providerBonus = preferProvider && item.providerInstanceId.toLowerCase() === preferProvider ? 2 : 0;
    const isOptIn = optInRes.some((re) => re.test(baseModel) || re.test(lowModel));
    const family = extractModelFamily(baseModel);
    enriched.push({
      key: `${item.providerInstanceId}\0${item.model}`.toLowerCase(),
      dedupKey: harness === "t3" || harness === "antigravity" ? baseModel : `${item.providerInstanceId.toLowerCase()}\0${baseModel}`,
      providerInstanceId: item.providerInstanceId,
      model: item.model,
      baseModel,
      family,
      optionKey: item.optionKey,
      supportedEfforts: item.supportedEfforts,
      routePriority,
      providerBonus,
      flagshipScore: flagshipInfo.score + providerBonus,
      flagshipMaxEffort: flagshipInfo.maxEffort,
      fastScore: fastInfo.score + providerBonus,
      fastMaxEffort: fastInfo.maxEffort,
      matchedFastRule: fastInfo.matched,
      isOptIn,
    });
  }

  const dedupMap = new Map();
  const skippedDuplicates = [];
  for (const cand of enriched) {
    const existing = dedupMap.get(cand.dedupKey);
    if (!existing) {
      dedupMap.set(cand.dedupKey, cand);
      continue;
    }
    const candBetter =
      cand.routePriority > existing.routePriority ||
      (cand.routePriority === existing.routePriority && cand.providerBonus > existing.providerBonus);
    if (candBetter) {
      skippedDuplicates.push({ dropped: existing.model, kept: cand.model, reason: "duplicate_base_model" });
      dedupMap.set(cand.dedupKey, cand);
    } else {
      skippedDuplicates.push({ dropped: cand.model, kept: existing.model, reason: "duplicate_base_model" });
    }
  }

  const deduped = [...dedupMap.values()];
  const optInCandidates = deduped.filter((m) => m.isOptIn);
  let eligible = deduped.filter((m) => !m.isOptIn);
  const warnings = [];
  let fallbackToOptIn = false;

  if (eligible.length === 0 && optInCandidates.length > 0) {
    eligible = optInCandidates;
    fallbackToOptIn = true;
    warnings.push("未检测到 Tier S/A 旗舰候选，已兜底使用 opt-in 轻量/第三方模型。");
  }
  if (eligible.length === 0) {
    printErr(JSON.stringify({ ok: false, error: "过滤后没有可用于子代理的候选模型", harness }));
    exitCli(1);
  }

  const flagshipRanked = [...eligible].sort((a, b) => b.flagshipScore - a.flagshipScore || b.fastScore - a.fastScore);
  const workhorsePrefer = flagshipRanked[0];
  const restWh = flagshipRanked.filter((m) => m.key !== workhorsePrefer.key);
  const bestWhAny = restWh[0] || null;
  const bestWhDiffFam = restWh.find((m) => m.family && workhorsePrefer.family && m.family !== workhorsePrefer.family) || null;
  const workhorseBackup = bestWhDiffFam && bestWhAny && bestWhAny.flagshipScore - bestWhDiffFam.flagshipScore <= 6 ? bestWhDiffFam : bestWhAny;

  const diffFromWh = flagshipRanked.filter((m) =>
    workhorsePrefer.family && m.family ? m.family !== workhorsePrefer.family : m.key !== workhorsePrefer.key,
  );
  let singleFamily = false;
  let adversaryPrefer;
  if (diffFromWh.length > 0) {
    adversaryPrefer = diffFromWh[0];
  } else {
    singleFamily = true;
    adversaryPrefer = restWh[0] || workhorsePrefer;
    warnings.push(`当前可用模型仅单一家族 (${workhorsePrefer.family || "unknown"})，已自动标记 singleFamily: true。`);
  }

  const restAdv = flagshipRanked.filter((m) => m.key !== adversaryPrefer.key);
  const adversaryBackup =
    restAdv.find((m) => m.family !== workhorsePrefer.family && m.family !== adversaryPrefer.family) ||
    restAdv.find((m) => m.family !== workhorsePrefer.family) ||
    restAdv[0] ||
    null;

  const fastRanked = [...eligible].sort((a, b) => {
    if (b.fastScore !== a.fastScore) return b.fastScore - a.fastScore;
    const aIsWh = a.key === workhorsePrefer.key ? 1 : 0;
    const bIsWh = b.key === workhorsePrefer.key ? 1 : 0;
    if (aIsWh !== bIsWh) return aIsWh - bIsWh;
    return b.flagshipScore - a.flagshipScore;
  });
  let fastPrefer = fastRanked[0];
  if (fastPrefer.key === workhorsePrefer.key) {
    const altFast = fastRanked.find((m) => m.key !== workhorsePrefer.key && m.matchedFastRule);
    if (altFast) fastPrefer = altFast;
  }
  const restFast = fastRanked.filter((m) => m.key !== fastPrefer.key);
  const fastBackup = restFast.find((m) => fastPrefer.family && m.family && m.family !== fastPrefer.family) || restFast[0] || null;

  const efforts = budgetSpec.efforts || { fast: "medium", workhorse: "high", adversary: "high" };
  const slots = {
    fast: {
      prefer: formatRecommendedEntry(fastPrefer, "fast", harness, efforts.fast, ladder),
      ...(fastBackup ? { backup: formatRecommendedEntry(fastBackup, "fast", harness, efforts.fast, ladder) } : {}),
    },
    workhorse: {
      prefer: formatRecommendedEntry(workhorsePrefer, "workhorse", harness, efforts.workhorse, ladder),
      ...(workhorseBackup ? { backup: formatRecommendedEntry(workhorseBackup, "workhorse", harness, efforts.workhorse, ladder) } : {}),
    },
    adversary: {
      prefer: formatRecommendedEntry(adversaryPrefer, "adversary", harness, efforts.adversary, ladder),
      ...(adversaryBackup ? { backup: formatRecommendedEntry(adversaryBackup, "adversary", harness, efforts.adversary, ladder) } : {}),
    },
  };

  printOut(JSON.stringify({
    ok: true,
    harness,
    budget: budgetKey,
    budgetLabel: budgetSpec.label,
    singleFamily,
    fallbackToOptIn,
    warnings,
    harnessConfig: {
      budget: budgetKey,
      ...(singleFamily ? { singleFamily: true } : {}),
      slots,
    },
    optInModels: optInCandidates.map((m) => ({
      ...(m.providerInstanceId ? { providerInstanceId: m.providerInstanceId } : {}),
      model: m.model,
      family: m.family,
    })),
    skippedDuplicates,
  }, null, 2));
}

// 常见情况（有工作区的仓库）只起 1 个 git 进程；status 失败（非仓库/裸仓）再用 rev-parse 区分
function probeGitWorkTree(targetRepo) {
  try {
    const out = execFileSync("git", ["-C", targetRepo, "status", "--porcelain=v2", "--branch", "--no-ahead-behind"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const lines = out.split(/\r?\n/).filter(Boolean);
    const oidLine = lines.find((l) => l.startsWith("# branch.oid ")) || "";
    return {
      isGitRepo: true,
      hasHeadCommit: oidLine !== "" && oidLine !== "# branch.oid (initial)",
      dirtyFilesCount: lines.filter((l) => !l.startsWith("#")).length,
    };
  } catch {}
  const probe = probeGitHead(targetRepo);
  return { isGitRepo: probe.isGitRepo, hasHeadCommit: probe.hasHeadCommit, dirtyFilesCount: 0 };
}

function detectProjectProfile(targetRepo, verifyCtlPath, verifySkillPath) {
  const { isGitRepo, hasHeadCommit, dirtyFilesCount } = probeGitWorkTree(targetRepo);

  let packageManager = null;
  const detectedCmds = { test: null, lint: null, typecheck: null, build: null, dev: null };
  let appShape = "empty";

  const pkgPath = path.join(targetRepo, "package.json");
  if (fs.existsSync(pkgPath)) {
    if (fs.existsSync(path.join(targetRepo, "pnpm-lock.yaml"))) packageManager = "pnpm";
    else if (fs.existsSync(path.join(targetRepo, "yarn.lock"))) packageManager = "yarn";
    else if (fs.existsSync(path.join(targetRepo, "bun.lockb")) || fs.existsSync(path.join(targetRepo, "bun.lock"))) packageManager = "bun";
    else packageManager = "npm";
    const runPrefix = packageManager === "npm" ? "npm run" : packageManager;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      if (scripts.test) detectedCmds.test = packageManager === "npm" ? "npm test" : `${packageManager} test`;
      if (scripts.lint) detectedCmds.lint = `${runPrefix} lint`;
      if (scripts.typecheck) detectedCmds.typecheck = `${runPrefix} typecheck`;
      else if (scripts["type-check"]) detectedCmds.typecheck = `${runPrefix} type-check`;
      else if (fs.existsSync(path.join(targetRepo, "tsconfig.json"))) detectedCmds.typecheck = "npx tsc --noEmit";
      if (scripts.build) detectedCmds.build = `${runPrefix} build`;
      if (scripts.dev) detectedCmds.dev = `${runPrefix} dev`;
      else if (scripts.start) detectedCmds.dev = `${runPrefix} start`;

      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const depKeys = Object.keys(allDeps);
      if (depKeys.some((d) => /^(react|next|vue|nuxt|svelte|vite|astro|solid-js|@angular\/core|tailwindcss|electron)$/i.test(d))) {
        appShape = "web";
      } else if (depKeys.some((d) => /^(express|fastify|koa|hono|@nestjs\/core|elysia)$/i.test(d))) {
        appShape = "api";
      } else if (pkg.bin) {
        appShape = "cli";
      } else {
        appShape = "lib";
      }
    } catch {
      appShape = "lib";
    }
  } else if (fs.existsSync(path.join(targetRepo, "pyproject.toml")) || fs.existsSync(path.join(targetRepo, "requirements.txt"))) {
    packageManager = fs.existsSync(path.join(targetRepo, "uv.lock")) ? "uv" : fs.existsSync(path.join(targetRepo, "poetry.lock")) ? "poetry" : "pip";
    detectedCmds.test = packageManager === "uv" ? "uv run pytest" : "pytest";
    appShape = "lib";
  } else if (fs.existsSync(path.join(targetRepo, "Cargo.toml"))) {
    packageManager = "cargo";
    detectedCmds.test = "cargo test";
    detectedCmds.build = "cargo build";
    detectedCmds.lint = "cargo clippy";
    appShape = "cli";
  } else if (fs.existsSync(path.join(targetRepo, "go.mod"))) {
    packageManager = "go";
    detectedCmds.test = "go test ./...";
    detectedCmds.build = "go build ./...";
    appShape = "api";
  } else {
    try {
      const entries = fs.readdirSync(targetRepo).filter((n) => n !== ".git");
      appShape = entries.length === 0 ? "empty" : "unknown";
    } catch {
      appShape = "empty";
    }
  }

  let hasDenyCommands = false;
  let configuredTrust = null;
  const projectConfig = readProjectConfig(path.join(targetRepo, ".agents", "zee.project.json"));
  if (projectConfig.ok) {
    const pcfg = projectConfig.value;
    hasDenyCommands = Array.isArray(pcfg.denyCommands) && pcfg.denyCommands.length > 0;
    if (typeof pcfg.trustLevel === "string") {
      const rawTrust = pcfg.trustLevel.trim().toUpperCase();
      if (rawTrust === "T1" || rawTrust === "T2" || rawTrust === "T3") {
        configuredTrust = rawTrust;
      }
    }
  }

  const hasVerify = Boolean(verifyCtlPath || verifySkillPath);
  const hasTest = Boolean(detectedCmds.test);
  const hasStaticCheck = Boolean(detectedCmds.lint || detectedCmds.typecheck);
  const verifyFeaturesMap = fs.existsSync(path.join(targetRepo, ".agents", "verify-features", "README.md"))
    ? path.join(targetRepo, ".agents", "verify-features", "README.md")
    : verifySkillPath && fs.existsSync(path.join(path.dirname(verifySkillPath), "features", "README.md"))
      ? path.join(path.dirname(verifySkillPath), "features", "README.md")
      : null;

  let verifiability = "minimal";
  let recommendedTrust = "T1";
  if (hasVerify && hasTest && hasStaticCheck && hasDenyCommands) {
    verifiability = "ready";
    recommendedTrust = "T3";
  } else if (hasVerify && hasTest && (hasStaticCheck || hasDenyCommands)) {
    verifiability = "ready";
    recommendedTrust = "T2";
  } else if (hasVerify || hasTest) {
    verifiability = "partial";
    recommendedTrust = "T1";
  }

  const trustRank = { T1: 1, T2: 2, T3: 3 };
  const targetTrust = configuredTrust || "T1";
  const trustGateGaps = [];
  if (trustRank[targetTrust] >= 2) {
    if (!hasVerify) trustGateGaps.push("缺少 .agents/verify-ctl.mjs 或 verify-* 技能");
    if (!hasTest) trustGateGaps.push("缺少可运行的测试命令 (detectedCmds.test)");
    if (!hasStaticCheck && !hasDenyCommands) trustGateGaps.push("缺少 lint/typecheck 静态检查或 .agents/zee.project.json denyCommands");
  }
  if (trustRank[targetTrust] >= 3) {
    if (!hasStaticCheck) trustGateGaps.push("T3 必须具备 lint 或 typecheck 静态检查");
    if (!hasDenyCommands) trustGateGaps.push("T3 必须在 .agents/zee.project.json 中配置非空 denyCommands");
  }
  const effectiveTrust = trustRank[targetTrust] <= trustRank[recommendedTrust] ? targetTrust : recommendedTrust;

  return {
    isGitRepo,
    hasHeadCommit,
    dirtyFilesCount,
    packageManager,
    appShape,
    detectedCmds,
    verifyCtlPath,
    verifyFeaturesMap,
    verifiability,
    configuredTrust,
    recommendedTrust,
    effectiveTrust,
    trustGateGaps,
    formalChecks: detectFormalChecks(targetRepo, isGitRepo && hasHeadCommit),
  };
}

// 形式化校验技能识别契约（与 skills/zee-prove/SKILL.md A3 第 7 条一致）：SKILL.md 含 `Sync commit ... \`<sha>\`` 与 Coverage record 段。
const FORMAL_SKILL_DIRS = [".agents/skills", ".pi/skills", ".claude/skills", ".cursor/skills", ".codex/skills", "skills"];
const FORMAL_SYNC_RE = /sync commit[^`\r\n]{0,40}`([0-9a-f]{7,40})`/i;

function detectFormalChecks(targetRepo, canDiff) {
  const checks = [];
  const seen = new Set();
  for (const rel of FORMAL_SKILL_DIRS) {
    const root = path.join(targetRepo, rel);
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const skillPath = path.join(root, ent.name, "SKILL.md");
      let text = "";
      try { text = fs.readFileSync(skillPath, "utf8"); } catch { continue; }
      const syncMatch = text.match(FORMAL_SYNC_RE);
      const coverageStart = text.search(/^#{2,3}\s+coverage record/im);
      if (!syncMatch && coverageStart < 0) continue;
      const realKey = path.resolve(skillPath).toLowerCase();
      if (seen.has(realKey)) continue;
      seen.add(realKey);
      const nameMatch = text.match(/^name:\s*(.+)$/m);
      let coverageText = "";
      if (coverageStart >= 0) {
        const rest = text.slice(coverageStart);
        const firstLineEnd = rest.indexOf("\n");
        const body = firstLineEnd >= 0 ? rest.slice(firstLineEnd + 1) : "";
        const nextHeading = body.search(/^#{1,2}\s/m);
        coverageText = nextHeading >= 0 ? rest.slice(0, firstLineEnd + 1 + nextHeading) : rest;
      }
      const coveredFiles = [];
      for (const m of coverageText.matchAll(/`([^`\r\n]+)`/g)) {
        const candidate = m[1].trim().replace(/:\d+(?:-\d+)?$/, "");
        if (!/[\\/.]/.test(candidate) || /\s/.test(candidate) || path.isAbsolute(candidate)) continue;
        const abs = path.resolve(targetRepo, candidate);
        const relToRepo = path.relative(targetRepo, abs);
        if (relToRepo.startsWith("..") || !fs.existsSync(abs)) continue;
        const normalized = relToRepo.split(path.sep).join("/");
        if (!coveredFiles.includes(normalized)) coveredFiles.push(normalized);
      }
      const syncCommit = syncMatch ? syncMatch[1] : null;
      // 技能目录内的驱动脚本在“先提交再记 sync commit”约定下必然晚于 sync commit 入库，不参与过期判定，否则新建即告警
      const skillDirRel = path.relative(targetRepo, path.dirname(skillPath)).split(path.sep).join("/");
      const diffFiles = coveredFiles.filter((f) => !(f === skillDirRel || f.startsWith(`${skillDirRel}/`)));
      let status = syncCommit ? "unknown" : "no-sync-commit";
      let changedFiles = [];
      if (syncCommit && canDiff) {
        try {
          execFileSync("git", ["-C", targetRepo, "rev-parse", "--verify", "--quiet", `${syncCommit}^{commit}`], { stdio: ["ignore", "pipe", "pipe"] });
          if (coveredFiles.length === 0) {
            status = "no-coverage";
          } else if (diffFiles.length === 0) {
            status = "in-sync";
          } else {
            const out = execFileSync("git", ["-C", targetRepo, "diff", "--name-only", syncCommit, "--", ...diffFiles], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
            changedFiles = out ? out.split(/\r?\n/) : [];
            status = changedFiles.length > 0 ? "stale" : "in-sync";
          }
        } catch {
          status = "unknown-commit";
        }
      }
      checks.push({
        name: nameMatch ? nameMatch[1].trim() : ent.name,
        skillPath,
        syncCommit,
        coveredFiles,
        status,
        changedFiles,
      });
    }
  }
  return checks;
}

// 按 pattern 聚合 gardening-queue：resolved 清零 openCount；severity 一旦出现 P1 就保持 P1。读取失败视为空队列。
function readFindingGroups(repoRoot) {
  let text;
  try {
    text = fs.readFileSync(path.join(repoRoot, ".agents", "gardening-queue.jsonl"), "utf8");
  } catch {
    return [];
  }
  const groups = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item?.pattern) continue;
    if (!groups.has(item.pattern)) {
      groups.set(item.pattern, { pattern: item.pattern, openCount: 0, lastSummary: "", severity: "P2" });
    }
    const g = groups.get(item.pattern);
    if (item.type === "resolved") {
      g.openCount = 0;
    } else {
      g.openCount += 1;
      g.lastSummary = item.summary || "";
      if (item.severity === "P1") g.severity = "P1";
    }
  }
  return [...groups.values()];
}

function collectSystemicFindingsForRepo(repoRoot, maxCount = 5) {
  try {
    return readFindingGroups(repoRoot)
      .filter((g) => g.openCount >= 3)
      .map((g) => ({ ...g, systemic: true }))
      .sort((a, b) => b.openCount - a.openCount || a.pattern.localeCompare(b.pattern))
      .slice(0, maxCount);
  } catch {
    return [];
  }
}

function cmdDoctor(args) {
  const { flags, positional } = parseCommandFlags("doctor", args);
  if (flags.help) { usage(); return; }
  const activeHarness = normalizeHarnessName(flags.harness || detectActiveHarness());
  const runtimeProvider = detectRuntimeProvider();
  const configPath = resolveZeeConfigPath(flags.config);
  const rawRepo = typeof flags.repo === "string" && flags.repo.trim() ? flags.repo.trim() : positional[0];
  const targetRepo = rawRepo ? path.resolve(rawRepo) : null;
  const wantHud = Boolean(flags.hud);
  const maxWidth = Math.max(36, Number(flags["max-width"]) || 88);

  const errors = [];
  const warnings = [];
  let cfg = null;
  let configuredHarnesses = [];
  let activeHarnessConfigured = false;

  const loadedConfig = readZeeConfig(configPath);
  if (!loadedConfig.ok && loadedConfig.code === "CONFIG_NOT_FOUND") {
    warnings.push(`未配置 ${configPath}（零配置单兵开箱可用；多模型异构请按需运行 /zee-setup 为 ${activeHarness} 配置 3 槽位）`);
  } else if (!loadedConfig.ok) {
    errors.push(`配置文件解析失败: ${loadedConfig.error}`);
  } else {
    try {
      cfg = loadedConfig.value;
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
        errors.push("配置文件字段类型错误: 顶层配置必须为 JSON 对象");
      } else {
        const hasHarnessesField = cfg.harnesses !== undefined;
        const hasSlotsField = cfg.slots !== undefined;
        const hasRolesField = cfg.roles !== undefined;
        const harnessesValid = !hasHarnessesField || (Boolean(cfg.harnesses) && typeof cfg.harnesses === "object" && !Array.isArray(cfg.harnesses));
        const slotsValid = !hasSlotsField || (Boolean(cfg.slots) && typeof cfg.slots === "object" && !Array.isArray(cfg.slots));
        const rolesValid = !hasRolesField || (Boolean(cfg.roles) && typeof cfg.roles === "object" && !Array.isArray(cfg.roles));
        if (!harnessesValid) errors.push("配置文件字段类型错误: harnesses 必须为 JSON 对象");
        if (!slotsValid) errors.push("配置文件字段类型错误: slots 必须为 JSON 对象");
        if (!rolesValid) errors.push("配置文件字段类型错误: roles 必须为 JSON 对象");

        configuredHarnesses = harnessesValid && slotsValid ? listConfiguredHarnesses(cfg) : [];
        const activeKeys = new Set(getHarnessKeys(activeHarness));
        const hasHarnessesSlots = Boolean(
          harnessesValid &&
            cfg.harnesses &&
            Object.values(cfg.harnesses).some((h) => h && typeof h === "object" && !Array.isArray(h) && h.slots && typeof h.slots === "object" && !Array.isArray(h.slots)),
        );
        if (harnessesValid && cfg.harnesses) {
          for (const [hKey, hCfg] of Object.entries(cfg.harnesses)) {
            if (!hCfg || typeof hCfg !== "object" || Array.isArray(hCfg)) {
              errors.push(`配置文件字段类型错误: harnesses.${hKey} 必须为 JSON 对象`);
              continue;
            }
            if (hCfg.slots !== undefined && (!hCfg.slots || typeof hCfg.slots !== "object" || Array.isArray(hCfg.slots))) {
              errors.push(`配置文件字段类型错误: harnesses.${hKey}.slots 必须为 JSON 对象`);
              continue;
            }
            if (!hCfg.slots) continue;
            const allowSingle = Boolean(hCfg.singleFamily) || hKey === "agy" || hKey === "antigravity";
            const isActiveTarget = activeKeys.has(hKey) || activeHarness === "local";
            validateSlotTable(hCfg.slots, `harnesses.${hKey}.slots`, allowSingle, errors, warnings, isActiveTarget);
          }
        }
        if (slotsValid && cfg.slots) {
          validateSlotTable(cfg.slots, "slots", Boolean(cfg.singleFamily), errors, warnings, !hasHarnessesSlots || activeHarness === "local");
        }
        if (harnessesValid && slotsValid && rolesValid && !hasHarnessesSlots && !cfg.slots) {
          if (cfg.roles) {
            warnings.push("当前为 legacy v2 roles 配置，建议升级为按宿主隔离的 3 槽位 schema v3 (harnesses.<h>.slots)");
          } else {
            errors.push("zee-config.json 缺少 harnesses / slots (v3) 或 roles (v2)");
          }
        }

        const hs = harnessesValid ? getHarnessSection(cfg, activeHarness) : null;
        activeHarnessConfigured = Boolean(hs?.section?.slots && typeof hs.section.slots === "object" && !Array.isArray(hs.section.slots) && Object.keys(hs.section.slots).length > 0);
        if (!activeHarnessConfigured && slotsValid && cfg.slots) {
          const hKeys = getHarnessKeys(activeHarness);
          const slotEntries = ["fast", "workhorse", "adversary"].map((k) => cfg.slots[k]).filter(Boolean);
          if (slotEntries.length > 0) {
            activeHarnessConfigured = slotEntries.every((s) => {
              const pref = s?.prefer || s;
              if (specHasExplicitBindings(pref)) return hKeys.some((k) => Boolean(pref.bindings[k]));
              return Boolean(pref?.modelHint || pref?.model || pref?.providerInstanceId);
            });
          }
        }
        if (!activeHarnessConfigured && rolesValid && cfg.roles) {
          activeHarnessConfigured = true;
        }
        if (!activeHarnessConfigured) {
          warnings.push(
            `当前宿主 (${activeHarness}) 尚未配置专属模型槽位（已有宿主：${configuredHarnesses.join(", ") || "无"}），可直接单兵开箱运行或按需跑 /zee-setup。`,
          );
        }
      }
    } catch (e) {
      errors.push(`配置文件字段类型错误: ${e.message}`);
    }
  }

  const runsRoot = getRunsRoot();
  let busWritable = false;
  try {
    fs.mkdirSync(runsRoot, { recursive: true });
    const p = path.join(runsRoot, `.probe-${process.pid}`);
    fs.writeFileSync(p, "ok\n", "utf8");
    fs.unlinkSync(p);
    busWritable = true;
  } catch { busWritable = false; }

  let repoStatus = null;
  let projectProfile = null;
  let topActiveRuns = [];
  let topSystemicFindings = [];
  let topHudLines = null;
  if (targetRepo) {
    if (!fs.existsSync(targetRepo)) {
      errors.push(`目标仓库路径不存在：${targetRepo}`);
    } else {
      let verifySkill = null;
      let verifyCtlPath = fs.existsSync(path.join(targetRepo, ".agents", "verify-ctl.mjs"))
        ? path.join(targetRepo, ".agents", "verify-ctl.mjs")
        : null;
      for (const sub of PROJECT_SKILLS_SUBDIRS) {
        const dir = path.join(targetRepo, sub);
        if (!fs.existsSync(dir)) continue;
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.isDirectory() && /^verify-/i.test(ent.name)) {
            const skillDir = path.join(dir, ent.name);
            if (!verifySkill && fs.existsSync(path.join(skillDir, "SKILL.md"))) {
              verifySkill = path.join(skillDir, "SKILL.md");
            }
            if (!verifyCtlPath) {
              const scriptsDir = path.join(skillDir, "scripts");
              if (fs.existsSync(scriptsDir)) {
                const ctl = fs.readdirSync(scriptsDir).find((f) => /^verify-ctl\.(?:mjs|js|py|sh)$/i.test(f));
                if (ctl) verifyCtlPath = path.join(scriptsDir, ctl);
              }
            }
          }
        }
      }
      const projectJson = fs.existsSync(path.join(targetRepo, ".agents", "zee.project.json"));
      const projectConfigWarn = getInvalidProjectConfigWarning(targetRepo);
      if (projectConfigWarn) warnings.push(projectConfigWarn);
      projectProfile = detectProjectProfile(targetRepo, verifyCtlPath, verifySkill);
      if (!projectProfile.isGitRepo) {
        warnings.push("目标目录尚非 Git 仓库，0→1 自动驾驶请使用 init-run --ensure-git 自动初始化基线。");
      } else if (!projectProfile.hasHeadCommit) {
        warnings.push("目标仓库尚无基线 commit（HEAD 不存在），启用 worktree 或 /zee-night 前请用 init-run --ensure-git 建基线提交。");
      } else if (projectProfile.dirtyFilesCount > 0) {
        warnings.push(`目标仓库存在 ${projectProfile.dirtyFilesCount} 项未提交改动，新建 worktree 仅基于 HEAD，未提交改动不会同步到子代理工作树。`);
      }
      for (const fc of projectProfile.formalChecks) {
        if (fc.status === "stale") {
          warnings.push(`形式化校验 ${fc.name} 已过期：覆盖文件自 sync commit ${fc.syncCommit} 后有改动（${fc.changedFiles.join(", ")}），收口前按 /zee-prove maintain 复核。`);
        } else if (fc.status === "unknown-commit" || fc.status === "no-sync-commit") {
          warnings.push(`形式化校验 ${fc.name} 的 sync commit 无法核对（${fc.status}），收口前按 /zee-prove maintain 复核。`);
        }
      }
      if (projectProfile.configuredTrust && projectProfile.effectiveTrust !== projectProfile.configuredTrust) {
        warnings.push(
          `项目请求 trustLevel=${projectProfile.configuredTrust}，但可验证性护栏未齐，已强制降级为 effectiveTrust=${projectProfile.effectiveTrust}（缺口：${projectProfile.trustGateGaps.join("；")}）。`,
        );
      }
      const rawActiveRuns = findActiveRunsForRepo(targetRepo, 24 * 60 * 60 * 1000);
      topActiveRuns = rawActiveRuns.slice(0, 3).map(({ state: st, busDir }) => ({
        slug: st.slug || path.basename(busDir),
        status: st.status || "unknown",
        mode: st.mode || "standard",
        busDir,
        updatedAt: st.updatedAt || st.createdAt || null,
        resumeNext: st.resumeNext ?? null,
        readyParallelBatch: Array.isArray(st.readyParallelBatch) ? st.readyParallelBatch : [],
        allRemainingBlocked: Boolean(st.allRemainingBlocked),
        unitsCount: Array.isArray(st.units) ? st.units.length : 0,
      }));
      topSystemicFindings = collectSystemicFindingsForRepo(targetRepo, 5);
      const hudSourceRun = rawActiveRuns[0] || null;
      topHudLines = wantHud
        ? renderCliHudSnapshot({
            state: hudSourceRun ? hudSourceRun.state : null,
            decisions: hudSourceRun ? readDecisionsFromRun(hudSourceRun.busDir, hudSourceRun.state?.slug || "run") : [],
            events: hudSourceRun ? readEventsFromRun(hudSourceRun.busDir, 10) : [],
            maxWidth,
          })
        : null;

      repoStatus = {
        repoRoot: targetRepo,
        projectJson,
        verifyCtl: Boolean(verifyCtlPath),
        verifySkill,
        hasHeadCommit: projectProfile.hasHeadCommit,
      };
    }
  }

  const cooldowns = listActiveCooldowns();
  const ok = errors.length === 0 && busWritable;
  if (wantHud && !topHudLines) {
    topHudLines = renderCliHudSnapshot({ state: null, maxWidth });
  }
  printOut(JSON.stringify({
    ok,
    zeeVersion: ZEE_VERSION,
    activeHarness,
    runtimeProvider,
    configPath,
    configExists: Boolean(cfg),
    configuredHarnesses,
    activeHarnessConfigured,
    busWritable,
    runsRoot,
    errors,
    warnings,
    repoStatus,
    projectProfile,
    ...(targetRepo ? { activeRuns: topActiveRuns, systemicFindings: topSystemicFindings } : {}),
    ...(topHudLines ? { hudLines: topHudLines, hud: topHudLines.join("\n") } : {}),
    providerHealth: { activeCount: cooldowns.length, cooldowns },
  }, null, 2));
  exitCli(ok ? 0 : 1);
}

const isMainCliEntry = (() => {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(process.argv[1]));
    return selfPath === argPath;
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

async function dispatchCommand(argv) {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case "init-run": cmdInitRun(rest); break;
      case "update-state": await cmdUpdateState(rest); break;
      case "log-decision": cmdLogDecision(rest); break;
      case "list-runs": cmdListRuns(rest); break;
      case "recall": cmdRecall(rest); break;
      case "finding": cmdFinding(rest); break;
      case "worktree-create": cmdWorktreeCreate(rest); break;
      case "cleanup-worktrees": await cmdCleanupWorktrees(rest); break;
      case "sandbox-export": cmdSandboxExport(rest); break;
      case "sandbox-clean": cmdSandboxClean(rest); break;
      case "gate-tamper-diff": await cmdGateTamperDiff(rest); break;
      case "recommend-models": await cmdRecommendModels(rest); break;
      case "resolve-model": cmdResolveModel(rest); break;
      case "provider-health": cmdProviderHealth(rest); break;
      case "doctor": cmdDoctor(rest); break;
      case "--help":
      case "-h":
      case "help":
      case undefined:
        usage();
        break;
      default:
        failInvalidArgs(
          `未知子命令 "${cmd}"`,
          `支持的 15 个子命令：${Object.keys(SUBCOMMAND_SCHEMAS).join(", ")}`,
        );
    }
    return 0;
  } catch (err) {
    if (err instanceof CliExit) return err.exitCode;
    printErr(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    return 1;
  }
}

function replaceProcessEnv(next) {
  const snapshot = { ...process.env };
  const assign = (src) => {
    for (const key of Object.keys(process.env)) delete process.env[key];
    for (const [key, value] of Object.entries(src)) {
      if (value !== undefined && value !== null) process.env[key] = String(value);
    }
  };
  assign(next);
  return () => assign(snapshot);
}

async function runInProcess(args, io) {
  const stdout = [];
  const stderr = [];
  const stdinText = io.stdin == null ? null : Buffer.isBuffer(io.stdin) ? io.stdin.toString("utf8") : String(io.stdin);
  const prevIo = activeIo;
  const prevCwd = process.cwd();
  const restoreEnv = io.env ? replaceProcessEnv(io.env) : null;
  activeIo = {
    writeOut: (text) => { stdout.push(text); io.stdout?.(text); },
    writeErr: (text) => { stderr.push(text); io.stderr?.(text); },
    readStdin: async () => stdinText ?? "",
    stdinIsTTY: () => stdinText === null,
  };
  // 每次调用都等价于新进程：清空 git 根目录与项目配置缓存
  clearRepoCaches();
  clearProjectConfigCache();
  try {
    if (io.cwd) process.chdir(io.cwd);
    const code = await dispatchCommand(args.map(String));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  } finally {
    activeIo = prevIo;
    try { process.chdir(prevCwd); } catch {}
    restoreEnv?.();
  }
}

/**
 * 进程内执行一个子命令，结果与起进程调用 CLI 一致（git 子进程自身的 stderr 除外，它直接写到宿主 stderr）。
 * io.env 整体替换 process.env，io.cwd 临时切换工作目录，调用结束后都会恢复；io.stdin 省略时视为终端输入。
 * 多次调用按顺序排队执行，不会并发改动 process.env 与工作目录。
 * @param {string[]} args 子命令及其参数，例如 ["doctor", "--repo", "."]
 * @param {{ env?: Record<string, string>, cwd?: string, stdin?: string | Buffer, stdout?: (text: string) => void, stderr?: (text: string) => void }} [io]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function run(args, io = {}) {
  const task = runQueue.then(() => runInProcess(args, io));
  runQueue = task.then(() => {}, () => {});
  return task;
}

if (isMainCliEntry) {
  process.exitCode = await dispatchCommand(process.argv.slice(2));
}
