import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// 只认宿主返回的启动错误。进程真的退出过（包括测试失败）时，不能再靠输出文本免掉失败次数。
const LAUNCH_ERROR = /^(?:Failed to create unified exec process:\s*)?(?:app runtime provisioning service is unavailable(?:; refusing helper fallback)?|windows sandbox: (?:setup refresh|CreateProcess\w*) failed\b.*|spawn (?:.*[/\\])?(?:pwsh|powershell|cmd|bash|sh)(?:\.exe)? (?:ENOENT|EACCES|EPERM))\s*$/i;
const SHELL_TOOLS = new Set(["bash", "shell", "exec_command", "run_command", "powershell"]);
const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "multi_edit"]);

export function createExecutionTrace() {
  const pending = new Set();
  let commands = 0, succeeded = 0, launchFailures = 0, unknown = 0, changed = false, lastLaunchFailed = false, lastExit = null;
  function command(exit, text, failed) {
    lastExit = null;
    if (Number.isInteger(exit) && exit >= 0) {
      lastExit = exit;
      commands++;
      if (exit === 0) succeeded++;
      lastLaunchFailed = false;
    } else if (failed && LAUNCH_ERROR.test(String(text || "").trim())) {
      launchFailures++;
      lastLaunchFailed = true;
    } else unknown++;
  }
  function observe(event) {
    if (event.type === "item.started" || event.type === "item.completed") {
      const item = event.item;
      if (item?.type === "file_change") changed = true;
      if (item?.type !== "command_execution") return;
      if (event.type === "item.started") { pending.add(item.id); return; }
      pending.delete(item.id);
      command(item.exit_code, item.aggregated_output, item.status === "failed");
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      const tool = String(event.toolName || "").toLowerCase();
      if (WRITE_TOOLS.has(tool)) changed = true;
      if (!SHELL_TOOLS.has(tool)) return;
      if (event.type === "tool_execution_start") { pending.add(event.toolCallId); return; }
      pending.delete(event.toolCallId);
      const r = event.result;
      const text = typeof r === "string" ? r : r?.content?.[0]?.text ?? r?.message;
      const code = [r?.details?.exitCode, r?.exitCode, event.exitCode].find((v) => v !== undefined);
      const failed = event.isError === true;
      // Pi 正常可能只给 isError。明确缺失或互相冲突的结果不能当作成功探测。
      if (code === undefined && typeof event.isError === "boolean") {
        command(!failed ? 0 : LAUNCH_ERROR.test(String(text || "").trim()) ? null : 1, text, failed);
      } else if (Number.isInteger(code) && code >= 0 && typeof event.isError === "boolean" && failed !== (code !== 0)) {
        unknown++;
      } else command(code, text, failed);
    }
  }
  function summary() {
    const uncertain = unknown + pending.size;
    const reason = uncertain || (lastLaunchFailed && (commands || changed)) ? "execution_uncertain"
      : lastLaunchFailed ? "environment_blocked" : null;
    return { commands, succeeded, launchFailures, uncertain, changed, lastExit, reason };
  }
  return { observe, summary };
}

export function summarizeExecution(events) {
  if (!Array.isArray(events) || !events.length) throw new Error("需要单次尝试的非空执行事件数组");
  const trace = createExecutionTrace();
  let threads = 0, host = null;
  for (const event of events) {
    if (typeof event?.type !== "string" || !event.type) throw new Error("执行事件缺少 type");
    if (event.type === "thread.started" && ++threads > 1) throw new Error("不能混用多个会话的执行事件");
    const source = /^(thread|item|turn)\./.test(event.type) ? "codex" : /^tool_execution_/.test(event.type) ? "pi" : null;
    if (source && host && host !== source) throw new Error("不能混用不同宿主的执行事件");
    if (source) host = source;
    trace.observe(event);
  }
  return trace.summary();
}

export function unitDispatchBlock(state, unitId) {
  if (!unitId || !Array.isArray(state?.units)) return null;
  const unit = state.units.find((u) => String(u?.id) === unitId);
  return String(unit?.status).toLowerCase() === "blocked" ? (unit.blockedReason || "blocked") : null;
}

// 必须由目标执行器自身启动。写入探测仅针对显式选择的工作目录，不改已有文件。
export function probeExecution(root, mode) {
  fs.readdirSync(root);
  if (mode === "write") {
    const nonce = crypto.randomUUID();
    const file = path.join(root, ".zee-probe-" + nonce);
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      try { fs.writeFileSync(fd, nonce); } finally { fs.closeSync(fd); }
      if (fs.readFileSync(file, "utf8") !== nonce) throw new Error("写入探测回读不一致");
    } finally { fs.unlinkSync(file); }
  }
  return { ok: true, probe: mode };
}
