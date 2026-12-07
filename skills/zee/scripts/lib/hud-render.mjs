import { normalizeCutoffRatio, resolveDefaultMaxDelegates } from "./guard-core.mjs";

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const UNIT_KIND = { done: "done", completed: "done", passed: "done", in_progress: "active", running: "active", active: "active", failed: "failed", blocked: "failed", error: "failed", skipped: "skipped" };
const UNIT_GLYPH = { done: "■", active: "▣", failed: "✗", skipped: "▫", pending: "□" };

function cpWidth(cp) {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0) || (cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  return (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x20000 && cp <= 0x3fffd) ? 2 : 1;
}

export function cliTextWidth(text) {
  let w = 0;
  for (const ch of String(text ?? "").replace(ANSI_RE, "")) w += cpWidth(ch.codePointAt(0) ?? 0);
  return w;
}

export function cliClipText(text, max) {
  const s = String(text ?? "");
  if (max <= 0) return "";
  if (cliTextWidth(s) <= max) return s;
  let [out, w] = ["", 0];
  for (const ch of s) {
    const cw = cpWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > max - 1) break;
    out += ch; w += cw;
  }
  return `${out}…`;
}

export const unitStatusKind = (status) => UNIT_KIND[String(status || "pending").toLowerCase()] || "pending";
export const unitGlyph = (status) => UNIT_GLYPH[unitStatusKind(status)];
export const progressFilledCells = (done, total, cells) => (total > 0 ? Math.round((Math.min(Math.max(0, done), total) / total) * cells) : 0);
const progressBar = (done, total, cells = 10) => { const f = progressFilledCells(done, total, cells); return "▰".repeat(f) + "▱".repeat(Math.max(0, cells - f)); };

export function deriveDelegateBudget(st) {
  const b = st && typeof st.budget === "object" && st.budget ? st.budget : {};
  const maxDelegates = Math.max(1, Number(b.maxDelegates ?? b.maxSubagents) || resolveDefaultMaxDelegates(String(st?.mode || "")));
  return { maxDelegates, cutoffAt: Math.max(1, Math.ceil(maxDelegates * normalizeCutoffRatio(b.cutoffRatio))) };
}

export function renderCliHudSnapshot({ state = null, decisions = [], events = [], maxWidth = 88 } = {}) {
  const [W, lines] = [Math.max(36, Math.floor(Number(maxWidth) || 88)), []];
  const row = (c) => lines.push(`│ ${cliClipText(c, W - 2)}`);
  const top = (l, r) => lines.push(cliClipText(`${l} ${"─".repeat(Math.max(1, W - cliTextWidth(l) - cliTextWidth(r) - 1))}${r}`, W));

  if (!state || typeof state !== "object") {
    top("╭─ ZEE HUD", " 无活动运行 ─");
    row("空闲：当前仓库暂无活动运行总线");
    lines.push(`╰${"─".repeat(W - 1)}`);
    return lines;
  }

  top(`╭─ ZEE HUD · ${state.mode || "standard"}`, ` ${state.slug || "unknown"} · ${state.status || "unknown"} ─`);
  const units = Array.isArray(state.units) ? state.units.filter((u) => u && typeof u === "object") : [];
  if (units.length > 0) {
    const [done, failed] = [units.filter((u) => unitStatusKind(u.status) === "done").length, units.filter((u) => unitStatusKind(u.status) === "failed").length];
    const glyphs = units.length <= 24 ? units.map((u) => unitGlyph(u.status)).join("") : progressBar(done, units.length, 16);
    const act = units.find((u) => unitStatusKind(u.status) === "active") || units.find((u) => !["done", "failed"].includes(unitStatusKind(u.status)));
    row(`单元 ${glyphs} ${done}/${units.length}${failed > 0 ? ` ✗${failed}` : ""}${act ? `  ▸ ${act.id}${act.title ? ` ${act.title}` : ""}` : done === units.length ? "  全部完成" : ""}`);
  } else row("单元 0/0 · 尚未拆解执行单元");

  const [ready, cols] = [Array.isArray(state.readyParallelBatch) ? state.readyParallelBatch : [], Array.isArray(state.laneCollisions) ? state.laneCollisions : []];
  if (state.allRemainingBlocked) row("调度 ⚠ ALL_REMAINING_BLOCKED · 剩余未完成单元均受阻塞，请排查阻塞原因");
  else if (ready.length > 0 || cols.length > 0) row(`${ready.length > 0 ? `就绪 ▸ 并行批次 [${ready.join(", ")}]` : "就绪 · 暂无可并行就绪单元"}${cols.length > 0 ? ` · ⚠ 文件碰撞 ${cols.length} 处` : ""}`);

  const [b, disp, { maxDelegates, cutoffAt }] = [state.budget && typeof state.budget === "object" ? state.budget : {}, Number(state.delegatesDispatched) || 0, deriveDelegateBudget(state)];
  const [cost, maxCost] = [Number(state.usage?.costUsd ?? state.usage?.cost ?? 0) || 0, Number(b.maxCostUsd) > 0 ? Number(b.maxCostUsd) : null];
  let bLine = `预算 ${progressBar(disp, maxDelegates, 10)} 派发 ${disp}/${maxDelegates} (截断 ${cutoffAt})`;
  if (cost > 0 || maxCost !== null) bLine += maxCost !== null ? ` · $${cost.toFixed(4)}/$${maxCost.toFixed(2)}` : ` · $${cost.toFixed(4)}`;
  if (disp >= maxDelegates) bLine += " · 已耗尽"; else if (disp >= cutoffAt) bLine += " · 达警戒线";
  if (state.stopReason) bLine += ` · stop=${state.stopReason}`; else if (state.resumeNext && state.resumeNext !== "none") bLine += ` · 接棒→${state.resumeNext}`;
  row(bLine);

  const dec = Array.isArray(decisions) && decisions.length > 0 ? decisions[decisions.length - 1] : null;
  if (dec) row(`决策 ${dec.unit || "-"}·${dec.phase || "-"} ${dec.decision || ""}${dec.result && dec.result !== "-" ? ` → ${dec.result}` : ""}`);
  const evt = Array.isArray(events) && events.length > 0 ? events[events.length - 1] : null;
  if (evt) {
    const detail = [evt.role ? `role=${evt.role}` : "", evt.status ? `status=${evt.status}` : "", evt.stopReason || evt.reason || ""].filter(Boolean).join(" ");
    row(`事件 ${evt.type || evt.event || "event"}${detail ? ` · ${detail}` : ""}`);
  }
  lines.push(`╰${"─".repeat(W - 1)}`);
  return lines;
}
