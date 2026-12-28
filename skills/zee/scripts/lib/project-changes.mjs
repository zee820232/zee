import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { credentialPattern } from "./examples.mjs";
import { projectPath, readFeedbackSource } from "./quick-check.mjs";
import { createReadHistory, readChanges } from "./read-feedback.mjs";
import { MAX_SOURCE_BYTES } from "./syntax.mjs";
import { redactSensitiveText } from "./repo-utils.mjs";

const unavailable = reason => ({ ok: false, status: "UNVERIFIED", reason });

// 只取 HEAD 中点名的普通文件，不执行 diff、文本转换、工作区过滤器或按需联网。
function baseline(root, file) {
  const git = (...args) => {
    const child = spawnSync("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-C", root, ...args], {
      timeout: 3000, maxBuffer: MAX_SOURCE_BYTES + 2048, windowsHide: true, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    if (child.status !== 0 || child.error) throw new Error("git_unavailable");
    return child.stdout;
  };
  const listing = git("ls-tree", "-z", "HEAD", "--", file);
  if (!listing) return { text: "", missing: true };
  const m = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(listing);
  if (!m || file !== m[2]) throw new Error("not_regular");
  if (!(Number(git("cat-file", "-s", m[1])) <= MAX_SOURCE_BYTES)) throw new Error("size_or_encoding");
  return { text: git("cat-file", "blob", m[1]), missing: false };
}

export function projectChanges(root, raw, options) {
  let file = projectPath(raw);
  if (!file) return unavailable("unsafe_path");
  const now = readFeedbackSource(root, file);
  if (now.reason && now.reason !== "missing") return unavailable(now.reason);
  let old;
  try {
    if (!now.reason && process.platform === "win32") {
      const physical = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(path.join(root, file))).replace(/\\/g, "/");
      if (physical.toLowerCase() !== file.toLowerCase() || projectPath(physical) !== physical) return unavailable("ambiguous_path");
      file = physical;
    }
    old = baseline(root, file);
  }
  catch (e) { return unavailable(["not_regular", "size_or_encoding", "git_unavailable"].includes(e.message) ? e.message : "unreadable"); }
  if (old.missing && now.reason) return unavailable("missing");
  const result = readChanges(old.text, now.text ?? "", options);
  if (!result.ok) return result;
  // 分页和 context=0 也不能把赋值符号和下一行的敏感值拆开。
  if (result.ranges.length && (credentialPattern.test(now.text) || redactSensitiveText(now.text) !== now.text)) {
    return unavailable("sensitive_range");
  }
  return { ...result, file, change: now.reason ? "deleted" : old.missing ? "added" : result.changed ? "modified" : "unchanged",
    changed: Boolean(now.reason || old.missing || result.changed) };
}

export function relativeFile(root, raw) {
  return typeof raw === "string" && raw ? projectPath(path.isAbsolute(raw) ? path.relative(root, raw) : raw) : "";
}

export function rangeHint(before, after) {
  const result = readChanges(before, after, { context: 0 });
  if (!result.ok || !result.ranges.length) return "";
  const { start, end } = result.ranges[0];
  const label = result.ranges.slice(0, 4).map(r => r.start === r.end ? String(r.start) : r.start + "–" + r.end).join("、");
  const next = result.ranges.length > 4 || result.nextLine ? " 等" : "";
  return "改动附近第 " + label + next + " 行。先用 read offset=" + Math.max(1, start - 2) + " limit=" + (end - start + 5) + " 核对。";
}

// 每个守卫只跟踪当前会话。读取直接使用实际回执，不再打开一次文件。
// 只为仍在执行的写工具短暂保存改前内容，失败、切换或压缩后立即丢弃。
export function createWorkerFeedback() {
  const history = createReadHistory(), pending = new Map();
  let active = "";
  function reset() {
    history.clear();
    pending.clear();
    active = "";
  }
  function select(ctx) {
    const root = ctx.cwd || process.cwd();
    const key = root + "\0" + (ctx.sessionManager?.getSessionId?.() || "");
    if (active !== key) { reset(); active = key; }
    return root;
  }
  function beforeWrite(event, ctx) {
    const root = select(ctx), file = relativeFile(root, event.input?.path);
    if (!file || !event.toolCallId || pending.size >= 4) return;
    const previous = readFeedbackSource(root, file);
    if (previous.text !== undefined) pending.set(event.toolCallId, { file, text: previous.text });
  }
  function result(event, ctx) {
    const root = select(ctx), file = relativeFile(root, event.input?.path);
    const prior = pending.get(event.toolCallId);
    pending.delete(event.toolCallId);
    if (!file || event.isError) return "";
    if (event.toolName === "read") {
      const block = event.content?.[0], offset = event.input?.offset ?? 1;
      if (block?.type !== "text" || typeof block.text !== "string" || !block.text ||
        event.details?.truncation?.firstLineExceedsLimit || !Number.isSafeInteger(offset) || offset < 1) return "";
      const body = block.text.replace(/\r\n?/g, "\n").replace(/\n\n\[(?:Showing lines \d+-\d+ of \d+.*|\d+ more lines in file\.) Use offset=\d+ to continue\.\]$/, "");
      const lines = body ? body.replace(/\n$/, "").split("\n") : [];
      return history.observe(lines.map((text, i) => ({ file, line: offset + i, text }))).hint;
    }
    if (prior?.file !== file) return "";
    const { text } = readFeedbackSource(root, file);
    return text === undefined ? "" : rangeHint(prior.text, text);
  }
  return { reset, beforeWrite, result };
}
