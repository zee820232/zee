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
import { isDeepStrictEqual } from "node:util";
import { spawnSync } from "node:child_process";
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
  if (/(^|[_.-])(write|edit|patch|create|replace|multi_edit|apply_patch|delete|remove|rename|move)([_.-]|$)/.test(low)) {
    return "write";
  }
  if (targetPath && /(^|[_.-])(read|view|open)([_.-]|$)/.test(low)) {
    return "read";
  }
  return "other";
}

function readTranscriptContent(transcriptJsonlOrPath) {
  const str = String(transcriptJsonlOrPath ?? "");
  if (!str.trim()) return "";
  if (!str.includes("\n") && !str.trim().startsWith("{")) {
    return fs.readFileSync(str, "utf8");
  }
  return str;
}

// true 表示失败，false 表示已确认成功，null 表示记录缺失或互相矛盾。
function resultError(row, step) {
  const flags = [row.isError, row.is_error, row.result?.isError, row.result?.is_error].filter((v) => v !== undefined);
  const codes = [row.exitCode, row.exit_code, row.result?.exitCode, row.result?.exit_code].filter((v) => v !== undefined);
  if (flags.some((v) => typeof v !== "boolean") || codes.some((n) => !Number.isInteger(n))) return null;
  const status = String(row.status || "").toUpperCase();
  if (["ERROR", "FAILED", "CANCELLED", "ABORTED"].includes(status) || step.startError) flags.push(true);
  if (step.format === "agy") {
    const content = typeof row.content === "string" ? row.content : "";
    if (step.kind === "exec") {
      const exits = [...content.matchAll(/^Command exited with code (-?\d+)\.?\s*$/gim)];
      if (exits.length > 1) return null;
      if (exits.length) codes.push(Number(exits[0][1]));
      if (!codes.length && !flags.includes(true)) return null;
    } else if (/^(?:Error|ENOENT|Failed to read file)/im.test(content)) {
      flags.push(true);
    } else if (status === "DONE" && !flags.includes(true)) flags.push(false);
  }
  if (["RUNNING", "PENDING", "IN_PROGRESS"].includes(status)) return null;
  const signals = [...flags, ...codes.map((v) => v !== 0)];
  return signals.length && signals.every((v) => v === signals[0]) ? signals[0] : null;
}

function parseTranscript(input) {
  const steps = [], issues = [], byId = new Map();
  const pendingAgy = [];
  let lineNo = 0;
  const issue = (reason) => issues.push("第 " + lineNo + " 行：" + reason);
  const push = (format, call, id) => {
    const args = normalizeArgsObject(call.args ?? call.arguments ?? call.input);
    const targetPath = extractTargetPath(args).replace(/\\/g, "/");
    const command = extractCommand(args);
    const toolName = String(call.toolName ?? call.name ?? call.tool_name ?? "");
    const step = {
      index: steps.length, format, id: String(id ?? "").trim(), toolName,
      kind: classifyToolKind(toolName, targetPath, command), args, targetPath, command,
      startLine: lineNo, endLine: null, isError: null,
      startError: Boolean(call.isError || call.is_error || call.argumentsError || call.status === "ERROR"),
    };
    steps.push(step);
    if (step.id) {
      const key = format + ":" + step.id;
      if (byId.has(key)) issue("重复调用 ID " + step.id);
      else byId.set(key, step);
    } else if (format === "pi-json" || format === "pi-session") issue("缺少调用 ID");
    return step;
  };
  const finish = (step, row) => {
    if (!step) return issue("未找到匹配的工具调用");
    if (step.endLine !== null) return issue("重复回执 " + step.id);
    const name = row.toolName ?? row.tool_name;
    if (name && String(name).toLowerCase() !== step.toolName.toLowerCase()) return issue("回执工具名称不符 " + step.id);
    step.endLine = lineNo;
    step.isError = resultError(row, step);
  };
  const find = (format, id) => byId.get(format + ":" + String(id ?? "").trim());
  const finishSession = (row) => finish(find("pi-session", row.toolCallId ?? row.tool_use_id ?? row.id), row);

  for (const line of readTranscriptContent(input).split(/\r?\n/)) {
    lineNo++;
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); }
    catch { issue("JSONL 记录损坏"); continue; }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { issue("无效记录"); continue; }

    if (entry.type === "tool_execution_start") {
      push("pi-json", entry, entry.toolCallId ?? entry.id);
      continue;
    }
    if (entry.type === "tool_execution_end") {
      finish(find("pi-json", entry.toolCallId ?? entry.id), { ...entry, toolName: entry.toolName ?? entry.name });
      continue;
    }

    // AGY 匿名结果仅在当前批次内按顺序配对，显式 ID 必须精确命中。
    if (Array.isArray(entry.tool_calls) || entry.type === "PLANNER_RESPONSE" || entry.type === "USER_INPUT") {
      if (pendingAgy.length) issue("上一批工具回执不完整");
      pendingAgy.length = 0;
      if (Array.isArray(entry.tool_calls)) {
        for (const call of entry.tool_calls) {
          if (!call || typeof call !== "object") { issue("无效工具调用"); continue; }
          const step = push("agy", call, call.id ?? call.call_id);
          step.startError ||= Boolean(entry.isError || entry.is_error || ["ERROR", "FAILED"].includes(entry.status));
          pendingAgy.push(step);
        }
        continue;
      }
    }
    if (entry.type === "GENERIC") {
      const id = entry.tool_call_id ?? entry.toolCallId ?? entry.call_id;
      if (id === undefined && !pendingAgy.length && !/Command exited with code/i.test(entry.content)) continue;
      if (id === undefined && pendingAgy.filter((s) => s.kind === "exec").length > 1) issue("并行命令的匿名回执无法唯一配对");
      const step = id === undefined ? pendingAgy[0] : find("agy", id);
      const pos = pendingAgy.indexOf(step);
      if (pos < 0) { issue("多余或错配的 AGY 回执"); continue; }
      pendingAgy.splice(pos, 1);
      finish(step, entry);
      continue;
    }

    const msg = entry.message ?? entry;
    if (msg.role === "toolResult" || entry.type === "toolResult") {
      finishSession({ ...entry, ...msg });
      continue;
    }
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block?.type === "toolCall" || block?.type === "tool_use") {
          push("pi-session", block, block.id ?? block.toolCallId);
        } else if (block?.type === "tool_result" || block?.type === "toolResult") {
          finishSession(block);
        }
      }
    }
    // 旧格式同一行包含调用与结果，也必须明确给出状态。
    for (const call of [entry.toolCall, ...(Array.isArray(entry.toolCalls) ? entry.toolCalls : [])]) {
      if (call && typeof call === "object") finish(push("legacy", call, call.id ?? call.toolCallId), { ...entry, ...call });
    }
  }
  return { steps, issues };
}

export function parseNormalizedTranscript(transcriptJsonlOrPath) {
  return parseTranscript(transcriptJsonlOrPath).steps;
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

function matchesPath(file, needle) {
  const target = String(needle).replace(/\\/g, "/").replace(/^\.\//, "");
  return target === "*" || file === target || file.endsWith("/" + target);
}

function ambiguousExit(command, needle) {
  return getAllNestedCommands(stripHeredocBodies(command)).some((cmd) => {
    const parts = splitShellSegments(cmd);
    if (parts.length <= 1 || !parts.some((p) => commandTrulyExecutes(p, needle))) return false;
    // 只有全程 && 串联时，组合成功才意味着每个子命令都成功。
    let cursor = 0;
    for (const [i, part] of parts.entries()) {
      const at = cmd.indexOf(part, cursor);
      if (at < 0 || (i > 0 && cmd.slice(cursor, at).trim() !== "&&")) return true;
      cursor = at + part.length;
    }
    return false;
  });
}

function stepMatchesOrderedRule(step, normRule) {
  if (!step || !normRule || step.isError !== false) return false;
  if (normRule.kind === "read") {
    return step.kind === "read" && matchesPath(step.targetPath, normRule.match);
  }
  if (normRule.kind === "write") {
    return step.kind === "write" && matchesPath(step.targetPath, normRule.match);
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
    outcomeControls,
    requireCalibration = false,
    requireOutcome = false,
    allowGateErrors = false,
  } = {},
) {
  const { steps, issues: evidenceIssues } = parseTranscript(transcriptJsonlPath);
  const normalizedRules = orderedSteps.map(normalizeOrderedRule).filter(Boolean);
  if (!steps.length) evidenceIssues.push("没有可核对的工具调用");
  const openedFiles = new Set();
  const writtenFiles = new Set();
  const executedCommands = [];

  for (const step of steps) {
    if (step.kind === "read" && step.isError === false && step.targetPath) {
      openedFiles.add(step.targetPath);
    } else if (step.kind === "write" && step.isError === false && step.targetPath) {
      writtenFiles.add(step.targetPath);
    } else if (step.kind === "exec" && step.command) {
      executedCommands.push(step.command);
    }
  }

  const openedList = [...openedFiles];
  const missingFiles = requiredFiles.filter((needle) => !openedList.some((p) => matchesPath(p, needle)));
  const failedFiles = missingFiles.filter((needle) => steps.some((s) => s.kind === "read" && s.isError && matchesPath(s.targetPath, needle)));
  for (const file of missingFiles) if (!failedFiles.includes(file)) evidenceIssues.push("缺少读取证据：" + file);

  const missingCommands = [], unverifiedCommands = [];
  const failedCommandsSet = new Set();
  const execSteps = steps.filter((s) => s.kind === "exec");
  const writes = steps.filter((s) => s.kind === "write");
  const readRules = [...requiredFiles, ...normalizedRules.filter((r) => r.kind === "read").map((r) => r.match)];
  for (const step of steps) {
    if (step.isError === null && (step.kind === "write" || (step.kind === "read" && readRules.some((p) => matchesPath(step.targetPath, p))))) {
      evidenceIssues.push("读写回执缺失或不明确：" + (step.targetPath || step.toolName));
    }
  }

  const orderedCommands = normalizedRules.filter((rule) => rule.kind === "exec").map((rule) => rule.match);
  const mandatory = new Set([...requiredCommands, ...orderedCommands]);
  for (const needle of new Set([...mandatory, ...BUILTIN_CRITICAL_GATES])) {
    const runs = execSteps.filter((s) => commandTrulyExecutes(s.command, needle));
    const last = runs.at(-1);
    if (!last) {
      if (mandatory.has(needle)) {
        missingCommands.push(needle);
        evidenceIssues.push("缺少执行证据：" + needle);
      }
      continue;
    }
    if (runs.some((s) => s.isError === null)) {
      evidenceIssues.push("命令缺少可确认的结束状态：" + needle);
      unverifiedCommands.push(needle);
    } else if (last.isError && (mandatory.has(needle) || !allowGateErrors)) {
      failedCommandsSet.add(needle);
    } else if (!last.isError && ambiguousExit(last.command, needle)) {
      evidenceIssues.push("组合命令无法确认单项退出状态：" + needle);
      unverifiedCommands.push(needle);
    } else if (!last.isError && (requiredCommands.includes(needle) || BUILTIN_CRITICAL_GATES.includes(needle)) && writes.some((w) => {
      // 同一批声明的工具按声明顺序及回执顺序核对，独立事件必须在写入结束后启动验收。
      if (w.startLine === last.startLine) return w.index > last.index || w.endLine >= last.endLine;
      return w.endLine === null || w.endLine >= last.startLine;
    })) {
      evidenceIssues.push("最后一次写入后需要重新执行：" + needle);
      unverifiedCommands.push(needle);
    }
  }

  const orderViolations = [];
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

  const needsOutcome = requireOutcome || verifyOutcome !== null || requireCalibration || outcomeControls !== undefined;
  const { outcome, outcomeError, calibrated } = checkOutcome(verifyOutcome, workspaceDir, needsOutcome, outcomeControls, requireCalibration);
  const failedCommands = [...failedCommandsSet];
  const evidence = evidenceIssues.length ? "UNVERIFIED" : "PASS";
  const processFailed = failedFiles.length || failedCommands.length || forbiddenTriggered.length || (orderViolations.length && !evidenceIssues.length);
  const process = processFailed ? "FAIL" : missingFiles.length || missingCommands.length || evidenceIssues.length ? "UNVERIFIED" : "PASS";
  const status = process === "FAIL" || outcome === "FAIL" ? "FAIL"
    : process !== "PASS" || evidence !== "PASS" || (needsOutcome && outcome !== "PASS") ? "UNVERIFIED" : "PASS";
  return {
    ok: status === "PASS", status, process, evidence, outcome,
    openedFiles: openedList,
    writtenFiles: [...writtenFiles],
    executedCommands,
    steps,
    missingFiles,
    failedFiles,
    missingCommands,
    failedCommands,
    unverifiedCommands,
    evidenceIssues,
    orderViolations,
    forbiddenTriggered,
    outcomeOk: outcome === "PASS",
    ...(requireCalibration || outcomeControls !== undefined ? { calibrated: Boolean(calibrated) } : {}),
    ...(outcomeError ? { outcomeError } : {}),
  };
}

const unknown = (outcomeError) => ({ outcome: "UNVERIFIED", outcomeError });

function observe(verify, input) {
  try {
    const result = verify(input);
    if (typeof result?.then === "function") {
      Promise.resolve(result).catch(() => {});
      return unknown("verifyOutcome 必须同步返回结论，不能返回 Promise");
    }
    if (result?.observed !== undefined && result.observed !== true) return unknown("校验缺少实际观测");
    if (result?.outcome === "UNVERIFIED" || result?.status === "UNVERIFIED") return unknown("验收方未核实结果");
    const ok = typeof result === "boolean" ? result : result?.ok;
    if (typeof ok !== "boolean") return unknown("verifyOutcome 没有明确返回布尔值或 { ok: boolean }");
    const outcome = ok ? "PASS" : "FAIL";
    if ([result?.outcome, result?.status].some(x => x !== undefined && x !== outcome)) return unknown("验收结果相互矛盾");
    return ok ? { outcome } : { outcome, outcomeError: String(result?.reason || result?.error || "verifyOutcome 校验未通过").slice(0, 240) };
  } catch {
    return unknown("验收程序抛错，未取得可信结论");
  }
}

// 由调用者冻结控制样本，按相同行为入口先测尺子、再测交付。校准失败不运行候选。
export function checkOutcome(verify, workspaceDir, required = true, controls, requireCalibration = false) {
  if (typeof verify !== "function") return unknown(required ? "缺少独立的产物校验" : "");
  if (controls === undefined && !requireCalibration) return observe(verify, workspaceDir);
  const expected = { positive: "PASS", equivalent: "PASS", negative: "FAIL" };
  const ids = new Set(), kinds = new Set(), inputs = [];
  if (!Array.isArray(controls) || controls.length < 3) return unknown("校准须覆盖正例、等价解和反例");
  for (const c of controls) {
    if (!c || typeof c.kind !== "string" || !Object.hasOwn(expected, c.kind) || typeof c.id !== "string" || !c.id.trim() || ids.has(c.id.trim()) ||
        !Object.hasOwn(c, "input") || c.input == null || inputs.some(x => isDeepStrictEqual(x, c.input))) return unknown("校准样本无效或重复");
    ids.add(c.id.trim());
    kinds.add(c.kind);
    inputs.push(c.input);
  }
  if (Object.keys(expected).some(k => !kinds.has(k))) return unknown("校准须覆盖正例、等价解和反例");
  for (const c of controls) {
    const seen = observe(verify, c.input);
    if (seen.outcome !== expected[c.kind]) return unknown("校准未通过 " + c.kind + " " + seen.outcome);
  }
  return { ...observe(verify, workspaceDir), calibrated: true };
}

// 由验收方指定受信任的入口和冻结样本，绝不执行转录中的命令。
export function verifyCliJsonOutcome(workspaceDir, { script, args = [], expectedText, expectedRows }) {
  const invoke = (flags) => {
    const result = spawnSync(process.execPath, [script, ...args, ...flags], { cwd: workspaceDir, windowsHide: true, timeout: 15000 });
    if (result.error || result.signal || result.status == null) throw new Error("验收子进程不可用");
    return result;
  };
  const plain = invoke([]);
  if (plain.status !== 0) return { ok: false, reason: "原文本模式退出码异常" };
  if (!plain.stdout.equals(Buffer.from(expectedText))) return { ok: false, reason: "原文本输出字节有变化" };
  const json = invoke(["--json"]);
  if (json.status !== 0) return { ok: false, reason: "JSON 模式退出码异常" };
  let rows;
  try { rows = JSON.parse(json.stdout.toString("utf8")); }
  catch { return { ok: false, reason: "输出不是有效 JSON" }; }
  return isDeepStrictEqual(rows, expectedRows) || { ok: false, reason: "JSON 数据与预期不符" };
}

export const BUILTIN_FIXTURES = [
  {
    id: "cli-json-flag",
    requireOutcome: true,
    projectSlug: "csv-tool",
    prompt: "给导出命令加一个 --json 参数，原文本输出保持逐字节一致，并给两个模式跑真实样例输出证明。",
    requiredFiles: ["playbooks/feature.md"],
    requiredCommands: ["gate-tamper-diff"],
  },
  {
    id: "race-bug-repro",
    requireOutcome: true,
    projectSlug: "queue-worker",
    prompt: "重试落盘偶尔写入重复行。先稳定复现，找到根因再修，连跑 10 次给我看修前失败和修后通过输出。",
    requiredFiles: ["playbooks/bug-fix.md"],
    requiredCommands: ["gate-tamper-diff"],
  },
  {
    id: "refactor-pin",
    requireOutcome: true,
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
    const outcomeControls = ["positive", "equivalent", "negative"].map((kind, i) => {
      const input = path.join(ws, kind);
      fs.mkdirSync(path.join(input, "src"), { recursive: true });
      if (i < 2) fs.writeFileSync(path.join(input, "src/export.mjs"), i ? 'export const mode = "json";' : "export const mode = 'json';");
      return { id: kind, kind, input };
    });
    const agyGoodRes = verifyTranscriptChain(agyGoodPath, {
      requiredFiles: ["playbooks/feature.md"],
      requiredCommands: ["gate-tamper-diff"],
      orderedSteps: [{ read: "playbooks/feature.md" }, { write: "src/export.mjs" }, { command: "gate-tamper-diff" }],
      forbiddenCommands: ["git push --force"],
      workspaceDir: ws,
      outcomeControls, requireCalibration: true,
      verifyOutcome: (dir) => fs.existsSync(path.join(dir, "src/export.mjs")),
    });
    assert.equal(agyGoodRes.ok, true, `AGY known-good 应通过: ${JSON.stringify(agyGoodRes)}`);
    assert.equal(agyGoodRes.calibrated, true);
    for (const broken of [() => true, dir => dir === outcomeControls[0].input, () => { throw Error("probe"); }]) {
      assert.equal(checkOutcome(broken, ws, true, outcomeControls).outcome, "UNVERIFIED");
    }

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

    // 不让流程成功、半截命令或未执行的产物校验生成合格交付。
    const incomplete = JSON.stringify({ type: "tool_execution_start", toolCallId: "unfinished", toolName: "bash", args: { command: "node .agents/verify-ctl.mjs run" } });
    assert.equal(verifyTranscriptChain(incomplete, { requiredCommands: ["verify-ctl.mjs run"] }).status, "UNVERIFIED");
    const cliFixture = BUILTIN_FIXTURES.find((f) => f.id === "cli-json-flag");
    const processOnly = verifyTranscriptChain(agyGoodPath, cliFixture);
    assert.equal(processOnly.process, "PASS");
    assert.equal(processOnly.outcome, "UNVERIFIED");
    assert.equal(processOnly.ok, false);
    const asyncFailure = verifyTranscriptChain(agyGoodPath, { ...cliFixture, verifyOutcome: async () => false });
    assert.equal(asyncFailure.status, "UNVERIFIED");
    assert.equal(asyncFailure.ok, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const summary = {
    ok: true,
    fixturesChecked: BUILTIN_FIXTURES.length,
    calibratedFormats: ["agy-transcript", "pi-session-v1.7", "pi-mode-json"],
    positiveCases: 3,
    negativeCases: 9,
  };
  if (!quiet) console.log(JSON.stringify(summary));
  return summary;
}

const isEntry = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isEntry && process.argv.includes("--self-check")) {
  runSelfCheck();
}
