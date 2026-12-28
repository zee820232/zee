import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { checkFeedback, MAX_SOURCE_BYTES, supportedSource } from "./syntax.mjs";

export const MAX_FILES = 32, MAX_BYTES = 2 * 1024 * 1024;
export const digest = (text) => crypto.createHash("sha256").update(text).digest("hex");
export const writerRole = (role) => /^(?:coder|ui|workhorse)(?:\.|$)/i.test(String(role || "coder").trim());

// 只接收仓内普通文件。拒绝 ADS、设备名、可跳出仓库的链接和常见凭据文件。
export function projectPath(raw) {
  if (typeof raw !== "string" || raw.length > 512 || /[:*?"<>|\x00-\x1f\x7f\u2028\u2029]/.test(raw)) return "";
  const name = raw.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  if (name.split("/").some(x => !x || /[ .]$|^(?:\.git|\.ssh|\.aws|\.env|\.npmrc|\.netrc|credentials?|secrets?|id_rsa|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(x))) return "";
  return /\.(?:pem|pfx|key|crt|jks)$/i.test(name) ? "" : name;
}

export function readProjectSource(root, file, { singleLink = false } = {}) {
  if (!root || !file || projectPath(file) !== file) return { reason: "unsafe_path" };
  try {
    let full = path.resolve(root);
    for (const part of file.split("/")) {
      full = path.join(full, part);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) return { reason: "symlink" };
      if (stat.isFile() && stat.size > MAX_SOURCE_BYTES) return { reason: "size_or_encoding" };
      if (!stat.isFile() && !stat.isDirectory()) return { reason: "not_regular" };
    }
    if (!fs.statSync(full).isFile()) return { reason: "not_regular" };
    const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > MAX_SOURCE_BYTES) return { reason: "size_or_encoding" };
      if (singleLink && st.nlink !== 1) return { reason: "hardlink" };
      const buf = Buffer.alloc(st.size);
      if (fs.readSync(fd, buf) !== st.size || fs.fstatSync(fd).size !== st.size) return { reason: "file_changed" };
      const text = buf.toString("utf8");
      return /[\0\uFFFD]/.test(text) ? { reason: "size_or_encoding" } : { text };
    } finally { fs.closeSync(fd); }
  } catch (e) { return { reason: e.code === "ENOENT" ? "missing" : "unreadable" }; }
}

// 回传正文或求值前额外排除有多个名称的文件。普通静态解析仍可检查硬链接。
export const readFeedbackSource = (root, file) => readProjectSource(root, file, { singleLink: true });

function packageType(file, read) {
  if (!/\.[jt]s$/i.test(file)) return "auto";
  let dir = path.posix.dirname(file);
  for (;;) {
    const found = read(path.posix.join(dir, "package.json"));
    if (found.text !== undefined) {
      try {
        const { type } = JSON.parse(found.text.replace(/^\uFEFF/, ""));
        return ["commonjs", "module"].includes(type) ? type : "auto";
      } catch { return "unknown"; }
    }
    if (found.reason !== "missing") return "unknown";
    if (dir === ".") return "auto";
    dir = path.posix.dirname(dir);
  }
}

// 一个批次共享一次解析进程。代码仅作为 JSON 数据走 stdin，隔离 NODE_OPTIONS 与项目 preload。
const parser = [
  "import fs from 'node:fs';",
  "import {checkSource} from " + JSON.stringify(new URL("./syntax.mjs", import.meta.url).href) + ";",
  "const rows = JSON.parse(fs.readFileSync(0, 'utf8'));",
  "process.stdout.write(JSON.stringify(rows.map(row => checkSource(...row))));",
].join("\n");
const parserEnv = () => process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {};
function firstErrorLine([file, source, type]) {
  if (!/\.[cm]?js$/i.test(file)) return;
  const mode = /\.cjs$/i.test(file) || type === "commonjs" ? "commonjs" : "module";
  const r = spawnSync(process.execPath, ["--no-warnings", "--check", "--input-type=" + mode], {
    input: source, encoding: "utf8", windowsHide: true, timeout: 2500, env: parserEnv(),
  });
  return r.status === 1 ? Number(/^\[stdin\]:(\d+)/.exec(r.stderr)?.[1]) || undefined : undefined;
}

function analyze(rows) {
  if (!rows.length) return [];
  try {
    const r = spawnSync(process.execPath, ["--no-warnings", "--experimental-vm-modules", "--input-type=module", "-e", parser], {
      input: JSON.stringify(rows), encoding: "utf8", windowsHide: true, timeout: 4000,
      env: parserEnv(),
    });
    if (r.status === 0 && !r.error) {
      const result = JSON.parse(r.stdout);
      if (result.length === rows.length) {
        // 仅对首个失败的 JS 稿件补一次原生行号，其余不给出猜测位置。
        const i = result.findIndex(x => x.status === "FAIL");
        if (i >= 0) result[i].line = firstErrorLine(rows[i]) ?? result[i].line;
        return result;
      }
    }
  } catch {}
  return rows.map(() => ({ status: "UNVERIFIED", reason: "parser_unavailable" }));
}

function inspect(files, read) {
  const rows = [], skipped = [], issues = [], seen = new Set();
  let bytes = 0, checked = 0;
  for (const raw of files) {
    const file = projectPath(raw);
    if (seen.has(file)) continue;
    if (seen.size >= MAX_FILES) { skipped.push({ reason: "file_limit" }); break; }
    seen.add(file);
    if (!file) { skipped.push({ reason: "unsafe_path" }); continue; }
    if (!supportedSource(file)) { skipped.push({ file, reason: "unsupported_format" }); continue; }
    const { text, reason } = read(file);
    if (reason) { skipped.push({ file, reason }); continue; }
    if ((bytes += Buffer.byteLength(text)) > MAX_BYTES) { skipped.push({ file, reason: "byte_limit" }); break; }
    const type = packageType(file, read);
    if (type === "unknown") { skipped.push({ file, reason: "package_type" }); continue; }
    rows.push([file, text, type]);
  }
  analyze(rows).forEach((r, i) => {
    const file = rows[i][0];
    if (r.status === "UNVERIFIED") { skipped.push({ file, reason: r.reason }); return; }
    checked++;
    if (r.status === "FAIL") issues.push({ file, line: r.line, message: r.message });
  });
  const status = issues.length ? "FAIL" : !checked || skipped.length ? "UNVERIFIED" : "PASS";
  return { ok: status === "PASS", status, checked, issues, skipped };
}

export function quickCheck(root, files, watch) {
  return inspect(files, file => {
    const result = readProjectSource(root, file);
    watch?.set(file, result.reason || digest(result.text));
    return result;
  });
}

export function afterWrite(root, raw) {
  if (!raw || !supportedSource(raw)) return "";
  const file = path.isAbsolute(raw) ? path.relative(root, raw) : raw;
  const result = quickCheck(root, [file]);
  const issue = result.issues[0];
  if (issue) return checkFeedback(issue.file, { ...issue, status: "FAIL" });
  return result.ok ? "" : "草稿已保存。静态快检未核实（" + result.skipped[0]?.reason + "），请走项目验收。";
}

// 从索引中的 blob 读取。避免 git show 过滤器、外部 diff、自动联网和工作区未暂存的修补。
export function checkStaged(root) {
  const git = (...args) => {
    const r = spawnSync("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      windowsHide: true, encoding: "utf8", timeout: 5000, maxBuffer: 4 * 1024 * 1024,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    if (r.status || r.error || r.signal) throw new Error("index_unavailable");
    return r.stdout;
  };
  try {
    const diff = () => git("diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--diff-filter=ACMUT", "--name-only", "-z");
    const index = () => git("ls-files", "--stage", "-z");
    const listing = index(), names = diff();
    const entries = new Map();
    for (const entry of listing.split("\0").filter(Boolean)) {
      const m = /^(\d+) ([a-f\d]+) (\d)\t([\s\S]+)$/.exec(entry);
      if (!m) throw new Error("invalid_index");
      entries.set(m[4], m[3] !== "0" ? { reason: "conflict" } : /^100(?:644|755)$/.test(m[1]) ? { sha: m[2] } : { reason: "not_regular" });
    }
    const cache = new Map();
    const result = inspect(names.split("\0").filter(Boolean), (file) => {
      const entry = entries.get(file);
      if (!entry?.sha) return { reason: entry?.reason || "missing" };
      if (!cache.has(entry.sha)) cache.set(entry.sha, git("cat-file", "blob", entry.sha));
      return { text: cache.get(entry.sha) };
    });
    if (listing !== index() || names !== diff()) throw new Error("index_changed");
    return result;
  } catch {
    return { ok: false, status: "UNVERIFIED", checked: 0, issues: [], skipped: [{ reason: "index_unavailable" }] };
  }
}
