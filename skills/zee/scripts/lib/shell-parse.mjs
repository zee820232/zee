/**
 * zee shell 命令解析（只依赖 node:os 与 node:path）
 *
 * 切词、分段、命令前缀剥离、切目录、命令替换与 heredoc 展开、重定向目标都只在这里实现一次；
 * guard-core 的删除检测与项目禁用命令检测、worker-guard 的写入检测都调用这里。
 * 本文件不得导入 guard-core（guard-core 依赖本文件）。
 */

import os from "node:os";
import path from "node:path";

const DB_CLIENTS = new Set(["psql", "mysql", "sqlite3", "mariadb", "mongosh", "sqlcmd"]);
const CONTAINER_RUNNERS = new Set(["docker", "podman", "kubectl"]);

const SHELL_ESCAPE_CHARS = new Set([
  "\\", '"', "'", "$", "`", " ", "\t", "\r", "\n", ";", "|", "&", ">", "<", "(", ")",
]);

function isShellEscapeTarget(nextCh) {
  return nextCh !== undefined && SHELL_ESCAPE_CHARS.has(nextCh);
}

function looksLikeWindowsPathPrefix(str) {
  return /^[a-zA-Z]:[\\/]/.test(str) || /^[a-zA-Z]:$/.test(str) || /^\\\\[^\\]/.test(str);
}

export function exeBasename(token) {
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

export function segmentInvokesDbClient(tokens) {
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
    // 包装命令按命令名识别：/usr/bin/timeout、C:/tools/nohup.exe 与 timeout 同等处理
    const name = exeBasename(tokens[idx]);
    if (name === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (ENV_VALUE_OPTS.has(t) && idx + 1 < tokens.length) { idx += 2; continue; }
        if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx += 1; continue; }
        break;
      }
      continue;
    }
    if (name === "sudo") {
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
    if (name === "command" || name === "builtin") {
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
    const wrapperValueOpts = WRAPPER_VALUE_OPTS.get(name);
    if (wrapperValueOpts) {
      const isTimeout = name === "timeout";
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

const NULL_SINK_RE = /^(?:\/dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+)|nul|con|\$null)$/i;

export function normalizeCandidateTokenPath(raw) {
  const cleaned = String(raw || "").trim().replace(/^["']|["']$/g, "");
  if (!cleaned || cleaned === "-" || NULL_SINK_RE.test(cleaned) || cleaned.startsWith("&")) return "";
  return cleaned;
}

export function extractShellRedirectTargets(segment) {
  const targets = [];
  let quote = null;
  let escaping = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaping) { escaping = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') {
      if (ch === "\\") escaping = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\") { escaping = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ">") {
      // Skip 2>&1 / >&2 fd duplications
      let k = i + 1;
      if (segment[k] === ">" || segment[k] === "|") k += 1;
      if (segment[k] === "&") {
        const afterAmp = segment[k + 1];
        if (afterAmp !== undefined && /[0-9-]/.test(afterAmp)) {
          i = k + 1;
          continue;
        }
        k += 1;
      }
      while (k < segment.length && (segment[k] === " " || segment[k] === "\t")) k += 1;
      let tok = "";
      let tq = null;
      while (k < segment.length) {
        const c = segment[k];
        if (tq) {
          // 与 tokenizeShell 一致：反斜杠只转义 shell 特殊字符，C:\dir、.agents\x 这类路径分隔符原样保留
          if (c === "\\" && tq === '"' && isShellEscapeTarget(segment[k + 1])) { tok += segment[k + 1]; k += 2; continue; }
          if (c === tq) { tq = null; k += 1; continue; }
          tok += c;
          k += 1;
          continue;
        }
        if (c === "'" || c === '"') { tq = c; k += 1; continue; }
        if (/[\s;|&<>()]/.test(c)) break;
        if (c === "\\" && isShellEscapeTarget(segment[k + 1])) { tok += segment[k + 1]; k += 2; continue; }
        tok += c;
        k += 1;
      }
      const clean = normalizeCandidateTokenPath(tok);
      if (clean) targets.push(clean);
      i = Math.max(i, k - 1);
    }
  }
  return targets;
}
