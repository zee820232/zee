/**
 * zee 零依赖 CLI HUD 纯函数渲染模块（v5.4.0）
 *
 * 供 `zee-tool.mjs list-runs --hud` 与 `doctor --repo --hud` 在 AGY / T3 / CLI 下
 * 输出与 Pi `/zee-hud status` 同构的紧凑仪表面板。
 */

import { resolveDefaultMaxDelegates } from "./guard-core.mjs";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function codePointWidth(cp) {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function cliTextWidth(text) {
  let w = 0;
  for (const ch of String(text ?? "").replace(ANSI_RE, "")) {
    w += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return w;
}

export function cliClipText(text, max) {
  const s = String(text ?? "");
  if (max <= 0) return "";
  if (cliTextWidth(s) <= max) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

const UNIT_DONE = new Set(["done", "completed", "passed"]);
const UNIT_ACTIVE = new Set(["in_progress", "running", "active"]);
const UNIT_FAILED = new Set(["failed", "blocked", "error"]);

function unitGlyph(status) {
  const low = String(status || "pending").toLowerCase();
  if (UNIT_DONE.has(low)) return "■";
  if (UNIT_ACTIVE.has(low)) return "▣";
  if (UNIT_FAILED.has(low)) return "✗";
  if (low === "skipped") return "▫";
  return "□";
}

function progressBar(done, total, cells = 10) {
  const filled = total > 0 ? Math.round((Math.min(Math.max(0, done), total) / total) * cells) : 0;
  return "▰".repeat(filled) + "▱".repeat(Math.max(0, cells - filled));
}

export function renderCliHudSnapshot({ state = null, decisions = [], events = [], maxWidth = 88 } = {}) {
  const W = Math.max(36, Math.floor(Number(maxWidth) || 88));
  const inner = W - 2;
  const lines = [];
  const row = (content) => lines.push(`│ ${cliClipText(content, inner)}`);

  if (!state || typeof state !== "object") {
    const left = "╭─ ZEE HUD";
    const right = " 无活动运行 ─";
    const gap = Math.max(1, W - cliTextWidth(left) - cliTextWidth(right) - 1);
    lines.push(cliClipText(`${left} ${"─".repeat(gap)}${right}`, W));
    row("空闲：当前仓库暂无活动运行总线");
    lines.push(`╰${"─".repeat(Math.max(1, W - 1))}`);
    return lines;
  }

  const slug = String(state.slug || "unknown");
  const mode = String(state.mode || "standard");
  const status = String(state.status || "unknown");
  const left = `╭─ ZEE HUD · ${mode}`;
  const right = ` ${slug} · ${status} ─`;
  const gap = Math.max(1, W - cliTextWidth(left) - cliTextWidth(right) - 1);
  lines.push(cliClipText(`${left} ${"─".repeat(gap)}${right}`, W));

  const units = Array.isArray(state.units) ? state.units.filter((u) => u && typeof u === "object") : [];
  if (units.length > 0) {
    const done = units.filter((u) => UNIT_DONE.has(String(u.status || "").toLowerCase())).length;
    const failed = units.filter((u) => UNIT_FAILED.has(String(u.status || "").toLowerCase())).length;
    const glyphs = units.length <= 24 ? units.map((u) => unitGlyph(u.status)).join("") : progressBar(done, units.length, 16);
    const activeUnit =
      units.find((u) => UNIT_ACTIVE.has(String(u.status || "").toLowerCase())) ||
      units.find((u) => !UNIT_DONE.has(String(u.status || "").toLowerCase()) && !UNIT_FAILED.has(String(u.status || "").toLowerCase()));
    let unitLine = `单元 ${glyphs} ${done}/${units.length}`;
    if (failed > 0) unitLine += ` ✗${failed}`;
    if (activeUnit) unitLine += `  ▸ ${activeUnit.id}${activeUnit.title ? ` ${activeUnit.title}` : ""}`;
    else if (done === units.length) unitLine += "  全部完成";
    row(unitLine);
  } else {
    row("单元 0/0 · 尚未拆解执行单元");
  }

  const readyBatch = Array.isArray(state.readyParallelBatch) ? state.readyParallelBatch : [];
  const allBlocked = Boolean(state.allRemainingBlocked);
  const collisions = Array.isArray(state.laneCollisions) ? state.laneCollisions : [];
  if (allBlocked) {
    row("调度 ⚠ ALL_REMAINING_BLOCKED · 剩余未完成单元均受阻塞，请排查阻塞原因");
  } else if (readyBatch.length > 0 || collisions.length > 0) {
    let schedLine = readyBatch.length > 0 ? `就绪 ▸ 并行批次 [${readyBatch.join(", ")}]` : "就绪 · 暂无可并行就绪单元";
    if (collisions.length > 0) schedLine += ` · ⚠ 文件碰撞 ${collisions.length} 处`;
    row(schedLine);
  }

  const budget = state.budget && typeof state.budget === "object" ? state.budget : {};
  const dispatched = Number(state.delegatesDispatched) || 0;
  const maxDelegates = Math.max(1, Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(mode));
  const cutoffRatio = Math.min(0.95, Math.max(0.5, Number(budget.cutoffRatio) || 0.7));
  const cutoffAt = Math.max(1, Math.ceil(maxDelegates * cutoffRatio));
  const costUsd = Number(state.usage?.costUsd ?? state.usage?.cost ?? 0) || 0;
  const maxCostUsd = Number(budget.maxCostUsd) > 0 ? Number(budget.maxCostUsd) : null;
  let budgetLine = `预算 ${progressBar(dispatched, maxDelegates, 10)} 派发 ${dispatched}/${maxDelegates} (截断 ${cutoffAt})`;
  if (costUsd > 0 || maxCostUsd !== null) {
    budgetLine += maxCostUsd !== null ? ` · $${costUsd.toFixed(4)}/$${maxCostUsd.toFixed(2)}` : ` · $${costUsd.toFixed(4)}`;
  }
  if (dispatched >= maxDelegates) budgetLine += " · 已耗尽";
  else if (dispatched >= cutoffAt) budgetLine += " · 达警戒线";
  if (state.stopReason) budgetLine += ` · stop=${state.stopReason}`;
  else if (state.resumeNext && state.resumeNext !== "none") budgetLine += ` · 接棒→${state.resumeNext}`;
  row(budgetLine);

  const lastDec = Array.isArray(decisions) && decisions.length > 0 ? decisions[decisions.length - 1] : null;
  if (lastDec) {
    const unitTag = `${lastDec.unit || "-"}·${lastDec.phase || "-"}`;
    const resSuffix = lastDec.result && lastDec.result !== "-" ? ` → ${lastDec.result}` : "";
    row(`决策 ${unitTag} ${lastDec.decision || ""}${resSuffix}`);
  }

  const lastEvt = Array.isArray(events) && events.length > 0 ? events[events.length - 1] : null;
  if (lastEvt) {
    const evtType = lastEvt.type || lastEvt.event || "event";
    const detail = [lastEvt.role ? `role=${lastEvt.role}` : "", lastEvt.status ? `status=${lastEvt.status}` : "", lastEvt.stopReason || lastEvt.reason || ""]
      .filter(Boolean)
      .join(" ");
    row(`事件 ${evtType}${detail ? ` · ${detail}` : ""}`);
  }

  lines.push(`╰${"─".repeat(Math.max(1, W - 1))}`);
  return lines;
}
