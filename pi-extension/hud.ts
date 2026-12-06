/**
 * zee HUD 纯渲染层：把运行单元与本会话子代理渲染为编辑器上方的 1A 单行 Todo 圆角卡片，
 * 只展示「勾选框 + 在干什么 + 子代理名字 · 模型 · 耗时」。本文件不依赖 Pi 运行时，便于单测与跨宿主复用。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { clipText, deriveDelegateBudget, textWidth, unitStatusKind } from "./lib-bridge.ts";

export { clipText, deriveDelegateBudget, textWidth };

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
export const HUD_MAX_UNIT_ROWS = 8;
export const HUD_MAX_PENDING_ROWS = 3;

// ---------- 宽度计算（textWidth / clipText 来自 hud-render.mjs） ----------

type Seg = { text: string; color?: string; bold?: boolean };
const seg = (text: string, color?: string, bold = false): Seg => ({ text, color, bold });

/** 先按纯文本宽度裁剪片段再上色，同时返回精确可见列宽，避免 ANSI 截断与右边框错位 */
function fitSegsWithWidth(segs: Seg[], width: number, theme: HudTheme): { text: string; width: number } {
	let remaining = Math.max(0, width);
	let used = 0;
	let out = "";
	for (const s of segs) {
		if (remaining <= 0 || !s.text) continue;
		const w = textWidth(s.text);
		const clipped = w <= remaining ? s.text : clipText(s.text, remaining);
		const cw = textWidth(clipped);
		remaining -= cw;
		used += cw;
		let styled = s.bold ? theme.bold(clipped) : clipped;
		if (s.color) styled = theme.fg(s.color, styled);
		out += styled;
		if (w > cw) break;
	}
	return { text: out, width: used };
}

function segsWidth(segs: Seg[]): number {
	return segs.reduce((a, s) => a + textWidth(s.text), 0);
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

// ---------- 运行总线快照（deriveDelegateBudget 来自 hud-render.mjs） ----------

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

// ---------- 渲染（1A 单行 Todo 圆角卡片） ----------

const SUBAGENT_BOX: Record<HudSubagentStatus, Seg> = {
	running: seg("[▸]", "accent", true),
	completed: seg("[x]", "success"),
	failed: seg("[✗]", "error"),
	timeout: seg("[✗]", "warning"),
	idle_timeout: seg("[✗]", "warning"),
	stagnancy_loop: seg("[✗]", "warning"),
	aborted: seg("[-]", "dim"),
};

const UNIT_BOX: Record<string, Seg> = {
	done: seg("[x]", "success"),
	active: seg("[▸]", "accent", true),
	failed: seg("[✗]", "error"),
	skipped: seg("[-]", "dim"),
	pending: seg("[ ]", "dim"),
};

const UNIT_STATE_SEG: Record<string, Seg> = {
	done: seg("已完成", "dim"),
	active: seg("进行中", "accent"),
	failed: seg("失败", "error"),
	skipped: seg("已跳过", "dim"),
	pending: seg("待开始", "dim"),
};

const STATUS_TEXT: Record<HudSubagentStatus, string> = {
	running: "运行中",
	completed: "完成",
	failed: "失败",
	timeout: "超时",
	idle_timeout: "空闲超时",
	stagnancy_loop: "循环早停",
	aborted: "已中止",
};

function roleTag(s: HudSubagent): string {
	return s.unit ? `${s.role}·${s.unit}` : s.role;
}

export function renderZeeHud(model: HudModel, width: number, theme: HudTheme = PLAIN_HUD_THEME): string[] {
	const W = Math.max(24, Math.floor(width));
	const inner = W - 4;
	const now = model.now;
	const border = (t: string) => theme.fg("borderMuted", t);
	const leftRail = border("│ ");
	const rightRail = border(" │");
	const body: string[] = [];

	const row = (leftSegs: Seg[], rightSegs: Seg[] = []) => {
		const rawR = segsWidth(rightSegs);
		if (rawR === 0) {
			const L = fitSegsWithWidth(leftSegs, inner, theme);
			body.push(leftRail + L.text + " ".repeat(Math.max(0, inner - L.width)) + rightRail);
			return;
		}
		const minGap = W >= 50 ? 2 : 1;
		const rawL = segsWidth(leftSegs);
		const rightBudget =
			rawL + minGap + rawR <= inner ? rawR : Math.min(rawR, Math.max(8, Math.floor(inner * 0.46)));
		const R = fitSegsWithWidth(rightSegs, rightBudget, theme);
		const leftBudget = Math.max(0, inner - R.width - minGap);
		const L = fitSegsWithWidth(leftSegs, leftBudget, theme);
		const gap = " ".repeat(Math.max(0, inner - L.width - R.width));
		body.push(leftRail + L.text + gap + R.text + rightRail);
	};

	const running = model.subagents.filter((s) => s.status === "running").sort((a, b) => a.startedAt - b.startedAt);
	const finished = model.subagents
		.filter((s) => s.status !== "running")
		.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
	const okCount = finished.filter((s) => s.status === "completed").length;
	const badCount = finished.length - okCount;
	const visibleSubs = [...running.slice(0, HUD_MAX_RUNNING_ROWS), ...finished.slice(0, HUD_MAX_FINISHED_ROWS)];

	const run = model.run;
	const units = run?.units ?? [];
	const totalUnits = units.length;
	const doneUnits = totalUnits > 0 ? units.filter((u) => unitStatusKind(u.status) === "done").length : 0;

	// 顶栏：TODO · 进度 · 运行中/完成计数
	const headSegs: Seg[] = [seg("TODO", "accent", true)];
	if (totalUnits > 0) headSegs.push(seg(` · ${doneUnits}/${totalUnits}`, doneUnits === totalUnits ? "success" : "text"));
	if (running.length > 0) {
		headSegs.push(seg(` · ●${running.length} 运行中`, "accent"));
		if (badCount > 0) headSegs.push(seg(` · ✗${badCount} 异常`, "warning"));
	} else if (finished.length > 0) {
		if (okCount > 0) headSegs.push(seg(` · ✓${okCount} 完成`, "success"));
		if (badCount > 0) headSegs.push(seg(` · ✗${badCount} 异常`, "warning"));
	}
	const headFit = fitSegsWithWidth(headSegs, Math.max(1, W - 5), theme);
	const dashCount = W - 4 - headFit.width;
	const topLine =
		dashCount >= 2
			? border("╭─ ") + headFit.text + border(` ${"─".repeat(dashCount - 1)}╮`)
			: border("╭─ ") + headFit.text + border(`${"─".repeat(Math.max(0, dashCount))}╮`);

	const subagentRow = (s: HudSubagent, fallbackTitle?: string) => {
		const isRun = s.status === "running";
		const isDone = s.status === "completed";
		const rawTask = s.label || fallbackTitle || "";
		let tailSeg: Seg | null = null;
		if (isRun) {
			if (s.inFlight) {
				const detail = s.inFlight.detail ? ` ${s.inFlight.detail}` : "";
				tailSeg = seg(`${s.inFlight.name}${detail}`, "accent");
			} else if (s.thinkingSince) {
				tailSeg = seg("思考中", "muted");
			} else if (s.lastAction) {
				tailSeg = seg(s.lastAction, "muted");
			}
		} else if (!isDone && rawTask !== STATUS_TEXT[s.status]) {
			const statusColor = s.status === "failed" ? "error" : s.status === "aborted" ? "dim" : "warning";
			tailSeg = seg(STATUS_TEXT[s.status], statusColor);
		}
		const dur = formatDuration((isRun ? now : (s.endedAt ?? now)) - s.startedAt);
		const rightSegs: Seg[] = [
			seg(roleTag(s), isRun ? "accent" : "muted"),
			seg(` · ${shortModel(s.model)} · ${dur}`, "dim"),
		];
		const minGap = W >= 50 ? 2 : 1;
		const rawR = segsWidth(rightSegs);
		const approxRightW = Math.min(rawR, Math.max(8, Math.floor(inner * 0.46)));
		const leftBudget = Math.max(4, inner - approxRightW - minGap);
		const textColor = isRun ? "text" : isDone ? "dim" : "muted";
		const leftSegs: Seg[] = [SUBAGENT_BOX[s.status], seg(" ")];
		if (!rawTask && tailSeg) {
			leftSegs.push(tailSeg);
		} else {
			const taskText = rawTask || "(无任务)";
			if (tailSeg) {
				const tailW = textWidth(tailSeg.text);
				const sepW = 3; // " · "
				const availForTaskAndTail = Math.max(0, leftBudget - 4);
				if (textWidth(taskText) + sepW + tailW <= availForTaskAndTail) {
					leftSegs.push(seg(taskText, textColor), seg(" · ", "dim"), tailSeg);
				} else if (availForTaskAndTail >= 14) {
					const tailCap = Math.min(tailW, Math.max(8, Math.floor(availForTaskAndTail * 0.42)));
					const taskCap = Math.max(4, availForTaskAndTail - sepW - tailCap);
					leftSegs.push(seg(clipText(taskText, taskCap), textColor), seg(" · ", "dim"), tailSeg);
				} else {
					leftSegs.push(seg(taskText, textColor));
				}
			} else {
				leftSegs.push(seg(taskText, textColor));
			}
		}
		row(leftSegs, rightSegs);
	};

	const byUnit = new Map<string, HudSubagent[]>();
	for (const s of visibleSubs) {
		if (!s.unit) continue;
		const arr = byUnit.get(s.unit) ?? [];
		arr.push(s);
		byUnit.set(s.unit, arr);
	}
	const placed = new Set<string>();

	if (totalUnits > 0) {
		const folded = totalUnits > HUD_MAX_UNIT_ROWS;
		const idleLimit = folded ? HUD_MAX_PENDING_ROWS : Number.POSITIVE_INFINITY;
		let displayUnits = units;
		if (folded) {
			const keep = units.filter((u) => unitStatusKind(u.status) !== "done" || byUnit.has(u.id));
			const hiddenDone = totalUnits - keep.length;
			if (hiddenDone > 0) row([UNIT_BOX.done, seg(` 已完成 ${hiddenDone} 个任务`, "dim")]);
			displayUnits = keep;
		}
		let idleShown = 0;
		let hiddenPending = 0;
		for (const u of displayUnits) {
			const kind = unitStatusKind(u.status);
			const attached = byUnit.get(u.id) ?? [];
			if (attached.length > 0) {
				for (const s of attached) {
					subagentRow(s, u.title || u.id);
					placed.add(s.id);
				}
				continue;
			}
			if (kind === "pending") {
				if (idleShown >= idleLimit) {
					hiddenPending += 1;
					continue;
				}
				idleShown += 1;
			}
			const title = u.title ? `${u.id} ${u.title}` : u.id;
			const textColor = kind === "active" ? "text" : kind === "done" ? "dim" : "muted";
			row([UNIT_BOX[kind], seg(" "), seg(title, textColor)], [UNIT_STATE_SEG[kind]]);
		}
		if (hiddenPending > 0) row([seg(`… 另有 ${hiddenPending} 个待办`, "dim")]);
	}

	for (const s of visibleSubs) {
		if (!placed.has(s.id)) subagentRow(s);
	}
	if (running.length > HUD_MAX_RUNNING_ROWS) {
		row([seg(`… 另有 ${running.length - HUD_MAX_RUNNING_ROWS} 个子代理运行中`, "dim")]);
	}
	if (body.length === 0) {
		row([seg("暂无任务", "dim")]);
	}

	return [topLine, ...body, border(`╰${"─".repeat(W - 2)}╯`)];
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
