import os from "node:os";
import path from "node:path";

const DB_CLIENTS = new Set(["psql", "mysql", "sqlite3", "mariadb", "mongosh", "sqlcmd"]);
const CONTAINERS = new Set(["docker", "podman", "kubectl"]);
const ESC_CHARS = new Set(["\\", '"', "'", "$", "`", " ", "\t", "\r", "\n", ";", "|", "&", ">", "<", "(", ")"]);
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_VAL_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const REDIRECT_OP_RE = /^\d*(?:<<<|<<-?|<>|<&|>&|>>|&>>|&>|<|>)/;
const SUDO_OPTS = new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]);
const ENV_OPTS = new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]);
const WRAPPER_OPTS = new Map([["exec", new Set(["-a"])], ["nohup", new Set()], ["time", new Set(["-f", "--format", "-o", "--output"])], ["nice", new Set(["-n", "--adjustment"])], ["timeout", new Set(["-s", "--signal", "-k", "--kill-after"])]]);
const CD_CMDS = new Set(["cd", "pushd", "chdir", "set-location", "sl", "push-location"]);
const PS_CD_CMDS = new Set(["set-location", "sl", "push-location"]);
const PS_CD_PARAMS = new Set(["-path", "-literalpath", "-lp", "-pspath"]);
const PS_SKIP_OPTS = new Set(["-executionpolicy", "-ep", "-windowstyle", "-w", "-workingdirectory", "-wd"]);
const NULL_SINK_RE = /^(?:\/dev\/(?:null|stdin|stdout|stderr|tty|fd\/\d+)|nul|con|\$null)$/i;

const isEsc = (c) => c !== undefined && ESC_CHARS.has(c);
const isWinPre = (s) => /^[a-zA-Z]:(?:[\\/]|$)|^\\\\[^\\]/.test(s);
export const exeBasename = (token) => path.posix.basename(String(token || "").replace(/\\/g, "/")).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");

export function normalizeToolPath(rawPath, cwd) {
  let c = String(rawPath || "").trim().replace(/^@/, "");
  if (c === "~") c = os.homedir();
  else if (c.startsWith("~/") || c.startsWith("~\\")) c = path.join(os.homedir(), c.slice(2));
  else if (c.startsWith("$HOME/")) c = path.join(os.homedir(), c.slice(6));
  else if (c.startsWith("${HOME}/")) c = path.join(os.homedir(), c.slice(8));
  return path.resolve(cwd || process.cwd(), c);
}

export function segmentInvokesDbClient(tokens) {
  if (!tokens.length) return false;
  const v = exeBasename(tokens[0]);
  return DB_CLIENTS.has(v) || (CONTAINERS.has(v) && tokens.slice(1).some((t) => DB_CLIENTS.has(exeBasename(t))));
}

export function tokenizeShell(segment) {
  const tokens = [];
  let [cur, quote, esc, depth] = ["", null, false, 0];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (quote === '"') {
      if (ch === "\\") {
        const nx = segment[i + 1];
        if (isWinPre(cur) && (nx === '"' || (nx !== undefined && nx !== "\\"))) { cur += ch; continue; }
        if (isEsc(nx)) { esc = true; continue; }
      }
      if (ch === '"') quote = null; else cur += ch;
      continue;
    }
    if (ch === "\\") {
      if (isWinPre(cur)) { cur += ch; continue; }
      if (isEsc(segment[i + 1])) { esc = true; continue; }
    }
    if (ch === "$" && segment[i + 1] === "(") { depth++; cur += "$("; i++; continue; }
    if (depth > 0) { if (ch === "(") depth++; else if (ch === ")") depth--; cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

export function splitShellSegments(command, { keepPipes = false } = {}) {
  const segs = [];
  let [cur, quote, esc, pDepth, bDepth, qStart] = ["", null, false, 0, 0, -1];
  const flush = () => { if (cur.trim()) segs.push(cur.trim()); cur = ""; };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (quote === "'") { cur += ch; if (ch === "'") { quote = null; qStart = -1; } continue; }
    if (quote === '"') {
      if (ch === "\\") {
        const nx = command[i + 1];
        if (isWinPre(qStart >= 0 ? command.slice(qStart + 1, i) : "") && nx === '"') { cur += ch; continue; }
        if (isEsc(nx)) { cur += ch; esc = true; continue; }
      }
      cur += ch;
      if (ch === '"') { quote = null; qStart = -1; }
      continue;
    }
    if (ch === "\\" && !isWinPre(cur.split(/\s+/).pop() || "") && isEsc(command[i + 1])) { cur += ch; esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; qStart = i; cur += ch; continue; }
    if (ch === "$" && command[i + 1] === "(") { pDepth++; cur += "$("; i++; continue; }
    if (pDepth > 0) { if (ch === "(") pDepth++; else if (ch === ")") pDepth--; cur += ch; continue; }
    if (ch === "$" && command[i + 1] === "{") { bDepth++; cur += "${"; i++; continue; }
    if (bDepth > 0) { if (ch === "{") bDepth++; else if (ch === "}") bDepth--; cur += ch; continue; }
    if (ch === "(" || ch === ")" || ch === ";" || ch === "\n") { flush(); continue; }
    if ((ch === "{" || ch === "}") && (command[i - 1] === undefined || /[\s;|&(\n{]/.test(command[i - 1])) && (command[i + 1] === undefined || /[\s;|&)\n};]/.test(command[i + 1]))) { flush(); continue; }
    if (ch === "|" || ch === "&") {
      const nx = command[i + 1];
      if ((ch === "&" && command[i - 1] === ">") || (keepPipes && ch === "|" && nx !== "|")) { cur += ch; continue; }
      flush();
      if (nx === ch) i++;
      continue;
    }
    cur += ch;
  }
  flush();
  return segs;
}

function extractCommandSubstitutions(command, quotesLiteral = false) {
  const subs = [];
  let [quote, esc] = [null, false];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (esc) { esc = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (ch === "\\" && isEsc(command[i + 1])) { esc = true; continue; }
    if (ch === "`") {
      let [j, ie] = [i + 1, false];
      for (; j < command.length; j++) if (ie) ie = false; else if (command[j] === "\\") ie = true; else if (command[j] === "`") break;
      if (j < command.length) { const s = command.slice(i + 1, j).trim(); if (s) subs.push(s); i = j; }
    } else if (quote === '"' && ch === '"') quote = null;
    else if (!quote && !quotesLiteral && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(") {
      let [d, j, iq, ie] = [1, i + 2, null, false];
      for (; j < command.length && d > 0; j++) {
        const c = command[j];
        if (ie) ie = false;
        else if (iq === "'") { if (c === "'") iq = null; }
        else if (iq === '"') { if (c === "\\" && isEsc(command[j + 1])) ie = true; else if (c === '"') iq = null; }
        else if (c === "\\" && isEsc(command[j + 1])) ie = true;
        else if (c === "'" || c === '"') iq = c;
        else if (c === "(") d++;
        else if (c === ")") d--;
      }
      if (d === 0) { const s = command.slice(i + 2, j - 1).trim(); if (s) subs.push(s); i = j - 1; }
    }
  }
  return subs;
}

export function stripLeadingEnvAssignments(tokens) {
  if (tokens[0] === "export" || tokens[0] === "local" || tokens[0] === "readonly") {
    let j = 1;
    while (j < tokens.length && (tokens[j].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=?/.test(tokens[j]))) j++;
    if (j >= tokens.length) return [];
  }
  let idx = 0;
  while (idx < tokens.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) { idx++; continue; }
    const name = exeBasename(tokens[idx]);
    if (name === "env" || name === "sudo") {
      const valSet = name === "env" ? ENV_OPTS : SUDO_OPTS;
      for (idx++; idx < tokens.length; ) {
        const t = tokens[idx];
        if (valSet.has(t) && idx + 1 < tokens.length) idx += 2;
        else if (t.startsWith("-") || (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t))) idx++;
        else break;
      }
      continue;
    }
    if (name === "command" || name === "builtin") {
      for (idx++; idx < tokens.length && tokens[idx].startsWith("-"); ) {
        const opt = tokens[idx++];
        if (opt === "-v" || opt === "-V") return [];
        if (opt === "--") break;
      }
      continue;
    }
    const wOpts = WRAPPER_OPTS.get(name);
    if (!wOpts) break;
    for (idx++; idx < tokens.length && tokens[idx].startsWith("-"); ) {
      if (tokens[idx] === "--") { idx++; break; }
      idx += wOpts.has(tokens[idx]) ? 2 : 1;
    }
    if (name === "timeout" && idx < tokens.length) idx++;
  }
  return idx === 0 ? tokens : tokens.slice(idx);
}

function readsScriptFromStdin(tokens) {
  if (!tokens.length || !SHELL_NAMES.has(exeBasename(tokens[0]))) return false;
  let end = false;
  for (let j = 1; j < tokens.length; j++) {
    const t = tokens[j];
    const r = t.match(REDIRECT_OP_RE);
    if (r) { if (r[0].length === t.length) j++; continue; }
    if (t === "-") return true;
    if (!end && (t.startsWith("-") || t.startsWith("+"))) {
      if (t === "--") end = true;
      else if (SHELL_VAL_OPTS.has(t)) j++;
      else if (/^-[a-zA-Z]+$/.test(t) && t.includes("c")) return false;
      else if (/^-[a-zA-Z]+$/.test(t) && t.includes("s")) return true;
      continue;
    }
    return false;
  }
  return true;
}

function scanHeredocOperators(line) {
  if (!line.includes("<<")) return [];
  const [ops, stack] = [[], []];
  let esc = false;
  for (let j = 0; j < line.length; j++) {
    const [ch, ctx] = [line[j], stack[stack.length - 1]];
    if (esc) { esc = false; continue; }
    if (ctx === "'") { if (ch === "'") stack.pop(); continue; }
    if (ch === "\\" && isEsc(line[j + 1])) { esc = true; continue; }
    const subst = ch === "$" && line[j + 1] === "(" && line[j + 2] !== "(";
    if (ctx === '"') { if (ch === '"') stack.pop(); else if (subst) { stack.push("$("); j++; } continue; }
    if (ch === "'" || ch === '"') { stack.push(ch); continue; }
    if (subst) { stack.push("$("); j++; continue; }
    if ((ctx === "$(" || ctx === "(") && (ch === "(" || ch === ")")) { if (ch === "(") stack.push("("); else stack.pop(); continue; }
    if (ch === "(" && line[j + 1] === "(") { const c = line.indexOf("))", j + 2); if (c >= 0) { j = c + 1; continue; } }
    if (ch !== "<" || line[j + 1] !== "<") continue;
    if (line[j + 2] === "<") { j += 2; continue; }
    let k = j + 2;
    const stripTabs = line[k] === "-";
    if (stripTabs) k++;
    while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
    const m = line.slice(k).match(/^(?:'([^']+)'|"([^"]+)"|\\([A-Za-z0-9_.-]+)|([A-Za-z0-9_.-]+))/);
    if (m) { ops.push({ delim: m[1] || m[2] || m[3] || m[4], stripTabs, quoted: m[4] === undefined }); j = k + m[0].length - 1; }
  }
  return ops;
}

export function parseHeredocs(command) {
  const str = String(command || "");
  if (!str.includes("<<")) return { stripped: str, heredocs: [] };
  const [lines, out, heredocs] = [str.split(/\r?\n/), [], []];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i++];
    out.push(line);
    const ops = scanHeredocOperators(line);
    if (!ops.length) continue;
    const receivers = [];
    for (const pipe of splitShellSegments(line, { keepPipes: true })) {
      const stages = splitShellSegments(pipe).map((s) => ({ n: scanHeredocOperators(s).length, tok: stripLeadingEnvAssignments(tokenizeShell(s)) }));
      stages.forEach((st, idx) => {
        if (!st.n) return;
        let kind = "other";
        for (const c of stages.slice(idx)) if (readsScriptFromStdin(c.tok)) { kind = "shell"; break; } else if (segmentInvokesDbClient(c.tok)) { kind = "db"; break; }
        for (let k = 0; k < st.n; k++) receivers.push(kind);
      });
    }
    const rList = receivers.length === ops.length ? receivers : [];
    ops.forEach((op, idx) => {
      const body = [];
      while (i < lines.length) {
        const cand = op.stripTabs ? lines[i].replace(/^\t+/, "") : lines[i];
        i++;
        if (cand === op.delim) break;
        body.push(cand);
      }
      heredocs.push({ quoted: op.quoted, receiver: rList[idx] || "other", body: body.join("\n") });
    });
  }
  return { stripped: out.join("\n"), heredocs };
}

export const stripHeredocBodies = (command) => parseHeredocs(command).stripped;
const astCache = new Map();

export function collectExecutedCommands(command, maxDepth = 5) {
  const key = maxDepth === 5 ? String(command || "") : null;
  if (key !== null && astCache.has(key)) { const hit = astCache.get(key); return { commands: hit.commands, sqlBodies: hit.sqlBodies }; }
  const [commands, sqlBodies] = [[], []];
  const visit = (cmd, depth) => {
    const { stripped, heredocs } = parseHeredocs(cmd);
    commands.push(stripped);
    for (const d of heredocs) if (d.receiver === "db") sqlBodies.push(d.body);
    if (depth <= 0 || !stripped) return;
    for (const d of heredocs) {
      if (d.receiver === "shell") visit(d.body, depth - 1);
      if (!d.quoted) for (const s of extractCommandSubstitutions(d.body, true)) visit(s, depth - 1);
    }
    if (stripped.includes("$(") || stripped.includes("`")) for (const s of extractCommandSubstitutions(stripped)) visit(s, depth - 1);
    for (const seg of splitShellSegments(stripped)) {
      const tokens = stripLeadingEnvAssignments(tokenizeShell(seg));
      if (tokens.length < 2) continue;
      const v = exeBasename(tokens[0]);
      if (SHELL_NAMES.has(v)) {
        for (let j = 1; j < tokens.length; j++) {
          const o = tokens[j];
          if (o === "--") break;
          if (o === "-c" || (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(o) && !o.startsWith("--"))) { if (j + 1 < tokens.length) visit(tokens[j + 1], depth - 1); break; }
          if (o === "-o" || o === "+o") j++;
          else if (!o.startsWith("-") && !o.startsWith("+")) break;
        }
        if (readsScriptFromStdin(tokens)) {
          for (let k = 1; k < tokens.length; k++) {
            if (tokens[k] === "<<<" && k + 1 < tokens.length) visit(tokens[k + 1], depth - 1);
            else if (tokens[k].startsWith("<<<") && tokens[k].length > 3) visit(tokens[k].slice(3), depth - 1);
          }
        }
      } else if (v === "eval") visit(tokens.slice(1).join(" "), depth - 1);
      else if (v === "cmd" || v === "powershell" || v === "pwsh") {
        for (let j = 1; j < tokens.length; j++) {
          const o = tokens[j].toLowerCase();
          if (v === "cmd" ? (o === "/c" || o === "/k") : /^[-/](?:c|command)$/.test(o)) { const p = tokens.slice(j + 1).join(" ").trim(); if (p) visit(p, depth - 1); break; }
          if (v !== "cmd" && PS_SKIP_OPTS.has(o)) j++;
          else if (!o.startsWith("/") && (v === "cmd" || !o.startsWith("-"))) break;
        }
      }
    }
  };
  visit(String(command || ""), maxDepth);
  if (key !== null) { if (astCache.size >= 512) astCache.clear(); astCache.set(key, { commands, sqlBodies, pipelines: null }); }
  return { commands, sqlBodies };
}

export function analyzeShellCommand(command) {
  const key = String(command || "");
  if (!astCache.has(key)) collectExecutedCommands(key, 5);
  const entry = astCache.get(key);
  entry.pipelines ??= entry.commands.map((cmd) => splitShellSegments(cmd, { keepPipes: true }).map((pipe) => ({
    raw: pipe, stages: splitShellSegments(pipe).map((seg) => { const tokens = stripLeadingEnvAssignments(tokenizeShell(seg)); return { raw: seg, tokens, verb: tokens.length ? exeBasename(tokens[0]) : "", cd: parseCdCommand(tokens) }; }),
  })));
  return entry;
}

export const getAllNestedCommands = (command, maxDepth = 5) => collectExecutedCommands(command, maxDepth).commands;

export function normalizeShellPath(rawPath, cwd) {
  let c = String(rawPath || "").trim();
  const base = cwd || process.cwd();
  const pwd = c.match(/^(?:\$PWD|\$\{PWD\})(?=$|[\\/])/);
  if (pwd) c = base + c.slice(pwd[0].length);
  else if (c === "$HOME" || c === "${HOME}") c = os.homedir();
  if (process.platform === "win32") {
    const d = c.match(/^\/(?:cygdrive\/)?([a-zA-Z])(?=$|\/)/);
    if (d) c = `${d[1].toUpperCase()}:/${c.slice(d[0].length).replace(/^\/+/, "")}`;
  }
  return normalizeToolPath(c, base);
}

export function parseCdCommand(tokens) {
  if (!Array.isArray(tokens) || !tokens.length) return null;
  const v = exeBasename(tokens[0]);
  if (!CD_CMDS.has(v)) return null;
  const homeDef = v === "cd" || v === "chdir";
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (PS_CD_CMDS.has(v) && t.startsWith("-")) {
      const col = t.indexOf(":");
      const p = (col > 0 ? t.slice(0, col) : t).toLowerCase();
      if (PS_CD_PARAMS.has(p)) return { dir: col > 0 ? t.slice(col + 1) : tokens[i + 1] || "" };
      if (col < 0 && p === "-stackname") i++;
      continue;
    }
    if (t === "-" || (v === "pushd" && (t === "-n" || /^[+-]\d+$/.test(t)))) return { dir: "" };
    if (t === "--") return { dir: tokens[i + 1] || (homeDef ? "~" : "") };
    if (homeDef && t.toLowerCase() === "/d" && i + 1 < tokens.length) continue;
    if (!t.startsWith("-")) return { dir: t };
  }
  return { dir: homeDef ? "~" : "" };
}

export function normalizeCandidateTokenPath(raw) {
  const c = String(raw || "").trim().replace(/^["']|["']$/g, "");
  return !c || c === "-" || NULL_SINK_RE.test(c) || c.startsWith("&") ? "" : c;
}

export function extractShellRedirectTargets(segment) {
  if (!segment.includes(">")) return [];
  const targets = [];
  let [quote, esc] = [null, false];
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (esc) { esc = false; continue; }
    if (quote === "'") { if (ch === "'") quote = null; continue; }
    if (quote === '"') { if (ch === "\\") esc = true; else if (ch === '"') quote = null; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch !== ">") continue;
    let k = i + 1;
    if (segment[k] === ">" || segment[k] === "|") k++;
    if (segment[k] === "&") {
      if (segment[k + 1] !== undefined && /[0-9-]/.test(segment[k + 1])) { i = k + 1; continue; }
      k++;
    }
    while (k < segment.length && (segment[k] === " " || segment[k] === "\t")) k++;
    let [tok, tq] = ["", null];
    while (k < segment.length) {
      const c = segment[k];
      if (tq) {
        if (c === "\\" && tq === '"' && isEsc(segment[k + 1])) { tok += segment[k + 1]; k += 2; continue; }
        if (c === tq) { tq = null; k++; continue; }
        tok += c; k++; continue;
      }
      if (c === "'" || c === '"') { tq = c; k++; continue; }
      if (/[\s;|&<>()]/.test(c)) break;
      if (c === "\\" && isEsc(segment[k + 1])) { tok += segment[k + 1]; k += 2; continue; }
      tok += c; k++;
    }
    const clean = normalizeCandidateTokenPath(tok);
    if (clean) targets.push(clean);
    i = Math.max(i, k - 1);
  }
  return targets;
}
