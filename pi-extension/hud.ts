/**
 * zee HUD 纯渲染层：把「路由模式 / 写锁 / 运行总线 state.json / decisions.tsv / 本会话子代理实时事件」
 * 合成为编辑器上方的多行仪表面板。本文件不依赖 Pi 运行时，便于单测与跨宿主复用。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveDefaultMaxDelegates } from "../skills/zee/scripts/lib/guard-core.mjs";

export type HudMode = "auto" | "on" | "off";

export type HudSubagentStatus =
	| "running"
	| "completed"
	| "failed"
	| "timeout"
	| "idle_timeout"
	| "stagnancy_loop"
	| "aborted";

export interface HudSubagent {
	id: string;
	role: string;
	label: string;
	unit?: string;
	model?: string;
	thinkingLevel?: string;
	status: HudSubagentStatus;
	startedAt: number;
	endedAt?: number;
	turns: number;
	cost: number;
	lastAction?: string;
	inFlight?: { name: string; detail?: string; since: number };
	thinkingSince?: number;
	branch?: string;
}

export interface HudUnit {
	id: string;
	title?: string;
	role?: string;
	wave?: string | number;
	status: string;
}

export interface HudDecision {
	ts: string;
	unit: string;
	phase: string;
	decision: string;
	result: string;
}

export interface HudRun {
	slug: string;
	status: string;
	mode?: string;
	createdAtMs?: number;
	units: HudUnit[];
	delegatesDispatched: number;
	abortedDelegates: number;
	maxDelegates: number;
	cutoffAt: number;
	resumeNext?: string | null;
	lastDecision?: HudDecision | null;
	readyParallelBatch?: string[];
	allRemainingBlocked?: boolean;
	costUsd?: number;
	usage?: { costUsd?: number; totalTokens?: number };
}

export interface HudModel {
	routingMode: string;
	writeGate: string;
	nightWarning: boolean;
	run: HudRun | null;
	subagents: HudSubagent[];
	now: number;
}

export interface HudTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

export const PLAIN_HUD_THEME: HudTheme = { fg: (_c, t) => t, bold: (t) => t };

/** 已结束子代理在 HUD 上的保留时长与条数（之后自动淡出，auto 模式随之收起） */
export const HUD_FINISHED_RETENTION_MS = 10 * 60 * 1000;
export const HUD_MAX_RUNNING_ROWS = 4;
export const HUD_MAX_FINISHED_ROWS = 3;

// ---------- 宽度计算（CJK 双宽，ANSI 零宽） ----------

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function codePointWidth(cp: number): number {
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
	)
		return 2;
	return 1;
}

export function textWidth(text: string): number {
	let w = 0;
	for (const ch of text.replace(ANSI_RE, "")) w += codePointWidth(ch.codePointAt(0) ?? 0);
	return w;
}

/** 按可见宽度截断纯文本，超出时以 … 收尾 */
export function clipText(text: string, max: number): string {
	if (max <= 0) return "";
	if (textWidth(text) <= max) return text;
	let out = "";
	let w = 0;
	for (const ch of text) {
		const cw = codePointWidth(ch.codePointAt(0) ?? 0);
		if (w + cw > max - 1) break;
		out += ch;
		w += cw;
	}
	return `${out}…`;
}

function padText(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - textWidth(text)));
}

type Seg = { text: string; color?: string; bold?: boolean };
const seg = (text: string, color?: string, bold = false): Seg => ({ text, color, bold });

/** 先按纯文本宽度裁剪片段，再上色，避免截断落在 ANSI 序列中间 */
function fitSegments(segs: Seg[], width: number, theme: HudTheme): string {
	let remaining = width;
	let out = "";
	for (const s of segs) {
		if (remaining <= 0 || !s.text) continue;
		const w = textWidth(s.text);
		const text = w <= remaining ? s.text : clipText(s.text, remaining);
		remaining -= textWidth(text);
		let styled = s.bold ? theme.bold(text) : text;
		if (s.color) styled = theme.fg(s.color, styled);
		out += styled;
		if (w > textWidth(text)) break;
	}
	return out;
}

// ---------- 格式化工具 ----------

export function formatDuration(ms: number): string {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const m = Math.floor(sec / 60);
	if (m < 60) return `${m}m${String(sec % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

function shortModel(model?: string): string {
	if (!model) return "default";
	const tail = model.split("/").pop() || model;
	return tail.replace(/-\d{8}$/, "");
}

const WORKER_PREAMBLE_RE = /^(?:\[zee-worker\]|#|---|```|You are already running as a delegate)/i;
const LABEL_KEY_RE = /^(?:[-*]\s*)?(?:\*\*)?(?:目标|任务|Goal|Task|Objective)(?:\*\*)?\s*[:：]\s*(.+)$/i;

/** 从委派提示词中提炼一行任务摘要：优先「目标/任务:」行，否则取首个非契约前导行 */
export function summarizeSubagentTask(task: string): string {
	const lines = String(task || "")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	let picked = "";
	for (const line of lines) {
		const m = line.match(LABEL_KEY_RE);
		if (m?.[1]?.trim()) {
			picked = m[1];
			break;
		}
	}
	if (!picked) picked = lines.find((l) => !WORKER_PREAMBLE_RE.test(l)) || lines.find((l) => !/^\[zee-worker\]$/i.test(l)) || "";
	return picked
		.replace(/^[-*]\s+/, "")
		.replace(/\*\*|`/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 160);
}

/** 把工具调用参数压成人读摘要：优先 path / command / pattern / query / url */
export function describeToolArgs(args: unknown): string {
	if (args === undefined || args === null) return "";
	if (typeof args !== "object") return String(args).replace(/\s+/g, " ").slice(0, 80);
	const a = args as Record<string, unknown>;
	for (const key of ["path", "command", "pattern", "query", "url", "file", "task"]) {
		const v = a[key];
		if (typeof v === "string" && v.trim()) return v.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	try {
		return JSON.stringify(args).slice(0, 80);
	} catch {
		return "";
	}
}

// ---------- 运行总线快照 ----------

export function deriveDelegateBudget(st: Record<string, unknown>): { maxDelegates: number; cutoffAt: number } {
	const budget = (st.budget && typeof st.budget === "object" ? st.budget : {}) as Record<string, unknown>;
	const maxDelegates = Math.max(
		1,
		Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(String(st.mode || "")),
	);
	const cutoffRatio = Math.min(0.95, Math.max(0.5, Number(budget.cutoffRatio) || 0.7));
	return { maxDelegates, cutoffAt: Math.max(1, Math.ceil(maxDelegates * cutoffRatio)) };
}

/** 只读 decisions.tsv 尾部 8KB 取最后一条决策，避免大文件全量读取 */
export function readLastDecision(runDir: string): HudDecision | null {
	const tsvPath = path.join(runDir, "decisions.tsv");
	let fd: number | undefined;
	try {
		const size = fs.statSync(tsvPath).size;
		const len = Math.min(size, 8192);
		if (len <= 0) return null;
		const buf = Buffer.alloc(len);
		fd = fs.openSync(tsvPath, "r");
		fs.readSync(fd, buf, 0, len, size - len);
		const rows = buf
			.toString("utf8")
			.split(/\r?\n/)
			.filter((l) => l.trim() && !l.startsWith("ts\t"));
		const last = rows.at(-1);
		if (!last) return null;
		const cols = last.split("\t");
		if (cols.length < 4) return null;
		return { ts: cols[0] || "", unit: cols[1] || "-", phase: cols[2] || "-", decision: cols[3] || "", result: cols[6] || "" };
	} catch {
		return null;
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch {}
	}
}

export function buildHudRun(st: Record<string, unknown>, runDir: string, fallbackSlug: string): HudRun {
	const units: HudUnit[] = Array.isArray(st.units)
		? (st.units as Array<Record<string, unknown>>)
				.filter((u) => u && typeof u === "object")
				.map((u, i) => ({
					id: String(u.id ?? `U${i + 1}`),
					title: typeof u.title === "string" ? u.title : undefined,
					role: typeof u.role === "string" ? u.role : undefined,
					wave: typeof u.wave === "number" || typeof u.wave === "string" ? u.wave : undefined,
					status: String(u.status ?? "pending").toLowerCase(),
				}))
		: [];
	const { maxDelegates, cutoffAt } = deriveDelegateBudget(st);
	const createdAtMs = Date.parse(String(st.createdAt ?? ""));
	const readyParallelBatch = Array.isArray(st.readyParallelBatch)
		? st.readyParallelBatch.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		: undefined;
	const allRemainingBlocked = st.allRemainingBlocked === true ? true : undefined;
	const rawUsage = st.usage && typeof st.usage === "object" ? (st.usage as Record<string, unknown>) : null;
	const costUsd = rawUsage ? Number(rawUsage.costUsd) || 0 : 0;
	const totalTokens = rawUsage ? Number(rawUsage.totalTokens) || 0 : 0;
	return {
		slug: String(st.slug || fallbackSlug),
		status: String(st.status || "unknown"),
		mode: typeof st.mode === "string" ? st.mode : undefined,
		createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined,
		units,
		delegatesDispatched: Number(st.delegatesDispatched) || 0,
		abortedDelegates: Number(st.abortedDelegates) || 0,
		maxDelegates,
		cutoffAt,
		resumeNext: typeof st.resumeNext === "string" ? st.resumeNext : null,
		lastDecision: readLastDecision(runDir),
		...(readyParallelBatch ? { readyParallelBatch } : {}),
		...(allRemainingBlocked ? { allRemainingBlocked } : {}),
		...(costUsd > 0 ? { costUsd } : {}),
		...(rawUsage ? { usage: { costUsd, totalTokens } } : {}),
	};
}

// ---------- 可见性 ----------

export function pruneFinishedSubagents(list: HudSubagent[], now: number): HudSubagent[] {
	return list.filter((s) => s.status === "running" || !s.endedAt || now - s.endedAt <= HUD_FINISHED_RETENTION_MS);
}

export function shouldShowHud(mode: HudMode, routingMode: string, model: Pick<HudModel, "run" | "subagents">): boolean {
	if (mode === "off") return false;
	if (mode === "on") return true;
	if (routingMode === "off") return false;
	return Boolean(model.run) || model.subagents.length > 0;
}

// ---------- 渲染 ----------

const UNIT_DONE = new Set(["done", "completed", "passed"]);
const UNIT_ACTIVE = new Set(["in_progress", "running", "active"]);
const UNIT_FAILED = new Set(["failed", "blocked", "error"]);

function unitGlyph(status: string): Seg {
	if (UNIT_DONE.has(status)) return seg("■", "success");
	if (UNIT_ACTIVE.has(status)) return seg("▣", "accent");
	if (UNIT_FAILED.has(status)) return seg("✗", "error");
	if (status === "skipped") return seg("▫", "dim");
	return seg("□", "dim");
}

function bar(done: number, total: number, cells: number, color: string): Seg[] {
	const filled = total > 0 ? Math.round((Math.min(done, total) / total) * cells) : 0;
	return [seg("▰".repeat(filled), color), seg("▱".repeat(cells - filled), "dim")];
}

const STATUS_ICON: Record<HudSubagentStatus, Seg> = {
	running: seg("●", "accent"),
	completed: seg("✓", "success"),
	failed: seg("✗", "error"),
	timeout: seg("⏱", "warning"),
	idle_timeout: seg("⏱", "warning"),
	stagnancy_loop: seg("↻", "warning"),
	aborted: seg("⊘", "dim"),
};

const STATUS_TEXT: Record<HudSubagentStatus, string> = {
	running: "运行中",
	completed: "完成",
	failed: "失败",
	timeout: "墙钟超时",
	idle_timeout: "空闲超时",
	stagnancy_loop: "循环早停",
	aborted: "已中止",
};

function activityOf(s: HudSubagent, now: number): Seg {
	if (s.inFlight) {
		const detail = s.inFlight.detail ? ` ${s.inFlight.detail}` : "";
		return seg(`⟳ ${s.inFlight.name}${detail} ${formatDuration(now - s.inFlight.since)}`, "accent");
	}
	if (s.thinkingSince) return seg(`◐ 思考中 ${formatDuration(now - s.thinkingSince)}`, "muted");
	if (s.lastAction) return seg(`· ${s.lastAction}`, "muted");
	return seg("· 启动中", "dim");
}

function roleTag(s: HudSubagent): string {
	return s.unit ? `${s.role}·${s.unit}` : s.role;
}

export function renderZeeHud(model: HudModel, width: number, theme: HudTheme = PLAIN_HUD_THEME): string[] {
	const W = Math.max(24, Math.floor(width));
	const inner = W - 2;
	const now = model.now;
	const lines: string[] = [];
	const rail = theme.fg("borderMuted", "│ ");
	const row = (segs: Seg[]) => lines.push(rail + fitSegments(segs, inner, theme));

	// 顶栏：品牌 · 路由模式 · 写锁 · 夜间告警 —— 运行 slug · 状态 · 运行时长
	const left: Seg[] = [seg("╭─ ", "borderMuted"), seg("ZEE HUD", "accent", true), seg(` · ${model.routingMode}`, "muted")];
	if (model.writeGate !== "none") left.push(seg(` · ${model.writeGate}🔒`, "warning"));
	if (model.nightWarning) left.push(seg(" · night⚠", "warning"));
	const right: Seg[] = model.run
		? [
				seg(` ${model.run.slug}`, "text", true),
				seg(` · ${model.run.status}`, model.run.status === "running" || model.run.status === "in_progress" ? "success" : "muted"),
				...(model.run.createdAtMs ? [seg(` · ${formatDuration(now - model.run.createdAtMs)}`, "dim")] : []),
				seg(" ─", "borderMuted"),
			]
		: [seg(" 无活动运行 ─", "dim")];
	const leftW = left.reduce((a, s) => a + textWidth(s.text), 0);
	const rightW = right.reduce((a, s) => a + textWidth(s.text), 0);
	const gap = W - leftW - rightW - 1;
	if (gap >= 1) lines.push(fitSegments([...left, seg(` ${"─".repeat(gap)}`, "borderMuted"), ...right], W, theme));
	else lines.push(fitSegments([...left, seg(" ─", "borderMuted"), ...right], W, theme));

	const run = model.run;
	if (run) {
		// 单元带：逐格状态（≤30 个）或进度条；▸ 当前执行单元
		const total = run.units.length;
		if (total > 0) {
			const done = run.units.filter((u) => UNIT_DONE.has(u.status)).length;
			const failed = run.units.filter((u) => UNIT_FAILED.has(u.status)).length;
			const active = run.units.filter((u) => UNIT_ACTIVE.has(u.status));
			const segs: Seg[] = [seg("单元 ", "muted")];
			if (total <= 30) segs.push(...run.units.map((u) => unitGlyph(u.status)));
			else segs.push(...bar(done, total, 20, "success"));
			segs.push(seg(` ${done}/${total}`, "text", true));
			if (failed) segs.push(seg(` ✗${failed}`, "error"));
			const cur = active[0] ?? run.units.find((u) => !UNIT_DONE.has(u.status) && !UNIT_FAILED.has(u.status) && u.status !== "skipped");
			if (run.allRemainingBlocked) {
				segs.push(seg("  ⚠ 剩余单元全部阻塞", "error", true));
			} else if (cur) {
				const meta = [cur.role, cur.wave !== undefined ? `W${cur.wave}` : ""].filter(Boolean).join("·");
				segs.push(seg("  ▸ ", "accent"), seg(cur.id, "accent", true));
				if (cur.title) segs.push(seg(` ${cur.title}`, "text"));
				if (meta) segs.push(seg(` [${meta}]`, "dim"));
				if (active.length > 1) segs.push(seg(` +${active.length - 1} 并行`, "accent"));
				if (run.readyParallelBatch && run.readyParallelBatch.length > 0) {
					segs.push(seg(` ⚡可并发[${run.readyParallelBatch.join(",")}]`, "accent"));
				}
			} else if (done === total) segs.push(seg("  全部完成", "success"));
			row(segs);
		} else if (run.allRemainingBlocked) {
			row([seg("单元 ", "muted"), seg("⚠ 剩余单元全部阻塞", "error", true)]);
		} else if (run.readyParallelBatch && run.readyParallelBatch.length > 0) {
			row([seg("单元 ", "muted"), seg(`⚡可并发[${run.readyParallelBatch.join(",")}]`, "accent")]);
		}

		// 预算带：派发 / 上限，接近 70% 截断线变黄、越线变红
		const ratio = run.delegatesDispatched / run.cutoffAt;
		const budgetColor = ratio >= 1 ? "error" : ratio >= 0.8 ? "warning" : "success";
		const runCostUsd = Number(run.usage?.costUsd ?? run.costUsd) || 0;
		const bSegs: Seg[] = [seg("预算 ", "muted"), ...bar(run.delegatesDispatched, run.maxDelegates, 10, budgetColor)];
		bSegs.push(seg(` 派发 ${run.delegatesDispatched}/${run.maxDelegates}`, budgetColor), seg(` · 截断线 ${run.cutoffAt}`, "dim"));
		if (runCostUsd > 0) bSegs.push(seg(` · $${runCostUsd.toFixed(3)}`, "dim"));
		if (run.abortedDelegates) bSegs.push(seg(` · 中止 ${run.abortedDelegates}`, "warning"));
		if (ratio >= 1) bSegs.push(seg(" · 已越线：停止新切片并合流", "error"));
		if (run.resumeNext && run.resumeNext !== "none") bSegs.push(seg(` · 接棒→${run.resumeNext}`, "accent"));
		row(bSegs);
	}

	// 子代理：汇总行 + 运行中（两行：任务 / 遥测）+ 最近结束（单行）
	const running = model.subagents.filter((s) => s.status === "running").sort((a, b) => a.startedAt - b.startedAt);
	const finished = model.subagents
		.filter((s) => s.status !== "running")
		.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
	if (running.length || finished.length) {
		const ok = finished.filter((s) => s.status === "completed").length;
		const bad = finished.length - ok;
		const cost = model.subagents.reduce((a, s) => a + (s.cost || 0), 0);
		const sSegs: Seg[] = [seg("子代理 ", "muted"), seg(`运行 ${running.length}`, running.length ? "accent" : "dim", running.length > 0)];
		sSegs.push(seg(` · 完成 ${ok}`, ok ? "success" : "dim"));
		if (bad) sSegs.push(seg(` · 异常 ${bad}`, "warning"));
		if (cost > 0) sSegs.push(seg(` · $${cost.toFixed(3)}`, "dim"));
		row(sSegs);

		const roleW = Math.min(16, Math.max(...running.map((s) => textWidth(roleTag(s))), ...finished.slice(0, HUD_MAX_FINISHED_ROWS).map((s) => textWidth(roleTag(s))), 5));
		for (const s of running.slice(0, HUD_MAX_RUNNING_ROWS)) {
			row([STATUS_ICON.running, seg(" "), seg(padText(clipText(roleTag(s), roleW), roleW), "accent", true), seg("  "), seg(s.label || "(无任务摘要)", "text")]);
			const tele: Seg[] = [seg(`${" ".repeat(2)}└ `, "borderMuted"), seg(shortModel(s.model), "muted")];
			if (s.thinkingLevel) tele.push(seg(`:${s.thinkingLevel}`, "dim"));
			tele.push(seg(` · ${formatDuration(now - s.startedAt)}`, "text"), seg(` · T${s.turns}`, "dim"));
			if (s.cost > 0) tele.push(seg(` · $${s.cost.toFixed(3)}`, "dim"));
			tele.push(seg(" · "), activityOf(s, now));
			row(tele);
		}
		if (running.length > HUD_MAX_RUNNING_ROWS) row([seg(`  … 另有 ${running.length - HUD_MAX_RUNNING_ROWS} 个运行中`, "dim")]);
		for (const s of finished.slice(0, HUD_MAX_FINISHED_ROWS)) {
			const dur = formatDuration((s.endedAt ?? now) - s.startedAt);
			const textColor = s.status === "completed" ? "muted" : STATUS_ICON[s.status].color;
			row([
				STATUS_ICON[s.status],
				seg(" "),
				seg(padText(clipText(roleTag(s), roleW), roleW), "muted"),
				seg("  "),
				seg(s.label || "(无任务摘要)", "dim"),
				seg(` · ${STATUS_TEXT[s.status]} ${dur}`, textColor),
				...(s.cost > 0 ? [seg(` · $${s.cost.toFixed(3)}`, "dim")] : []),
			]);
		}
	} else if (!run) {
		row([seg("空闲：暂无子代理与活动运行", "dim")]);
	}

	// 最近决策（decisions.tsv 尾行）
	const d = run?.lastDecision;
	if (d) {
		const t = new Date(d.ts);
		const hhmm = Number.isFinite(t.getTime()) ? `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}` : "--:--";
		const resultColor = /fail|block|revert|rollback|失败|回滚/i.test(d.result) ? "error" : d.result ? "success" : "dim";
		row([
			seg("决策 ", "muted"),
			seg(`${hhmm} `, "dim"),
			seg(`${d.unit}·${d.phase} `, "accent"),
			seg(d.decision, "text"),
			...(d.result ? [seg(` → ${d.result}`, resultColor)] : []),
		]);
	}

	const hint = " /zee-hud off 隐藏 ";
	lines.push(fitSegments([seg("╰─", "borderMuted"), seg(hint, "dim"), seg("─".repeat(Math.max(0, W - 2 - textWidth(hint))), "borderMuted")], W, theme));
	return lines;
}

export const renderHudLines = renderZeeHud;

// ---------- 控制器：挂载 widget、节流读总线、1s 时钟重绘 ----------

/** 宿主 UI 的最小结构契约（与 Pi ExtensionContext 结构兼容，便于 mock） */
export interface HudHostContext {
	cwd: string;
	hasUI?: boolean;
	mode?: unknown;
	ui: {
		setWidget?: (key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }) => void;
	};
}

interface HudTuiLike {
	requestRender(force?: boolean): void;
}

export const HUD_WIDGET_KEY = "zee-hud";
const RUN_REFRESH_MS = 2000;

export function createZeeHud(opts: {
	readRun: (cwd: string) => HudRun | null;
	getState: () => { routingMode: string; writeGate: string };
	now?: () => number;
	tickMs?: number;
}) {
	const now = opts.now ?? (() => Date.now());
	const subagents = new Map<string, HudSubagent>();
	let mode: HudMode = "auto";
	let ctx: HudHostContext | null = null;
	let tui: HudTuiLike | undefined;
	let mounted: "none" | "component" | "lines" = "none";
	let nightWarning = false;
	let run: HudRun | null = null;
	let runReadAt = 0;
	let runCwd = "";
	let timer: ReturnType<typeof setInterval> | undefined;

	const isTui = () => ctx?.mode === "tui";

	const snapshot = (): HudModel => {
		const t = now();
		const list = pruneFinishedSubagents([...subagents.values()], t);
		if (list.length !== subagents.size) {
			const keep = new Set(list.map((s) => s.id));
			for (const id of [...subagents.keys()]) if (!keep.has(id)) subagents.delete(id);
		}
		const st = opts.getState();
		return { routingMode: st.routingMode, writeGate: st.writeGate, nightWarning, run, subagents: list, now: t };
	};

	const readRunForCwd = (targetCwd: string, force: boolean): HudRun | null => {
		const t = now();
		if (!force && runCwd === targetCwd && t - runReadAt < RUN_REFRESH_MS) return run;
		try {
			run = opts.readRun(targetCwd);
		} catch {
			run = null;
		}
		runReadAt = t;
		runCwd = targetCwd;
		return run;
	};

	const readRunIfStale = (force: boolean) => {
		if (!ctx) return;
		readRunForCwd(ctx.cwd, force);
	};

	const unmount = () => {
		if (mounted !== "none") ctx?.ui.setWidget?.(HUD_WIDGET_KEY, undefined);
		mounted = "none";
		tui = undefined;
	};

	const sync = () => {
		if (!ctx?.ui.setWidget) return;
		const model = snapshot();
		if (!shouldShowHud(mode, model.routingMode, model)) {
			unmount();
			return;
		}
		if (isTui()) {
			if (mounted !== "component") {
				ctx.ui.setWidget(HUD_WIDGET_KEY, (t: HudTuiLike, theme: HudTheme) => {
					tui = t;
					return {
						render: (width: number) => renderZeeHud(snapshot(), width, theme),
						invalidate() {},
						dispose() {
							if (tui === t) tui = undefined;
						},
					};
				});
				mounted = "component";
			} else tui?.requestRender();
		} else {
			// RPC 等非 TUI 宿主不支持组件工厂，退化为纯文本快照
			ctx.ui.setWidget(HUD_WIDGET_KEY, renderZeeHud(model, 100));
			mounted = "lines";
		}
	};

	const tick = () => {
		if (!ctx || mode === "off") return;
		const st = opts.getState();
		if (mode === "auto" && st.routingMode === "off") {
			unmount();
			return;
		}
		if (mounted !== "none" || subagents.size > 0 || mode === "on") {
			readRunIfStale(false);
		}
		sync();
	};

	const ensureTimer = () => {
		if (timer || !isTui()) return;
		timer = setInterval(tick, opts.tickMs ?? 1000);
		(timer as { unref?: () => void }).unref?.();
	};

	return {
		attach(next: HudHostContext, state: { nightWarning?: boolean; force?: boolean } = {}) {
			if (!next?.ui?.setWidget || next.hasUI === false) return;
			if (ctx && ctx !== next && mounted !== "none" && ctx.ui !== next.ui) unmount();
			ctx = next;
			if (state.nightWarning !== undefined) nightWarning = state.nightWarning;
			readRunIfStale(Boolean(state.force));
			ensureTimer();
			sync();
		},
		refreshRun(targetCwd: string, force = false): HudRun | null {
			return readRunForCwd(targetCwd, force);
		},
		setMode(next: HudMode) {
			mode = next;
			sync();
		},
		getMode: () => mode,
		isVisible: () => mounted !== "none",
		startSubagent(entry: Omit<HudSubagent, "status" | "turns" | "cost"> & Partial<HudSubagent>) {
			subagents.set(entry.id, { turns: 0, cost: 0, ...entry, status: "running" });
			sync();
		},
		patchSubagent(id: string, patch: Partial<HudSubagent>) {
			const cur = subagents.get(id);
			if (!cur) return;
			Object.assign(cur, patch);
			if (mounted === "component") tui?.requestRender();
		},
		finishSubagent(id: string, status: HudSubagentStatus) {
			const cur = subagents.get(id);
			if (!cur) return;
			cur.status = status === "running" ? "completed" : status;
			cur.endedAt = now();
			cur.inFlight = undefined;
			cur.thinkingSince = undefined;
			readRunIfStale(true);
			sync();
		},
		snapshot,
		render: (width: number, theme?: HudTheme) => renderZeeHud(snapshot(), width, theme),
		dispose() {
			if (timer) clearInterval(timer);
			timer = undefined;
			unmount();
			ctx = null;
		},
	};
}

export type ZeeHudController = ReturnType<typeof createZeeHud>;
