import * as fs from "node:fs";
import * as path from "node:path";
import { clipText, deriveDelegateBudget, textWidth, unitStatusKind } from "./lib-bridge.ts";

export { clipText, deriveDelegateBudget, textWidth };
export type HudMode = "auto" | "on" | "off";
export type HudSubagentStatus = "running" | "completed" | "blocked" | "failed" | "timeout" | "idle_timeout" | "stagnancy_loop" | "aborted";
export interface HudSubagent { id: string; role: string; label: string; unit?: string; model?: string; thinkingLevel?: string; status: HudSubagentStatus; startedAt: number; endedAt?: number; turns: number; cost: number; lastAction?: string; inFlight?: { name: string; detail?: string; since: number }; thinkingSince?: number; branch?: string; }
export interface HudUnit { id: string; title?: string; role?: string; wave?: string | number; status: string; }
export interface HudDecision { ts: string; unit: string; phase: string; decision: string; result: string; }
export interface HudRun { slug: string; status: string; mode?: string; createdAtMs?: number; units: HudUnit[]; delegatesDispatched: number; abortedDelegates: number; maxDelegates: number; cutoffAt: number; resumeNext?: string | null; lastDecision?: HudDecision | null; readyParallelBatch?: string[]; allRemainingBlocked?: boolean; costUsd?: number; usage?: { costUsd?: number; totalTokens?: number }; }
export interface HudModel { routingMode: string; writeGate: string; nightWarning: boolean; run: HudRun | null; subagents: HudSubagent[]; now: number; }
export interface HudTheme { fg(color: string, text: string): string; bold(text: string): string; }
export interface HudHostContext { cwd: string; hasUI?: boolean; mode?: unknown; ui: { setWidget?: (key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }) => void }; }
interface HudTuiLike { requestRender(force?: boolean): void; }

export const PLAIN_HUD_THEME: HudTheme = { fg: (_c, t) => t, bold: (t) => t };
export const [HUD_FINISHED_RETENTION_MS, HUD_MAX_RUNNING_ROWS, HUD_MAX_FINISHED_ROWS, HUD_MAX_UNIT_ROWS, HUD_MAX_PENDING_ROWS, HUD_WIDGET_KEY] = [600_000, 4, 3, 8, 3, "zee-hud"];
const RUN_REFRESH_MS = 2000;

type Seg = { text: string; color?: string; bold?: boolean };
const seg = (text: string, color?: string, bold = false): Seg => ({ text, color, bold });
const segsWidth = (segs: Seg[]) => segs.reduce((a, s) => a + textWidth(s.text), 0);

function fitSegsWithWidth(segs: Seg[], width: number, theme: HudTheme): { text: string; width: number } {
	let [rem, used, out] = [Math.max(0, width), 0, ""];
	for (const s of segs) {
		if (rem <= 0 || !s.text) continue;
		const w = textWidth(s.text);
		const clipped = w <= rem ? s.text : clipText(s.text, rem);
		const cw = textWidth(clipped);
		rem -= cw; used += cw;
		const styled = s.bold ? theme.bold(clipped) : clipped;
		out += s.color ? theme.fg(s.color, styled) : styled;
		if (w > cw) break;
	}
	return { text: out, width: used };
}

export const formatDuration = (ms: number): string => {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const m = Math.floor(sec / 60);
	return m < 60 ? `${m}m${String(sec % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};

const shortModel = (model?: string) => (!model ? "default" : (model.split("/").pop() || model).replace(/-\d{8}$/, ""));
const WORKER_PREAMBLE_RE = /^(?:\[zee-worker\]|#|---|```|You are already running as a delegate)/i;
const LABEL_KEY_RE = /^(?:[-*]\s*)?(?:\*\*)?(?:目标|任务|Goal|Task|Objective)(?:\*\*)?\s*[:：]\s*(.+)$/i;

export function summarizeSubagentTask(task: string): string {
	const lines = String(task || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	let picked = "";
	for (const line of lines) { const m = line.match(LABEL_KEY_RE); if (m?.[1]?.trim()) { picked = m[1]; break; } }
	if (!picked) picked = lines.find((l) => !WORKER_PREAMBLE_RE.test(l)) || lines.find((l) => !/^\[zee-worker\]$/i.test(l)) || "";
	return picked.replace(/^[-*]\s+/, "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
}

export function describeToolArgs(args: unknown): string {
	if (args === undefined || args === null) return "";
	if (typeof args !== "object") return String(args).replace(/\s+/g, " ").slice(0, 80);
	const a = args as Record<string, unknown>;
	for (const k of ["path", "command", "pattern", "query", "url", "file", "task"]) {
		const v = a[k];
		if (typeof v === "string" && v.trim()) return v.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	try { return JSON.stringify(args).slice(0, 80); } catch { return ""; }
}

export function readLastDecision(runDir: string): HudDecision | null {
	try {
		const last = fs.readFileSync(path.join(runDir, "decisions.tsv"), "utf8").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("ts\t")).at(-1);
		const c = last ? last.split("\t") : [];
		return c.length >= 4 ? { ts: c[0] || "", unit: c[1] || "-", phase: c[2] || "-", decision: c[3] || "", result: c[6] || "" } : null;
	} catch { return null; }
}

export function buildHudRun(st: Record<string, unknown>, runDir: string, fallbackSlug: string): HudRun {
	const units: HudUnit[] = Array.isArray(st.units) ? (st.units as Array<Record<string, unknown>>).filter((u) => u && typeof u === "object").map((u, i) => ({
		id: String(u.id ?? `U${i + 1}`), title: typeof u.title === "string" ? u.title : undefined,
		role: typeof u.role === "string" ? u.role : undefined, wave: typeof u.wave === "number" || typeof u.wave === "string" ? u.wave : undefined,
		status: String(u.status ?? "pending").toLowerCase(),
	})) : [];
	const { maxDelegates, cutoffAt } = deriveDelegateBudget(st);
	const createdAtMs = Date.parse(String(st.createdAt ?? ""));
	const readyParallelBatch = Array.isArray(st.readyParallelBatch) ? st.readyParallelBatch.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
	const rawUsage = st.usage && typeof st.usage === "object" ? (st.usage as Record<string, unknown>) : null;
	const [costUsd, totalTokens] = [rawUsage ? Number(rawUsage.costUsd) || 0 : 0, rawUsage ? Number(rawUsage.totalTokens) || 0 : 0];
	return {
		slug: String(st.slug || fallbackSlug), status: String(st.status || "unknown"), mode: typeof st.mode === "string" ? st.mode : undefined,
		createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined, units, delegatesDispatched: Number(st.delegatesDispatched) || 0,
		abortedDelegates: Number(st.abortedDelegates) || 0, maxDelegates, cutoffAt, resumeNext: typeof st.resumeNext === "string" ? st.resumeNext : null,
		lastDecision: readLastDecision(runDir), ...(readyParallelBatch ? { readyParallelBatch } : {}), ...(st.allRemainingBlocked === true ? { allRemainingBlocked: true } : {}),
		...(costUsd > 0 ? { costUsd } : {}), ...(rawUsage ? { usage: { costUsd, totalTokens } } : {}),
	};
}

export const pruneFinishedSubagents = (list: HudSubagent[], now: number) => list.filter((s) => s.status === "running" || !s.endedAt || now - s.endedAt <= HUD_FINISHED_RETENTION_MS);
export const shouldShowHud = (mode: HudMode, routingMode: string, model: Pick<HudModel, "run" | "subagents">) => mode !== "off" && (mode === "on" || (routingMode !== "off" && (Boolean(model.run) || model.subagents.length > 0)));

const SUBAGENT_BOX: Record<HudSubagentStatus, Seg> = { running: seg("[▸]", "accent", true), completed: seg("[x]", "success"), blocked: seg("[!]", "warning"), failed: seg("[✗]", "error"), timeout: seg("[✗]", "warning"), idle_timeout: seg("[✗]", "warning"), stagnancy_loop: seg("[✗]", "warning"), aborted: seg("[-]", "dim") };
const UNIT_BOX: Record<string, Seg> = { done: seg("[x]", "success"), active: seg("[▸]", "accent", true), failed: seg("[✗]", "error"), skipped: seg("[-]", "dim"), pending: seg("[ ]", "dim") };
const UNIT_STATE_SEG: Record<string, Seg> = { done: seg("已完成", "dim"), active: seg("进行中", "accent"), failed: seg("失败", "error"), skipped: seg("已跳过", "dim"), pending: seg("待开始", "dim") };
const STATUS_TEXT: Record<HudSubagentStatus, string> = { running: "运行中", completed: "完成", blocked: "受阻", failed: "失败", timeout: "超时", idle_timeout: "空闲超时", stagnancy_loop: "循环早停", aborted: "已中止" };

export function renderZeeHud(model: HudModel, width: number, theme: HudTheme = PLAIN_HUD_THEME): string[] {
	const W = Math.max(24, Math.floor(width));
	const [inner, now, minGap] = [W - 4, model.now, W >= 50 ? 2 : 1];
	const border = (t: string) => theme.fg("borderMuted", t);
	const [leftRail, rightRail, body] = [border("│ "), border(" │"), [] as string[]];

	const row = (leftSegs: Seg[], rightSegs: Seg[] = []) => {
		const rawR = segsWidth(rightSegs);
		if (rawR === 0) { const L = fitSegsWithWidth(leftSegs, inner, theme); body.push(leftRail + L.text + " ".repeat(Math.max(0, inner - L.width)) + rightRail); return; }
		const rightBudget = segsWidth(leftSegs) + minGap + rawR <= inner ? rawR : Math.min(rawR, Math.max(8, Math.floor(inner * 0.46)));
		const R = fitSegsWithWidth(rightSegs, rightBudget, theme);
		const L = fitSegsWithWidth(leftSegs, Math.max(0, inner - R.width - minGap), theme);
		body.push(leftRail + L.text + " ".repeat(Math.max(0, inner - L.width - R.width)) + R.text + rightRail);
	};

	const running = model.subagents.filter((s) => s.status === "running").sort((a, b) => a.startedAt - b.startedAt);
	const finished = model.subagents.filter((s) => s.status !== "running").sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
	const [okCount, visibleSubs] = [finished.filter((s) => s.status === "completed").length, [...running.slice(0, HUD_MAX_RUNNING_ROWS), ...finished.slice(0, HUD_MAX_FINISHED_ROWS)]];
	const badCount = finished.length - okCount;
	const units = model.run?.units ?? [];
	const [totalUnits, doneUnits] = [units.length, units.filter((u) => unitStatusKind(u.status) === "done").length];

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
	const topLine = border("╭─ ") + headFit.text + border(dashCount >= 2 ? ` ${"─".repeat(dashCount - 1)}╮` : `${"─".repeat(Math.max(0, dashCount))}╮`);

	const subagentRow = (s: HudSubagent, fallbackTitle?: string) => {
		const [isRun, isDone, rawTask] = [s.status === "running", s.status === "completed", s.label || fallbackTitle || ""];
		const tailSeg = isRun
			? (s.inFlight ? seg(`${s.inFlight.name}${s.inFlight.detail ? ` ${s.inFlight.detail}` : ""}`, "accent") : s.thinkingSince ? seg("思考中", "muted") : s.lastAction ? seg(s.lastAction, "muted") : null)
			: (!isDone && rawTask !== STATUS_TEXT[s.status] ? seg(STATUS_TEXT[s.status], s.status === "failed" ? "error" : s.status === "aborted" ? "dim" : "warning") : null);
		const dur = formatDuration((isRun ? now : (s.endedAt ?? now)) - s.startedAt);
		const rightSegs: Seg[] = [seg(s.unit ? `${s.role}·${s.unit}` : s.role, isRun ? "accent" : "muted"), seg(` · ${shortModel(s.model)} · ${dur}`, "dim")];
		const leftBudget = Math.max(4, inner - Math.min(segsWidth(rightSegs), Math.max(8, Math.floor(inner * 0.46))) - minGap);
		const textColor = isRun ? "text" : isDone ? "dim" : "muted";
		const leftSegs: Seg[] = [SUBAGENT_BOX[s.status], seg(" ")];
		if (!rawTask && tailSeg) leftSegs.push(tailSeg);
		else {
			const taskText = rawTask || "(无任务)";
			if (tailSeg) {
				const [tailW, avail] = [textWidth(tailSeg.text), Math.max(0, leftBudget - 4)];
				if (textWidth(taskText) + 3 + tailW <= avail) leftSegs.push(seg(taskText, textColor), seg(" · ", "dim"), tailSeg);
				else if (avail >= 14) leftSegs.push(seg(clipText(taskText, Math.max(4, avail - 3 - Math.min(tailW, Math.max(8, Math.floor(avail * 0.42))))), textColor), seg(" · ", "dim"), tailSeg);
				else leftSegs.push(seg(taskText, textColor));
			} else leftSegs.push(seg(taskText, textColor));
		}
		row(leftSegs, rightSegs);
	};

	const [byUnit, placed] = [new Map<string, HudSubagent[]>(), new Set<string>()];
	for (const s of visibleSubs) if (s.unit) byUnit.set(s.unit, [...(byUnit.get(s.unit) ?? []), s]);

	if (totalUnits > 0) {
		const folded = totalUnits > HUD_MAX_UNIT_ROWS;
		const idleLimit = folded ? HUD_MAX_PENDING_ROWS : Number.POSITIVE_INFINITY;
		let displayUnits = units;
		if (folded) {
			const keep = units.filter((u) => unitStatusKind(u.status) !== "done" || byUnit.has(u.id));
			if (totalUnits - keep.length > 0) row([UNIT_BOX.done, seg(` 已完成 ${totalUnits - keep.length} 个任务`, "dim")]);
			displayUnits = keep;
		}
		let [idleShown, hiddenPending] = [0, 0];
		for (const u of displayUnits) {
			const [kind, attached] = [unitStatusKind(u.status), byUnit.get(u.id) ?? []];
			if (attached.length > 0) { for (const s of attached) { subagentRow(s, u.title || u.id); placed.add(s.id); } continue; }
			if (kind === "pending") { if (idleShown >= idleLimit) { hiddenPending++; continue; } idleShown++; }
			row([UNIT_BOX[kind], seg(" "), seg(u.title ? `${u.id} ${u.title}` : u.id, kind === "active" ? "text" : kind === "done" ? "dim" : "muted")], [UNIT_STATE_SEG[kind]]);
		}
		if (hiddenPending > 0) row([seg(`… 另有 ${hiddenPending} 个待办`, "dim")]);
	}

	for (const s of visibleSubs) if (!placed.has(s.id)) subagentRow(s);
	if (running.length > HUD_MAX_RUNNING_ROWS) row([seg(`… 另有 ${running.length - HUD_MAX_RUNNING_ROWS} 个子代理运行中`, "dim")]);
	if (!body.length) row([seg("暂无任务", "dim")]);
	return [topLine, ...body, border(`╰${"─".repeat(W - 2)}╯`)];
}

export const renderHudLines = renderZeeHud;

export function createZeeHud(opts: { readRun: (cwd: string) => HudRun | null; getState: () => { routingMode: string; writeGate: string }; now?: () => number; tickMs?: number }) {
	const [now, subagents] = [opts.now ?? (() => Date.now()), new Map<string, HudSubagent>()];
	let [mode, ctx, tui, mounted, nightWarning, run] = ["auto" as HudMode, null as HudHostContext | null, undefined as HudTuiLike | undefined, "none" as "none" | "component" | "lines", false, null as HudRun | null];
	let [runReadAt, runCwd, timer] = [0, "", undefined as ReturnType<typeof setInterval> | undefined];

	const snapshot = (): HudModel => {
		const t = now();
		const list = pruneFinishedSubagents([...subagents.values()], t);
		if (list.length !== subagents.size) { const keep = new Set(list.map((s) => s.id)); for (const id of [...subagents.keys()]) if (!keep.has(id)) subagents.delete(id); }
		const st = opts.getState();
		return { routingMode: st.routingMode, writeGate: st.writeGate, nightWarning, run, subagents: list, now: t };
	};
	const readRunForCwd = (targetCwd: string, force: boolean): HudRun | null => {
		const t = now();
		if (!force && runCwd === targetCwd && t - runReadAt < RUN_REFRESH_MS) return run;
		try { run = opts.readRun(targetCwd); } catch { run = null; }
		runReadAt = t; runCwd = targetCwd; return run;
	};
	const unmount = () => { if (mounted !== "none") ctx?.ui.setWidget?.(HUD_WIDGET_KEY, undefined); mounted = "none"; tui = undefined; };
	const sync = () => {
		if (!ctx?.ui.setWidget) return;
		const model = snapshot();
		if (!shouldShowHud(mode, model.routingMode, model)) { unmount(); return; }
		if (ctx?.mode === "tui") {
			if (mounted !== "component") {
				ctx.ui.setWidget(HUD_WIDGET_KEY, (t: HudTuiLike, theme: HudTheme) => { tui = t; return { render: (w: number) => renderZeeHud(snapshot(), w, theme), invalidate() {}, dispose() { if (tui === t) tui = undefined; } }; });
				mounted = "component";
			} else tui?.requestRender();
		} else { ctx.ui.setWidget(HUD_WIDGET_KEY, renderZeeHud(model, 100)); mounted = "lines"; }
	};
	const tick = () => {
		if (!ctx || mode === "off") return;
		if (mode === "auto" && opts.getState().routingMode === "off") { unmount(); return; }
		if (mounted !== "none" || subagents.size > 0 || mode === "on") readRunForCwd(ctx.cwd, false);
		sync();
	};
	return {
		attach(next: HudHostContext, state: { nightWarning?: boolean; force?: boolean } = {}) {
			if (!next?.ui?.setWidget || next.hasUI === false) return;
			if (ctx && ctx !== next && mounted !== "none" && ctx.ui !== next.ui) unmount();
			ctx = next;
			if (state.nightWarning !== undefined) nightWarning = state.nightWarning;
			readRunForCwd(ctx.cwd, Boolean(state.force));
			if (!timer && ctx?.mode === "tui") { timer = setInterval(tick, opts.tickMs ?? 1000); (timer as { unref?: () => void }).unref?.(); }
			sync();
		},
		refreshRun: (targetCwd: string, force = false) => readRunForCwd(targetCwd, force),
		setMode(next: HudMode) { mode = next; sync(); },
		getMode: () => mode,
		isVisible: () => mounted !== "none",
		startSubagent(entry: Omit<HudSubagent, "status" | "turns" | "cost"> & Partial<HudSubagent>) { subagents.set(entry.id, { turns: 0, cost: 0, ...entry, status: "running" }); sync(); },
		patchSubagent(id: string, patch: Partial<HudSubagent>) { const cur = subagents.get(id); if (cur) { Object.assign(cur, patch); if (mounted === "component") tui?.requestRender(); } },
		finishSubagent(id: string, status: HudSubagentStatus) {
			const cur = subagents.get(id);
			if (!cur) return;
			Object.assign(cur, { status: status === "running" ? "completed" : status, endedAt: now(), inFlight: undefined, thinkingSince: undefined });
			if (ctx) readRunForCwd(ctx.cwd, true);
			sync();
		},
		snapshot,
		render: (width: number, theme?: HudTheme) => renderZeeHud(snapshot(), width, theme),
		dispose() { if (timer) clearInterval(timer); timer = undefined; unmount(); ctx = null; },
	};
}
export type ZeeHudController = ReturnType<typeof createZeeHud>;
