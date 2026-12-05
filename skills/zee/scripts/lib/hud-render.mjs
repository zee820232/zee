/**
 * zee 零依赖 CLI HUD 纯函数渲染模块（v5.4.0）
 *
 * 供 `zee-tool.mjs list-runs --hud` 与 `doctor --repo --hud` 在 AGY / T3 / CLI 下
 * 输出与 Pi `/zee-hud status` 同构的紧凑仪表面板。
 * 宽度计算、单元状态分类、进度格数与预算截断线也供 Pi HUD（pi-extension/hud.ts 经 lib-bridge）复用。
 */

import { normalizeCutoffRatio, resolveDefaultMaxDelegates } from "./guard-core.mjs";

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
const UNIT_GLYPH = { done: "■", active: "▣", failed: "✗", skipped: "▫", pending: "□" };

/** 单元状态归为 done / active / failed / skipped / pending 五类，大小写不敏感，未知状态算 pending */
export function unitStatusKind(status) {
  const low = String(status || "pending").toLowerCase();
  if (UNIT_DONE.has(low)) return "done";
  if (UNIT_ACTIVE.has(low)) return "active";
  if (UNIT_FAILED.has(low)) return "failed";
  if (low === "skipped") return "skipped";
  return "pending";
}

export function unitGlyph(status) {
  return UNIT_GLYPH[unitStatusKind(status)];
}

/** 进度条实心格数，结果在 0..cells 之间 */
export function progressFilledCells(done, total, cells) {
  return total > 0 ? Math.round((Math.min(Math.max(0, done), total) / total) * cells) : 0;
}

function progressBar(done, total, cells = 10) {
  const filled = progressFilledCells(done, total, cells);
  return "▰".repeat(filled) + "▱".repeat(Math.max(0, cells - filled));
}

/** 派发上限与截断线：maxDelegates 缺省按 mode 取默认值，cutoffRatio 统一由 normalizeCutoffRatio 限制在 0.5..0.95，缺省 0.7 */
export function deriveDelegateBudget(st) {
  const budget = st && typeof st.budget === "object" && st.budget ? st.budget : {};
  const maxDelegates = Math.max(1, Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(String(st?.mode || "")));
  const cutoffRatio = normalizeCutoffRatio(budget.cutoffRatio);
  return { maxDelegates, cutoffAt: Math.max(1, Math.ceil(maxDelegates * cutoffRatio)) };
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
    const done = units.filter((u) => unitStatusKind(u.status) === "done").length;
    const failed = units.filter((u) => unitStatusKind(u.status) === "failed").length;
    const glyphs = units.length <= 24 ? units.map((u) => unitGlyph(u.status)).join("") : progressBar(done, units.length, 16);
    const activeUnit =
      units.find((u) => unitStatusKind(u.status) === "active") ||
      units.find((u) => !["done", "failed"].includes(unitStatusKind(u.status)));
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
  const { maxDelegates, cutoffAt } = deriveDelegateBudget(state);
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
