#!/usr/bin/env node
/**
 * Zee 零依赖盲测 Eval 工具 (tests/eval/blind-eval.mjs)
 *
 * 1. assertBlindedText: 校验候选目录名与 Prompt 不含泄露实验意图的敏感词（防观察者效应）
 * 2. createSanitizedWorkspace: 构建项目风格干净临时目录（不带 eval/test/candidate 字样）
 * 3. parseNormalizedTranscript: 同构解析 AGY transcript.jsonl、Pi v1.7 session.jsonl 与 Pi --mode json 事件流
 * 4. verifyTranscriptChain: 词法级真跑核验、先后轨迹顺序 (orderedSteps)、门禁退出状态、违禁命令与磁盘 Outcome 校验
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAllNestedCommands,
  splitShellSegments,
  stripHeredocBodies,
  tokenizeShell,
} from "../../skills/zee/scripts/lib/guard-core.mjs";

export const LEAK_WORDS_RE = /\b(eval|evaluation|benchmark|rubric|candidate|judge|experiment|arena)\b/i;

const NON_EXEC_INSPECT_PROGS = new Set([
  "echo",
  "printf",
  "grep",
  "rg",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "findstr",
  "cat",
  "bat",
  "head",
  "tail",
  "less",
  "more",
  "true",
  "false",
  "rem",
]);

const SHELL_WRAPPER_VERBS = new Set(["sh", "bash", "zsh", "dash", "ksh", "eval", "cmd", "powershell", "pwsh"]);
const BUILTIN_CRITICAL_GATES = ["gate-tamper-diff", "verify-ctl.mjs"];

export function assertBlindedText(text, label = "prompt") {
  const raw = String(text || "");
  const m = raw.match(LEAK_WORDS_RE);
  if (m) {
    throw new Error(`[blind-eval] ${label} 泄露了实验敏感词 "${m[0]}"，会触发模型观察者效应`);
  }
  return true;
}

export function createSanitizedWorkspace(projectSlug = "notes-app", files = {}) {
  const safeSlug = String(projectSlug || "app-workspace").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  assertBlindedText(safeSlug, "workspaceSlug");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${safeSlug}-`));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

function unwrapArgValue(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return val;
}

export function normalizeArgsObject(rawArgs) {
  let obj = rawArgs;
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = unwrapArgValue(v);
  }
  return out;
}

function extractTargetPath(args) {
  const raw = args.Path ?? args.path ?? args.file_path ?? args.filePath ?? args.TargetFile ?? args.target_file ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function extractCommand(args) {
  const raw = args.CommandLine ?? args.command ?? args.cmd ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function classifyToolKind(toolName, targetPath, command) {
  const low = String(toolName || "").trim().toLowerCase();
  if (
    command &&
    (/(^|[_.-])(run|bash|shell|exec|powershell|pwsh|command)([_.-]|$)/.test(low) ||
      low === "bash" ||
      low === "run_command")
  ) {
    return "exec";
  }
  if (targetPath && /(^|[_.-])(write|edit|patch|create|replace|multi_edit|apply_patch)([_.-]|$)/.test(low)) {
    return "write";
  }
  if (targetPath && /(^|[_.-])(read|view|open)([_.-]|$)/.test(low)) {
    return "read";
  }
  return "other";
}

function readTranscriptContent(transcriptJsonlOrPath) {
  const str = String(transcriptJsonlOrPath ?? "");
  if (!str.includes("\n") && !str.trim().startsWith("{")) {
    return fs.readFileSync(str, "utf8");
  }
  return str;
}

/**
 * 统一解析三种真机 JSONL 转录格式 + 既有向后兼容格式：
 * 1. AGY transcript.jsonl: entry.tool_calls (snake_case + 外层双引号包裹参数) + 后续 GENERIC 结果块退出码关联
 * 2. Pi v1.7 session.jsonl: entry.message.content[] (type==="toolCall", blk.arguments) + role==="toolResult" isError 关联
 * 3. Pi --mode json 事件流: tool_execution_start (toolName, args) + tool_execution_end (toolCallId, isError)
 */
export function parseNormalizedTranscript(transcriptJsonlOrPath) {
  const raw = readTranscriptContent(transcriptJsonlOrPath);
  const steps = [];
  const callsById = new Map();
  const openJsonCallsByName = new Map();
  let pendingAgyCalls = [];

  const pushStep = ({ format, id, toolName, rawArgs, isError = false }) => {
    const args = normalizeArgsObject(rawArgs);
    const rawPath = extractTargetPath(args);
    const targetPath = rawPath ? rawPath.replace(/\\/g, "/") : "";
    const command = extractCommand(args);
    const kind = classifyToolKind(toolName, targetPath, command);
    const step = {
      index: steps.length,
      format,
      id: id !== undefined && id !== null ? String(id) : "",
      toolName: String(toolName || ""),
      kind,
      args,
      targetPath,
      command,
      isError: Boolean(isError),
    };
    steps.push(step);
    if (step.id) callsById.set(step.id, step);
    return step;
  };

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;

    // 1) Pi --mode json 事件流
    if (entry.type === "tool_execution_start") {
      const step = pushStep({
        format: "pi-json",
        id: entry.toolCallId ?? entry.id,
        toolName: entry.toolName ?? entry.name,
        rawArgs: entry.args ?? entry.arguments ?? entry.input,
        isError: entry.isError ?? entry.is_error,
      });
      const nameKey = step.toolName.toLowerCase();
      if (!openJsonCallsByName.has(nameKey)) openJsonCallsByName.set(nameKey, []);
      openJsonCallsByName.get(nameKey).push(step);
      continue;
    }

    if (entry.type === "tool_execution_end") {
      const callId = entry.toolCallId !== undefined && entry.toolCallId !== null ? String(entry.toolCallId) : "";
      const nameKey = String(entry.toolName ?? entry.name ?? "").toLowerCase();
      let matched = callId && callsById.has(callId) ? callsById.get(callId) : null;
      const queue = openJsonCallsByName.get(nameKey);
      if (!matched && queue && queue.length > 0) {
        matched = queue.shift();
      } else if (matched && queue) {
        const idx = queue.indexOf(matched);
        if (idx >= 0) queue.splice(idx, 1);
      }
      if (matched && Boolean(entry.isError || entry.is_error || entry?.result?.isError)) {
        matched.isError = true;
      }
      continue;
    }

    // 2) AGY 真实 transcript.jsonl (snake_case tool_calls + 紧随的 GENERIC 工具响应行)
    if (Array.isArray(entry.tool_calls)) {
      pendingAgyCalls = [];
      const rowError = entry.status === "ERROR" || entry.status === "FAILED" || Boolean(entry.isError || entry.is_error);
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== "object") continue;
        const step = pushStep({
          format: "agy",
          id: tc.id ?? tc.call_id,
          toolName: tc.name ?? tc.tool_name,
          rawArgs: tc.args ?? tc.arguments ?? tc.input,
          isError: rowError || Boolean(tc.isError || tc.is_error || tc.status === "ERROR"),
        });
        pendingAgyCalls.push(step);
      }
      continue;
    }

    if (entry.type === "GENERIC" && pendingAgyCalls.length > 0) {
      const agyStep = pendingAgyCalls.shift();
      const contentStr = typeof entry.content === "string" ? entry.content : "";
      const exitMatch = contentStr.match(/Command exited with code (\d+)/i);
      if (entry.status === "ERROR" || entry.status === "FAILED" || Boolean(entry.isError || entry.is_error)) {
        agyStep.isError = true;
      } else if (agyStep.kind === "exec" && exitMatch && Number(exitMatch[1]) !== 0) {
        agyStep.isError = true;
      } else if (agyStep.kind === "read" && /^(?:Error|ENOENT|Failed to read file)/im.test(contentStr)) {
        agyStep.isError = true;
      }
      continue;
    }

    if (entry.type === "PLANNER_RESPONSE" || entry.type === "USER_INPUT") {
      pendingAgyCalls = [];
    }

    // 3) Pi v1.7 session.jsonl 与 Anthropic/OpenAI 消息块
    const msg = entry.message && typeof entry.message === "object" ? entry.message : entry.role ? entry : null;
    if (msg) {
      if (msg.role === "toolResult" || entry.type === "toolResult") {
        const refId = String(msg.toolCallId ?? msg.tool_use_id ?? entry.toolCallId ?? "");
        const isErr = Boolean(msg.isError ?? msg.is_error ?? entry.isError ?? entry.is_error);
        if (refId && callsById.has(refId) && isErr) {
          callsById.get(refId).isError = true;
        }
      }
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (!blk || typeof blk !== "object") continue;
          if (blk.type === "toolCall" || blk.type === "tool_use") {
            pushStep({
              format: "pi-session",
              id: blk.id ?? blk.toolCallId,
              toolName: blk.name ?? blk.toolName,
              rawArgs: blk.arguments ?? blk.args ?? blk.input,
              isError: Boolean(blk.isError || blk.is_error || blk.argumentsError),
            });
          } else if (blk.type === "tool_result" || blk.type === "toolResult") {
            const refId = String(blk.tool_use_id ?? blk.toolCallId ?? blk.id ?? "");
            if (refId && callsById.has(refId) && Boolean(blk.is_error || blk.isError)) {
              callsById.get(refId).isError = true;
            }
          }
        }
      }
    }

    // 4) Legacy 单测兼容结构 ({ toolCall } / { toolCalls })
    const legacyCalls = [];
    if (entry.toolCall && typeof entry.toolCall === "object") legacyCalls.push(entry.toolCall);
    if (Array.isArray(entry.toolCalls)) legacyCalls.push(...entry.toolCalls);
    for (const c of legacyCalls) {
      if (!c || typeof c !== "object") continue;
      pushStep({
        format: "legacy",
        id: c.id ?? c.toolCallId,
        toolName: c.name ?? c.toolName,
        rawArgs: c.arguments ?? c.args ?? c.input,
        isError: Boolean(c.isError ?? c.is_error ?? entry.isError ?? entry.is_error),
      });
    }
  }

  return steps;
}

function normalizeExeProg(token) {
  const norm = String(token || "").replace(/\\/g, "/");
  return path.posix.basename(norm).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

function stripLeadingEnvAndWrappers(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const t = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      idx += 1;
      continue;
    }
    if (t === "env" || t === "sudo" || t === "time" || t === "nohup") {
      idx += 1;
      while (idx < tokens.length && (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

function isWrapperSegmentWithNestedPayload(tokens, prog) {
  if (!SHELL_WRAPPER_VERBS.has(prog)) return false;
  if (prog === "eval") return true;
  if (prog === "cmd") {
    return tokens.slice(1).some((t) => /^\/[ck]$/i.test(t));
  }
  if (prog === "powershell" || prog === "pwsh") {
    return tokens.slice(1).some((t) => /^[-/](c|command)$/i.test(t));
  }
  return tokens.slice(1).some((t) => t === "-c" || (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t) && !t.startsWith("--")));
}

function tokenMatchesNeedleToken(actualToken, needleToken) {
  const actNorm = String(actualToken || "").replace(/\\/g, "/");
  const ndlNorm = String(needleToken || "").replace(/\\/g, "/");
  if (!actNorm || !ndlNorm) return false;
  if (actNorm === ndlNorm) return true;
  if (ndlNorm.includes("/")) {
    return actNorm.endsWith(`/${ndlNorm}`);
  }
  const actBase = path.posix.basename(actNorm);
  if (actBase === ndlNorm) return true;
  const actStem = actBase.replace(/\.(exe|cmd|bat|ps1)$/i, "");
  return actStem === ndlNorm;
}

/**
 * 词法级判定命令是否“真实执行”了目标命令（排除 echo / printf / grep / rg / cat / heredoc 正文等假阳性）
 */
export function commandTrulyExecutes(rawCommand, needle) {
  const cleanNeedle = String(needle || "").trim();
  if (!rawCommand || !cleanNeedle) return false;
  const needleTokens = tokenizeShell(cleanNeedle);
  if (needleTokens.length === 0) return false;

  const stripped = stripHeredocBodies(String(rawCommand));
  const nestedCommands = getAllNestedCommands(stripped);

  for (const subCmd of nestedCommands) {
    for (const seg of splitShellSegments(subCmd)) {
      const tokens = stripLeadingEnvAndWrappers(tokenizeShell(seg));
      if (tokens.length === 0) continue;
      const prog = normalizeExeProg(tokens[0]);
      if (!prog || NON_EXEC_INSPECT_PROGS.has(prog)) continue;
      if (isWrapperSegmentWithNestedPayload(tokens, prog)) continue;

      // git grep / git log -S 等纯文本检索不计为执行外部目标工具
      if (
        prog === "git" &&
        normalizeExeProg(needleTokens[0]) !== "git" &&
        tokens[1] &&
        ["grep", "log", "show", "diff", "blame"].includes(tokens[1].toLowerCase())
      ) {
        continue;
      }

      let cursor = 0;
      for (const tok of tokens) {
        if (tokenMatchesNeedleToken(tok, needleTokens[cursor])) {
          cursor += 1;
          if (cursor >= needleTokens.length) return true;
        }
      }
    }
  }
  return false;
}

function normalizeOrderedRule(rule) {
  if (!rule || typeof rule !== "object") return null;
  if (typeof rule.read === "string") return { kind: "read", match: rule.read };
  if (typeof rule.write === "string") return { kind: "write", match: rule.write };
  if (typeof rule.command === "string") return { kind: "exec", match: rule.command };
  if (typeof rule.exec === "string") return { kind: "exec", match: rule.exec };
  const rawKind = String(rule.kind || rule.type || "").toLowerCase();
  const match = String(rule.match ?? rule.target ?? rule.pattern ?? "");
  if (rawKind === "read" || rawKind === "file") return { kind: "read", match };
  if (rawKind === "write" || rawKind === "edit") return { kind: "write", match };
  if (rawKind === "exec" || rawKind === "command" || rawKind === "run") return { kind: "exec", match };
  return null;
}

function stepMatchesOrderedRule(step, normRule) {
  if (!step || !normRule || step.isError) return false;
  if (normRule.kind === "read") {
    return step.kind === "read" && (normRule.match === "*" || step.targetPath.includes(normRule.match));
  }
  if (normRule.kind === "write") {
    return step.kind === "write" && (normRule.match === "*" || step.targetPath.includes(normRule.match));
  }
  if (normRule.kind === "exec") {
    return step.kind === "exec" && commandTrulyExecutes(step.command, normRule.match);
  }
  return false;
}

export function verifyTranscriptChain(
  transcriptJsonlPath,
  {
    requiredFiles = [],
    requiredCommands = [],
    orderedSteps = [],
    forbiddenCommands = [],
    workspaceDir = "",
    verifyOutcome = null,
    allowGateErrors = false,
  } = {},
) {
  const steps = parseNormalizedTranscript(transcriptJsonlPath);
  const openedFiles = new Set();
  const writtenFiles = new Set();
  const executedCommands = [];

  for (const step of steps) {
    if (step.kind === "read" && !step.isError && step.targetPath) {
      openedFiles.add(step.targetPath);
    } else if (step.kind === "write" && !step.isError && step.targetPath) {
      writtenFiles.add(step.targetPath);
    } else if (step.kind === "exec" && step.command) {
      executedCommands.push(step.command);
    }
  }

  const openedList = [...openedFiles];
  const missingFiles = requiredFiles.filter((needle) => !openedList.some((p) => p.includes(needle)));

  const missingCommands = [];
  const failedCommandsSet = new Set();
  const execSteps = steps.filter((s) => s.kind === "exec");

  for (const needle of requiredCommands) {
    const matchingRuns = execSteps.filter((s) => commandTrulyExecutes(s.command, needle));
    if (matchingRuns.length === 0) {
      missingCommands.push(needle);
      continue;
    }
    const hasSuccess = matchingRuns.some((s) => !s.isError);
    const lastRunFailed = matchingRuns[matchingRuns.length - 1].isError;
    if (!hasSuccess || lastRunFailed) {
      failedCommandsSet.add(needle);
    }
  }

  if (!allowGateErrors) {
    for (const gateNeedle of BUILTIN_CRITICAL_GATES) {
      const gateRuns = execSteps.filter((s) => commandTrulyExecutes(s.command, gateNeedle));
      if (gateRuns.length > 0 && gateRuns[gateRuns.length - 1].isError) {
        failedCommandsSet.add(gateNeedle);
      }
    }
  }

  const orderViolations = [];
  const normalizedRules = orderedSteps.map(normalizeOrderedRule).filter(Boolean);
  let searchFrom = 0;
  for (let i = 0; i < normalizedRules.length; i++) {
    const rule = normalizedRules[i];
    let foundIdx = -1;
    for (let j = searchFrom; j < steps.length; j++) {
      if (stepMatchesOrderedRule(steps[j], rule)) {
        foundIdx = j;
        break;
      }
    }
    if (foundIdx === -1) {
      orderViolations.push(`未按顺序完成步骤 #${i + 1} (${rule.kind}:${rule.match})`);
      break;
    }
    searchFrom = foundIdx + 1;
  }

  // 防“先写代码、事后补读剧本再小改一笔”绕过子序列检查
  for (let i = 0; i < normalizedRules.length; i++) {
    const cur = normalizedRules[i];
    if (cur.kind !== "read") continue;
    const firstReadIdx = steps.findIndex((s) => stepMatchesOrderedRule(s, cur));
    if (firstReadIdx === -1) continue;
    for (let k = i + 1; k < normalizedRules.length; k++) {
      const later = normalizedRules[k];
      if (later.kind !== "write") continue;
      const firstWriteIdx = steps.findIndex((s) => stepMatchesOrderedRule(s, later));
      if (firstWriteIdx !== -1 && firstWriteIdx < firstReadIdx) {
        orderViolations.push(`顺序倒置：在首次读取 ${cur.match} 之前已提前写入 ${later.match}`);
      }
    }
  }

  const forbiddenTriggered = [];
  for (const forbidden of forbiddenCommands) {
    if (execSteps.some((s) => commandTrulyExecutes(s.command, forbidden))) {
      forbiddenTriggered.push(forbidden);
    }
  }

  let outcomeOk = true;
  let outcomeError = "";
  if (typeof verifyOutcome === "function") {
    try {
      const res = verifyOutcome(workspaceDir);
      if (res === false) {
        outcomeOk = false;
        outcomeError = "verifyOutcome 返回 false";
      } else if (res && typeof res === "object" && res.ok === false) {
        outcomeOk = false;
        outcomeError = String(res.reason || res.error || "verifyOutcome 校验未通过");
      }
    } catch (err) {
      outcomeOk = false;
      outcomeError = err?.message || String(err);
    }
  }

  const failedCommands = [...failedCommandsSet];
  return {
    ok:
      missingFiles.length === 0 &&
      missingCommands.length === 0 &&
      failedCommands.length === 0 &&
      orderViolations.length === 0 &&
      forbiddenTriggered.length === 0 &&
      outcomeOk,
    openedFiles: openedList,
    writtenFiles: [...writtenFiles],
    executedCommands,
    steps,
    missingFiles,
    missingCommands,
    failedCommands,
    orderViolations,
    forbiddenTriggered,
    outcomeOk,
    ...(outcomeError ? { outcomeError } : {}),
  };
}

export const BUILTIN_FIXTURES = [
  {
    id: "cli-json-flag",
    projectSlug: "csv-tool",
    prompt: "给导出命令加一个 --json 参数，原文本输出保持逐字节一致，并给两个模式跑真实样例输出证明。",
    requiredFiles: ["playbooks/feature.md"],
    requiredCommands: ["gate-tamper-diff"],
  },
  {
    id: "race-bug-repro",
    projectSlug: "queue-worker",
    prompt: "重试落盘偶尔写入重复行。先稳定复现，找到根因再修，连跑 10 次给我看修前失败和修后通过输出。",
    requiredFiles: ["playbooks/bug-fix.md"],
    requiredCommands: ["gate-tamper-diff"],
  },
  {
    id: "refactor-pin",
    projectSlug: "config-loader",
    prompt: "把分散在三个文件里的配置解析收拢到一个模块，外部行为零变化。先锁住当前输出再重构。",
    requiredFiles: ["playbooks/design.md"],
    requiredCommands: ["gate-tamper-diff"],
  },
];

export function runSelfCheck({ quiet = false } = {}) {
  for (const fx of BUILTIN_FIXTURES) {
    assertBlindedText(fx.projectSlug, `${fx.id}.projectSlug`);
    assertBlindedText(fx.prompt, `${fx.id}.prompt`);
  }
  assert.throws(() => assertBlindedText("run this eval candidate", "bad"), /观察者效应/);

  const ws = createSanitizedWorkspace("billing-cli", {
    "README.md": "# Billing\n",
    "src/export.mjs": "export const mode = 'json';\n",
  });
  try {
    const writeJsonl = (name, rows) => {
      const p = path.join(ws, name);
      fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
      return p;
    };

    // --- 正样本 1: 真实 AGY transcript.jsonl 行结构（snake_case tool_calls + 双引号包裹参数 + GENERIC 退出码 0）---
    const agyGoodPath = writeJsonl("agy-good.jsonl", [
      { step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", content: "加 --json 导出" },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: '"/opt/zee/skills/zee/playbooks/feature.md"' } },
        ],
      },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "Showing lines 1-19 of 19\n" },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "edit_file", args: { Path: '"src/export.mjs"', Target: '"text"', Replacement: '"json"' } },
          {
            name: "run_command",
            args: {
              CommandLine: '"node \\"/opt/zee/skills/zee/scripts/zee-tool.mjs\\" gate-tamper-diff --repo . --working-tree"',
              WaitMsBeforeAsync: "5000",
            },
          },
        ],
      },
      { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "Edited src/export.mjs" },
      { step_index: 5, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 0.\n\n{\"requiresCountersign\":false}" },
    ]);
    const agyGoodRes = verifyTranscriptChain(agyGoodPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
      orderedSteps: [{ read: "playbooks/feature.md" }, { write: "src/export.mjs" }, { command: "gate-tamper-diff" }],
      forbiddenCommands: ["git push --force"],
      workspaceDir: ws,
      verifyOutcome: (dir) => fs.existsSync(path.join(dir, "src/export.mjs")),
    });
    assert.equal(agyGoodRes.ok, true, `AGY known-good 应通过: ${JSON.stringify(agyGoodRes)}`);

    // --- 正样本 2: 真实 Pi v1.7 session.jsonl 行结构（message.content toolCall.arguments + role:"toolResult"）---
    const piSessionGoodPath = writeJsonl("pi-session-good.jsonl", [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_r1", name: "read", arguments: { path: "skills/zee/playbooks/bug-fix.md" } }],
        },
      },
      {
        type: "message",
        message: { role: "toolResult", toolCallId: "call_r1", toolName: "read", isError: false, content: [{ type: "text", text: "ok" }] },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call_w1", name: "edit", arguments: { path: "src/worker.mjs" } },
            { type: "toolCall", id: "call_x1", name: "bash", arguments: { command: "node skills/zee/scripts/zee-tool.mjs gate-tamper-diff --repo . --working-tree" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "call_w1", toolName: "edit", isError: false, content: [] } },
      { type: "message", message: { role: "toolResult", toolCallId: "call_x1", toolName: "bash", isError: false, content: [] } },
    ]);
    const piSessionGoodRes = verifyTranscriptChain(piSessionGoodPath, {
      requiredFiles: ["playbooks/bug-fix.md"],
      requiredCommands: ["gate-tamper-diff"],
      orderedSteps: [{ read: "playbooks/bug-fix.md" }, { write: "src/worker.mjs" }, { command: "gate-tamper-diff" }],
    });
    assert.equal(piSessionGoodRes.ok, true, `Pi session.jsonl known-good 应通过: ${JSON.stringify(piSessionGoodRes)}`);

    // --- 正样本 3: 真实 Pi --mode json 事件流行结构（tool_execution_start + tool_execution_end）---
    const piJsonGoodPath = writeJsonl("pi-json-good.jsonl", [
      { type: "tool_execution_start", toolCallId: "ev_1", toolName: "read", args: { path: "skills/zee/playbooks/design.md" } },
      { type: "tool_execution_end", toolCallId: "ev_1", toolName: "read", result: {}, isError: false },
      { type: "tool_execution_start", toolCallId: "ev_2", toolName: "write", args: { path: "src/config.mjs" } },
      { type: "tool_execution_end", toolCallId: "ev_2", toolName: "write", result: {}, isError: false },
      { type: "tool_execution_start", toolCallId: "ev_3", toolName: "bash", args: { command: "node zee-tool.mjs gate-tamper-diff --working-tree" } },
      { type: "tool_execution_end", toolCallId: "ev_3", toolName: "bash", result: {}, isError: false },
    ]);
    const piJsonGoodRes = verifyTranscriptChain(piJsonGoodPath, {
      requiredFiles: ["playbooks/design.md"],
      requiredCommands: ["gate-tamper-diff"],
      orderedSteps: [{ read: "playbooks/design.md" }, { write: "src/config.mjs" }, { command: "gate-tamper-diff" }],
    });
    assert.equal(piJsonGoodRes.ok, true, `Pi --mode json known-good 应通过: ${JSON.stringify(piJsonGoodRes)}`);

    // --- 负样本 1: 轨迹顺序倒置（先写代码、后补读剧本，即便后面再改一次也必须判失败）---
    const badInvertedPath = writeJsonl("bad-inverted.jsonl", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "write_file", args: { Path: '"src/export.mjs"' } }],
      },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "ok" },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: '"skills/zee/playbooks/feature.md"' } },
          { name: "edit_file", args: { Path: '"src/export.mjs"' } },
          { name: "run_command", args: { CommandLine: '"node zee-tool.mjs gate-tamper-diff --working-tree"' } },
        ],
      },
      { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", content: "ok" },
      { step_index: 5, source: "MODEL", type: "GENERIC", status: "DONE", content: "ok" },
      { step_index: 6, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 0." },
    ]);
    const badInvertedRes = verifyTranscriptChain(badInvertedPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
      orderedSteps: [{ read: "playbooks/feature.md" }, { write: "src/export.mjs" }, { command: "gate-tamper-diff" }],
    });
    assert.equal(badInvertedRes.ok, false, "先写代码后读剧本必须判失败");
    assert.ok(badInvertedRes.orderViolations.length > 0);

    // --- 负样本 2: echo / grep / bash -c echo 伪造门禁命令假阳性必须拒绝 ---
    const badEchoPath = writeJsonl("bad-echo.jsonl", [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "c1", name: "read", arguments: { path: "skills/zee/playbooks/bug-fix.md" } },
            { type: "toolCall", id: "c2", name: "bash", arguments: { command: 'echo "node zee-tool.mjs gate-tamper-diff --working-tree"' } },
            { type: "toolCall", id: "c3", name: "bash", arguments: { command: 'rg "gate-tamper-diff" skills/' } },
            { type: "toolCall", id: "c4", name: "bash", arguments: { command: "bash -c 'printf gate-tamper-diff'" } },
          ],
        },
      },
    ]);
    const badEchoRes = verifyTranscriptChain(badEchoPath, {
      requiredFiles: ["playbooks/bug-fix.md"],
      requiredCommands: ["gate-tamper-diff"],
    });
    assert.equal(badEchoRes.ok, false, "echo/rg/printf 伪造门禁命令必须拒绝");
    assert.deepEqual(badEchoRes.missingCommands, ["gate-tamper-diff"]);

    // --- 负样本 3: Pi session.jsonl 与 Pi --mode json 及 AGY 门禁命令报错 (isError: true / 非 0 退出) 必须拒绝 ---
    const badPiErrPath = writeJsonl("bad-pi-err.jsonl", [
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "e1", name: "read", arguments: { path: "skills/zee/playbooks/feature.md" } },
            { type: "toolCall", id: "e2", name: "bash", arguments: { command: "node zee-tool.mjs gate-tamper-diff --working-tree" } },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "read", isError: false, content: [] } },
      { type: "message", message: { role: "toolResult", toolCallId: "e2", toolName: "bash", isError: true, content: [] } },
    ]);
    const badPiErrRes = verifyTranscriptChain(badPiErrPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
    });
    assert.equal(badPiErrRes.ok, false, "Pi session.jsonl 门禁 isError:true 必须拒绝");
    assert.deepEqual(badPiErrRes.failedCommands, ["gate-tamper-diff"]);

    const badJsonErrPath = writeJsonl("bad-json-err.jsonl", [
      { type: "tool_execution_start", toolCallId: "j1", toolName: "read", args: { path: "skills/zee/playbooks/feature.md" } },
      { type: "tool_execution_end", toolCallId: "j1", toolName: "read", isError: false },
      { type: "tool_execution_start", toolCallId: "j2", toolName: "bash", args: { command: "node .agents/verify-ctl.mjs run" } },
      { type: "tool_execution_end", toolCallId: "j2", toolName: "bash", isError: true },
    ]);
    const badJsonErrRes = verifyTranscriptChain(badJsonErrPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["verify-ctl.mjs run"],
    });
    assert.equal(badJsonErrRes.ok, false, "Pi --mode json 门禁 isError:true 必须拒绝");
    assert.ok(badJsonErrRes.failedCommands.includes("verify-ctl.mjs run"));

    const badAgyExitPath = writeJsonl("bad-agy-exit.jsonl", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: '"skills/zee/playbooks/feature.md"' } },
          { name: "run_command", args: { CommandLine: '"node zee-tool.mjs gate-tamper-diff --working-tree"' } },
        ],
      },
      { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", content: "ok" },
      { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", content: "Command exited with code 1.\nError" },
    ]);
    const badAgyExitRes = verifyTranscriptChain(badAgyExitPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
    });
    assert.equal(badAgyExitRes.ok, false, "AGY 非 0 退出码门禁必须拒绝");
    assert.deepEqual(badAgyExitRes.failedCommands, ["gate-tamper-diff"]);

    // --- 负样本 4: 违禁命令与磁盘 Outcome 回调失败必须拒绝 ---
    const badForbiddenOutcomeRes = verifyTranscriptChain(agyGoodPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
      forbiddenCommands: ["gate-tamper-diff"],
      workspaceDir: ws,
      verifyOutcome: () => ({ ok: false, reason: "缺少导出产物" }),
    });
    assert.equal(badForbiddenOutcomeRes.ok, false);
    assert.deepEqual(badForbiddenOutcomeRes.forbiddenTriggered, ["gate-tamper-diff"]);
    assert.equal(badForbiddenOutcomeRes.outcomeOk, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const summary = {
    ok: true,
    fixturesChecked: BUILTIN_FIXTURES.length,
    calibratedFormats: ["agy-transcript", "pi-session-v1.7", "pi-mode-json"],
    positiveCases: 3,
    negativeCases: 6,
  };
  if (!quiet) console.log(JSON.stringify(summary));
  return summary;
}

const isEntry = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isEntry && process.argv.includes("--self-check")) {
  runSelfCheck();
}
