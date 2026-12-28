import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type AgentBeforeSettleEvent, type BeforeAgentStartEvent, type ExtensionAPI, type ExtensionContext, type JsonAgentSessionEvent, type Skill, isToolCallEventType, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ACTIVE_RUN_STATUSES, addDelegateUsage, appendBusEvent, assembleRoleBrief, checkBudgetGate, checkProjectDenyCommands, classifyTransientProviderFailure, clearModelCooldown, countDelegateDispatch, createExecutionTrace, unitDispatchBlock, createOrReuseWorktree, deriveDelegateBudget, enforcePiRoleTools, evaluateDestructiveCommand, evaluateNightContinuation, extractModelFamily, refreshUnitBrief, fastGitStatus, findHealthyPiFallback, getInvalidProjectConfigWarning, getModelCooldown, getNightStaleMs, getRunsRoot, isDelegateCounted, isRunningNightRun, isRunStale, isWriteAllowedUnderGate as sharedIsWriteAllowedUnderGate, killProcessTree, listRunEntries, listUnsavedWorktreeEntries, makeModelHealthKey, mapRoleToSlotName, matchesRunConversation, pickLatestRun, readRepoGitSnapshot, readRunState, readZeeConfigCached as sharedReadZeeConfigCached, recordModelCooldown, redactSensitiveText, releaseDelegateDispatch, removeWorktreeFast, resolveDefaultMaxDelegates, resolveGitRoot, resolveRepoRunDir, resolveSafeWorktreeBranch, rollbackWorktreePaths, runStatus, sanitizeSlug, stripAnsiAndControl, isScoutRole, recordBlockedUnit, verifyWorkerReceipt, withRunStateLock } from "./lib-bridge.ts";
import { buildHudRun, createZeeHud, describeToolArgs, summarizeSubagentTask, type HudHostContext, type HudMode, type HudRun } from "./hud.ts";

export { resolveSafeWorktreeBranch };
export { renderHudLines, renderZeeHud, summarizeSubagentTask } from "./hud.ts";
export type ZeeMode = "off" | "auto" | "strict";
export type GateMode = "none" | "plan" | "review";

let customSpawner: typeof spawn | null = null;
export const setSubagentSpawner = (fn: typeof spawn | null): void => { customSpawner = fn; };

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_ROOT = path.resolve(EXTENSION_DIR, "..", "skills");
const ZEE_SKILL_DIR = path.join(SKILLS_ROOT, "zee");
const WORKER_GUARD_PATH = path.join(EXTENSION_DIR, "worker-guard.ts");

const ROLE_DEFAULT_TIMEOUT_MS: Record<string, number> = { scout: 240_000, judge: 240_000, verifier: 300_000, reviewer: 480_000, architect: 600_000, coder: 600_000, ui: 600_000 };
const [DEFAULT_SUBAGENT_TIMEOUT_MS, MAX_SUBAGENT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, TOOL_EXEC_IDLE_TIMEOUT_MS, THINKING_STREAM_TIMEOUT_MS] = [300_000, 1_800_000, 120_000, 180_000, 240_000];
const [HEARTBEAT_INTERVAL_MS, EXIT_CLOSE_GRACE_MS, MAX_STDERR_CHARS, DEFAULT_MAX_REPEAT_ERRORS, DEFAULT_COMMAND_FAILURE_LIMIT, DEFAULT_MAX_CONCURRENT_SUBAGENTS, MAX_ARGV_PROMPT_BYTES, MIN_ROLE_TIMEOUT_FLOOR_MS] = [10_000, 2_000, 65_536, 4, 5, 4, 8192, 120_000];
const ROLE_DEFAULT_IDLE_TIMEOUT_MS: Record<string, number> = { reviewer: 180_000 };

const READ_ONLY_AUDIT_ROLES = new Set(["scout", "architect", "judge", "verifier", "reviewer"]);
const BUILTIN_WORKER_ROLES = new Set(["scout", "architect", "ui", "coder", "verifier", "reviewer", "judge", "adversary"]);
const SAFE_TIMEOUT_ROLES = new Set(["scout", "judge", "verifier", "reviewer", "coder", "ui", "architect"]);
const STATIC_ZEE_SKILL_NAMES = ["zee", "zee-plan", "zee-help", "zee-restate", "zee-why", "zee-catchup", "zee-verify", "zee-review", "zee-interrogate", "zee-arena", "zee-prove", "zee-night", "zee-retro", "zee-automate", "zee-reframe", "zee-unslop", "zee-setup"];
const AUTO_WAKE_SKILL_NAMES = ["zee", "zee-why", "zee-catchup"] as const;
const WORKER_SENTINELS = ["[zee-worker]", "# zee Worker Standing Contract", "You are already running as a delegate"];

const BUNDLED_ZEE_SKILL_NAMES = (() => {
	const set = new Set<string>(STATIC_ZEE_SKILL_NAMES);
	try { for (const ent of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) if (ent.isDirectory()) set.add(ent.name.toLowerCase()); } catch {}
	return set;
})();

function parseSimpleFrontmatter(raw: string): Record<string, string> {
	const [out, match] = [{} as Record<string, string>, raw.match(/^(?:\ufeff)?---\r?\n([\s\S]*?)\r?\n---/)];
	if (match) for (const line of match[1].split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const [key, vRaw] = [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
		if (key) out[key] = /^(['"]).*\1$/.test(vRaw) ? vRaw.slice(1, -1) : vRaw;
	}
	return out;
}

let cachedBundledAutoSkills: Skill[] | null = null;
export function loadBundledAutoSkills(): Skill[] {
	if (!cachedBundledAutoSkills) {
		cachedBundledAutoSkills = [];
		for (const skillName of AUTO_WAKE_SKILL_NAMES) {
			const [baseDir, filePath] = [path.join(SKILLS_ROOT, skillName), path.join(SKILLS_ROOT, skillName, "SKILL.md")];
			try {
				const fm = parseSimpleFrontmatter(fs.readFileSync(filePath, "utf8"));
				const description = (fm.description || "").trim();
				if (description) cachedBundledAutoSkills.push({ name: (fm.name || skillName).trim(), description, filePath, baseDir, sourceInfo: { path: filePath, source: "zee-bundled", scope: "user", origin: "package", baseDir }, disableModelInvocation: fm["disable-model-invocation"] === "true" });
			} catch {}
		}
	}
	return cachedBundledAutoSkills.map((s) => ({ ...s, sourceInfo: { ...s.sourceInfo } }));
}

export function resolveEffectiveSubagentTimeout(role: string, requestedMs?: number): number {
	const r = String(role || "").trim().toLowerCase();
	let cand = typeof requestedMs === "number" && Number.isFinite(requestedMs) ? requestedMs : (ROLE_DEFAULT_TIMEOUT_MS[r] ?? DEFAULT_SUBAGENT_TIMEOUT_MS);
	if (process.env.ZEE_ALLOW_SHORT_TIMEOUT !== "1" && SAFE_TIMEOUT_ROLES.has(r)) cand = Math.max(MIN_ROLE_TIMEOUT_FLOOR_MS, cand);
	return Math.min(MAX_SUBAGENT_TIMEOUT_MS, Math.max(5000, cand));
}

export function expandBundledZeeSkill(skillName: string, args = ""): string {
	const [skillBaseDir, skillFilePath] = [path.join(SKILLS_ROOT, skillName), path.join(SKILLS_ROOT, skillName, "SKILL.md")];
	const body = fs.readFileSync(skillFilePath, "utf8").replace(/^(?:\ufeff)?---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	const block = `<skill name="${skillName}" location="${skillFilePath}">\nReferences are relative to ${skillBaseDir}.\nZee Core Root: ${ZEE_SKILL_DIR}\nZee Tool CLI: node "${path.join(ZEE_SKILL_DIR, "scripts", "zee-tool.mjs")}"\n\n${body}\n</skill>`;
	return String(args || "").trim() ? `${block}\n\n${String(args || "").trim()}` : block;
}

const containsWorkerSentinel = (text: string) => Boolean(text && WORKER_SENTINELS.some((m) => text.includes(m)));
const extractMessageText = (content: unknown): string => typeof content === "string" ? content : !Array.isArray(content) ? ""
	: content.filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string")).map((b) => b.text).join("\n");

function isSubagentSession(ctx: ExtensionContext, promptText?: string): boolean {
	if (process.env.ZEE_WORKER === "1" || (promptText && containsWorkerSentinel(promptText))) return true;
	for (const entry of ctx.sessionManager?.getBranch?.() || []) if (entry.type === "message" && entry.message?.role === "user") return containsWorkerSentinel(extractMessageText(entry.message.content));
	return false;
}

export const isWriteAllowedUnderGate = (rawPath: string, cwd: string, gateMode: Exclude<GateMode, "none">): boolean => sharedIsWriteAllowedUnderGate(rawPath, cwd, gateMode);
const readZeeCfg = (configPath?: string): Record<string, unknown> | null => { const l = sharedReadZeeConfigCached(configPath); return l.ok ? (l.value as Record<string, unknown> | null) : null; };
const isSingleFamilyFromConfig = (configPath?: string): boolean => { const c = readZeeCfg(configPath); return Boolean((c?.harnesses as Record<string, Record<string, unknown>> | undefined)?.pi?.singleFamily || c?.singleFamily); };

function collectPiBindingsFromConfig(configPath?: string): Array<{ providerInstanceId: string; model: string }> {
	const cfg = readZeeCfg(configPath);
	if (!cfg) return [];
	const [out, seen] = [[] as Array<{ providerInstanceId: string; model: string }>, new Set<string>()];
	const walk = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		if (Array.isArray(node)) return node.forEach(walk);
		const obj = node as Record<string, unknown>;
		const bObj = obj.bindings && typeof obj.bindings === "object" ? (obj.bindings as Record<string, unknown>) : null;
		if (bObj && Object.keys(bObj).length > 0) { if (bObj.pi) walk(bObj.pi); return; }
		const [p, m] = [typeof obj.providerInstanceId === "string" ? obj.providerInstanceId.trim() : "", typeof obj.model === "string" ? obj.model.trim() : ""];
		if (p && m && !seen.has(`${p}\0${m}`)) { seen.add(`${p}\0${m}`); out.push({ providerInstanceId: p, model: m }); }
		for (const [k, val] of Object.entries(obj)) if (k !== "bindings" && val && typeof val === "object") walk(val);
	};
	const hs = cfg.harnesses as Record<string, Record<string, unknown>> | undefined;
	[hs?.pi?.slots, cfg.slots, cfg.roles].forEach(walk);
	return out;
}

export function resolvePiProviderModel(rawProvider?: string, rawModel?: string, configPath?: string): { provider?: string; model?: string; normalized: boolean; notice?: string } {
	const [provider, model] = [rawProvider?.trim() || undefined, rawModel?.trim() || undefined];
	if (!provider && !model) return { provider, model, normalized: false };
	const bindings = collectPiBindingsFromConfig(configPath);
	const knownProviders = new Set(bindings.map((b) => b.providerInstanceId.toLowerCase()));
	const norm = (b: { providerInstanceId: string; model: string }, msg: string) => ({ provider: b.providerInstanceId, model: b.model, normalized: true, notice: `已按 zee-config.json 自动${msg}` });
	if (provider && model) {
		const [joined, lowM, lowP] = [`${provider}/${model}`.toLowerCase(), model.toLowerCase(), provider.toLowerCase()];
		const exact = bindings.find((b) => b.model.toLowerCase() === joined);
		if (exact) return norm(exact, `归一 -> ${exact.providerInstanceId}/${exact.model}`);
		if (knownProviders.size > 0 && !knownProviders.has(lowP)) {
			const byM = bindings.find((b) => b.model.toLowerCase() === lowM) || bindings.find((b) => b.model.toLowerCase().endsWith(`/${lowP}/${lowM}`)) || bindings.find((b) => b.model.toLowerCase().endsWith(`/${lowM}`));
			if (byM) return norm(byM, `纠偏 provider -> ${byM.providerInstanceId}`);
		}
		if (/^(vm|devin|codex|antigravity|claudeagent|remote-[a-z0-9_-]+)$/i.test(provider) && !knownProviders.has(lowP)) {
			throw new Error(`参数错误：provider="${provider}" 不是有效的 Pi provider ID（${knownProviders.size > 0 ? `可用 providerInstanceId：${[...knownProviders].join(", ")}` : "请查看 pi --list-models 第一列"}）。`);
		}
	} else if (!provider && model && bindings.length > 0) {
		const low = model.toLowerCase();
		const uniq = [...new Map(bindings.filter((b) => b.model.toLowerCase() === low || b.model.toLowerCase().endsWith(`/${low}`)).map((b) => [`${b.providerInstanceId}\0${b.model}`, b])).values()];
		if (uniq.length === 1) return norm(uniq[0], `补全 -> ${uniq[0].providerInstanceId}/${uniq[0].model}`);
	}
	return { provider, model, normalized: false };
}

export function reserveSubagentBudgetSlot(busDir: string, delegateId?: string, unitId?: string): { allowed: boolean; reserved: boolean; deduplicated: boolean; reason: string; blocked?: boolean; metrics?: Record<string, unknown> } | null {
	if (!busDir) return null;
	try {
		return withRunStateLock(busDir, (st: Record<string, unknown>, commit: () => unknown) => {
			const cleanId = delegateId?.trim() || "";
			const blocked = unitDispatchBlock(st, unitId);
			if (blocked) return { allowed: false, reserved: false, deduplicated: false, blocked: true, reason: "[UNIT_BLOCKED] " + blocked + "，请先核实执行环境和已有结果。" };
			const gate = checkBudgetGate(busDir, { state: st, delegateId: cleanId });
			if (gate?.allowed === false) return { allowed: false, reserved: false, deduplicated: false, reason: gate.reason || "[BUDGET_EXHAUSTED] 运行总线预算已达 100% 硬上限，停止派发新子代理，请立即合流交付。", metrics: gate.metrics };
			if (!countDelegateDispatch(st, cleanId)) return { allowed: true, reserved: false, deduplicated: true, reason: gate?.reason || "", metrics: gate?.metrics };
			commit();
			return { allowed: true, reserved: true, deduplicated: false, reason: gate?.reason || "", metrics: gate?.metrics ? { ...gate.metrics, delegatesDispatched: st.delegatesDispatched } : undefined };
		});
	} catch { return null; }
}

export function releaseSubagentBudgetSlot(busDir: string, delegateId?: string): boolean {
	const cleanId = delegateId?.trim() || "";
	if (!busDir || !cleanId) return false;
	try { return withRunStateLock(busDir, (st: Record<string, unknown>, commit: () => unknown) => { if (!releaseDelegateDispatch(st, cleanId)) return false; commit(); return true; }, { missing: false }); }
	catch { return false; }
}

export function recordSubagentBudgetAndCutoff(busDir: string, isAborted: boolean, delegateId?: string, usageDelta?: { cost?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; turns?: number }, opts?: { reserved?: boolean; recordUsageOnDedup?: boolean }): { dispatched: number; maxDelegates: number; cutoffAt: number; cutoffTriggered: boolean; deduplicated: boolean } | null {
	if (!busDir) return null;
	try {
		return withRunStateLock(busDir, (st: Record<string, unknown>, commit: () => unknown) => {
			const cleanId = delegateId?.trim() || "";
			const [alreadyCounted, preReserved] = [isDelegateCounted(st, cleanId), Boolean(opts?.reserved)];
			if (!alreadyCounted && !preReserved) countDelegateDispatch(st, cleanId);
			const dispatched = Number(st.delegatesDispatched) || 0;
			if (!alreadyCounted || preReserved || Boolean(opts?.recordUsageOnDedup)) {
				if (isAborted) st.abortedDelegates = (Number(st.abortedDelegates) || 0) + 1;
				if (usageDelta) addDelegateUsage(st, usageDelta);
				commit();
			}
			const { maxDelegates, cutoffAt } = deriveDelegateBudget(st);
			return { dispatched, maxDelegates, cutoffAt, cutoffTriggered: dispatched >= cutoffAt, deduplicated: alreadyCounted && !preReserved };
		});
	} catch { return null; }
}

export function persistPartialSalvage(busDir: string, role: string, rescuedText: string): string | undefined {
	if (!busDir || !rescuedText || rescuedText.length < 2048) return undefined;
	try {
		const artDir = path.join(busDir, "artifacts");
		fs.mkdirSync(artDir, { recursive: true });
		const fp = path.join(artDir, `partial-${sanitizeSlug(role)}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
		fs.writeFileSync(fp, `${redactSensitiveText(rescuedText)}\n`, "utf8");
		return fp;
	} catch { return undefined; }
}
const WT_ERR: Record<string, (e: { absRepo?: string; wtPath?: string }, b: string) => string> = {
	REPO_NOT_FOUND: (e) => `主仓库不存在：${e.absRepo}`,
	BASE_REF_NOT_FOUND: (_e, b) => `无法创建 worktree：基准引用 "${b}" 不存在（0→1 空仓请先执行 init-run --ensure-git 或创建首次提交）。`,
	WORKTREE_LOCKED: (e) => `worktree 正被活跃子代理占用，拒绝覆盖：${e.wtPath}`,
	WORKTREE_DIRTY: (e) => `worktree 目录存在未提交改动或被忽略的本地数据，拒绝覆盖：${e.wtPath}`,
};
function prepareAtomicWorktree(spec: { repoRoot: string; slug: string; lane: string; baseRef: string; branch?: string }) {
	try { return createOrReuseWorktree({ runsRoot: getRunsRoot(), ...spec, verifyCommit: true }); }
	catch (e: unknown) {
		const err = e as { code?: string; absRepo?: string; wtPath?: string };
		if (err.code && WT_ERR[err.code]) throw new Error(WT_ERR[err.code](err, spec.baseRef));
		throw e;
	}
}
export const readGitSnapshot = (cwd: string) => { const s = readRepoGitSnapshot(cwd, { forceShowUntracked: true }); return { isGit: s.isGit, head: s.head, statusLines: s.statusLines }; };
const parsePorcelainPaths = (line: string): string[] => {
	const b = line.length > 3 ? line.slice(3).trim() : "";
	return !b ? [] : (b.includes(" -> ") ? b.split(" -> ") : [b]).map((p) => p.replace(/^"|"$/g, "").trim()).filter(Boolean);
};
function expandUntrackedDirPaths(cwd: string, relDir: string): string[] {
	const fast = fastGitStatus(cwd, { untrackedAll: true, forceShowUntracked: true });
	if (fast?.isGitRepo) { const h = fast.entries.map((e) => e.file).filter((f) => f === relDir || f.startsWith(`${relDir}/`)); return h.length ? h : [relDir]; }
	try { const out = execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall", "--", relDir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split(/\r?\n/).filter((l) => l.trim()).flatMap(parsePorcelainPaths); return out.length ? out : [relDir]; } catch { return [relDir]; }
}

const inferGateFromZeeArgs = (args: string): GateMode => {
	const t = args.trim();
	return /^(?:plan|init)\b/i.test(t) && !/(?:--autopilot|直接实施|全自动|自动驾驶)/i.test(t) ? "plan" : /^(?:review|verify\s+run)\b/i.test(t) ? "review" : "none";
};

function isBenignReadOnlySearchCommand(toolName: string, rawArgsObj: unknown): boolean {
	if (toolName !== "bash" && toolName !== "powershell") return false;
	const cmd = rawArgsObj && typeof rawArgsObj === "object" && "command" in rawArgsObj ? String((rawArgsObj as { command?: unknown }).command ?? "").trim() : "";
	return /^(?:rg|grep|egrep|fgrep|diff|findstr|select-string|sls|git\s+(?:diff|grep|status|log))\b/i.test(cmd);
}

const BUILD_OR_TEST_CMD_RE = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|lint|check|verify)\b|\bnpx\s+(?:tsc|vitest|jest|playwright|mocha|eslint|biome)\b|\bnode\s+(?:--test\b|--check\b|[^\s]*verify-ctl\.mjs\b|[^\s]*blind-eval\.mjs\b)|\b(?:pytest|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|tsc|vitest|jest|mocha|ruff|mypy|gradle\s+(?:test|build)|mvn\s+(?:test|compile|package)|make\s+(?:test|build|check))\b/i;

export function normalizeBuildOrTestCommand(toolName: string, rawArgsObj: unknown): string | null {
	if ((toolName !== "bash" && toolName !== "powershell") || isBenignReadOnlySearchCommand(toolName, rawArgsObj)) return null;
	const raw = rawArgsObj && typeof rawArgsObj === "object" && "command" in rawArgsObj ? String((rawArgsObj as { command?: unknown }).command ?? "") : "";
	if (!raw.trim()) return null;
	const norm = raw.trim().replace(/\s+/g, " ").replace(/^(?:cd\s+[^&;|]+\s*(?:&&|;)\s*)+/i, "").replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, "").replace(/\s*(?:2>&1|\|\s*(?:head|tail)\b.*)$/i, "").trim();
	return norm && BUILD_OR_TEST_CMD_RE.test(norm) ? norm.toLowerCase() : null;
}

export function extractToolErrorSignature(result: unknown): string {
	if (result === undefined || result === null) return "generic_err";
	let [exitCode, rawText] = ["", typeof result === "string" ? result : ""];
	if (typeof result === "object") {
		const obj = result as Record<string, unknown>;
		if (obj.exitCode !== undefined && obj.exitCode !== null) exitCode = `exit=${obj.exitCode}`;
		else if (obj.code !== undefined && obj.code !== null && typeof obj.code !== "object") exitCode = `code=${obj.code}`;
		rawText = typeof obj.stderr === "string" && obj.stderr.trim() ? obj.stderr : typeof obj.error === "string" && obj.error.trim() ? obj.error : typeof obj.message === "string" && obj.message.trim() ? obj.message : obj.content !== undefined ? extractMessageText(obj.content) : typeof obj.output === "string" ? obj.output : "";
	}
	const cleanLines = stripAnsiAndControl(rawText).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	const chosen = cleanLines.find((l) => /\b(?:error|err|fail|failed|exception|assert|syntaxerror|typeerror|referenceerror|enoent|eaddrinuse)\b|✗|✖|FAIL/i.test(l)) || cleanLines[0] || "";
	const normLine = chosen.replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>").replace(/\b[0-9a-f]{7,40}\b/gi, "<hex>").replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>").replace(/\s+/g, " ").trim().slice(0, 120);
	return !exitCode && !normLine ? "generic_err" : [exitCode, normLine].filter(Boolean).join("|");
}

function summarizeStepTarget(toolName: string, rawArgsObj: unknown): string {
	if (!rawArgsObj || typeof rawArgsObj !== "object") return toolName;
	const a = rawArgsObj as Record<string, unknown>;
	for (const k of ["path", "file", "command", "pattern"]) {
		const v = a[k];
		if (typeof v === "string" && v.trim()) return `${toolName}:${k === "command" ? v.trim().replace(/\s+/g, " ").slice(0, 120) : v.trim()}`;
	}
	return toolName;
}

export function isAlternatingSixStepCycle(history: string[], requireAtLeastOneError = false): boolean {
	if (history.length < 6) return false;
	const [a, b, a2, b2, a3, b3] = history.slice(-6);
	return Boolean(a && b && a !== b && a === a2 && a === a3 && b === b2 && b === b3 && (!requireAtLeastOneError || a.endsWith(":ERR") || b.endsWith(":ERR")));
}

type RunEntry = { state: Record<string, unknown>; runDir: string; slug: string; statePath: string; tsMs: number };

function findLatestActiveRun(cwd: string, accept: (st: Record<string, unknown>) => boolean): { st: Record<string, unknown>; runDir: string; slug: string } | null {
	if (!cwd) return null;
	try {
		const [maxAgeMs, now] = [getNightStaleMs(), Date.now()];
		const latest = pickLatestRun(listRunEntries({ repoPaths: [cwd] }), (e: RunEntry) => ACTIVE_RUN_STATUSES.has(runStatus(e.state)) && accept(e.state) && !isRunStale(e, maxAgeMs, now)) as RunEntry | null;
		return latest ? { st: latest.state, runDir: latest.runDir, slug: latest.slug } : null;
	} catch { return null; }
}

export function findUnfinishedNightRun(cwd: string, sessionId?: string): { slug: string; resumeNext: string | null } | null {
	const hit = findLatestActiveRun(cwd, (st) => isRunningNightRun(st) && matchesRunConversation(st, sessionId, "reminder"));
	return !hit || fs.existsSync(path.join(hit.runDir, "morning-report.md")) ? null : { slug: String(hit.st.slug || hit.slug), resumeNext: (hit.st.resumeNext as string | null | undefined) ?? null };
}

export interface ActiveUnitProgress { slug: string; currentUnitId: string | null; done: number; total: number; label: string; }

function unitProgressOf(slug: string, units: Array<{ id?: unknown; status?: unknown }>): ActiveUnitProgress {
	const statusOf = (u: { status?: unknown }) => String(u?.status || "").toLowerCase();
	const done = units.filter((u) => statusOf(u) === "done" || statusOf(u) === "completed").length;
	const active = units.find((u) => statusOf(u) === "in_progress") || units.find((u) => statusOf(u) === "pending") || null;
	const currentUnitId = active?.id ? String(active.id) : null;
	return { slug, currentUnitId, done, total: units.length, label: currentUnitId ? `${currentUnitId}(${done}/${units.length})` : `${done}/${units.length}` };
}

export const deriveUnitProgressFromHudRun = (run: HudRun | null): ActiveUnitProgress | null => run && Array.isArray(run.units) && run.units.length > 0 ? unitProgressOf(run.slug, run.units) : null;
export const readActiveHudRun = (cwd: string): HudRun | null => { const f = findLatestActiveRun(cwd, () => true); return f ? buildHudRun(f.st, f.runDir, f.slug) : null; };
export function readActiveRunUnitProgress(cwd: string): ActiveUnitProgress | null {
	const found = findLatestActiveRun(cwd, (s) => Array.isArray(s.units) && s.units.length > 0);
	return found ? unitProgressOf((found.st as { slug?: string }).slug || found.slug, (found.st as { units: Array<{ id?: string; status?: string }> }).units) : null;
}

export function formatZeeStatusBadge({ routingMode, writeGate, activeSubagents = 0, unitProgress = null, nightWarning = false }: { routingMode: ZeeMode; writeGate: GateMode; activeSubagents?: number; unitProgress?: ActiveUnitProgress | null; nightWarning?: boolean }): string | undefined {
	const base = writeGate !== "none" ? `zee:${writeGate === "plan" ? "plan🔒" : "rev🔒"}` : nightWarning ? "zee:night⚠" : routingMode === "off" ? undefined : `zee:${routingMode}`;
	return !base ? undefined : [base, activeSubagents > 0 ? `sub:${activeSubagents}` : "", unitProgress?.label || ""].filter(Boolean).join(" ");
}

function readRecentDecisionLines(busDir: string, limit = 3): string[] {
	try {
		return fs.readFileSync(path.join(busDir, "decisions.tsv"), "utf8").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("ts\t")).slice(-limit)
			.map((row) => { const c = row.split("\t"); const res = (c[6] || "").slice(0, 32); return `decision: ${c[1] || "-"}·${c[2] || "-"} ${(c[3] || "").slice(0, 72)}${res ? ` -> ${res}` : ""}`; });
	} catch { return []; }
}

export function buildCompactPickupCapsule(busDir: string, st: Record<string, unknown>, writeGate: GateMode): string {
	const [slug, mode, status] = [String(st.slug || path.basename(busDir)), String(st.mode || "standard"), String(st.status || "running")];
	const units = Array.isArray(st.units) ? (st.units as Array<Record<string, unknown>>) : [];
	const doneCount = units.filter((u) => ["done", "completed", "passed"].includes(String(u?.status || "").toLowerCase())).length;
	const activeIds = units.filter((u) => ["in_progress", "running"].includes(String(u?.status || "").toLowerCase())).map((u) => String(u.id || "")).filter(Boolean);
	const readyBatch = Array.isArray(st.readyParallelBatch) ? st.readyParallelBatch.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
	const budget = (st.budget && typeof st.budget === "object" ? st.budget : {}) as Record<string, unknown>;
	const maxDelegates = Math.max(1, Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(mode));
	const costUsd = Number(((st.usage && typeof st.usage === "object" ? st.usage : {}) as Record<string, unknown>).costUsd) || 0;
	const lines = [
		"[zee-compact-pickup] 活跃运行总线上下文胶囊",
		`busDir: ${busDir} | slug: ${slug} | mode: ${mode} | status: ${status} | writeGate: ${writeGate}`,
		`units: ${doneCount}/${units.length} done${activeIds.length ? ` (active:${activeIds.join(",")})` : ""}${readyBatch.length ? ` | readyBatch=[${readyBatch.join(",")}]` : ""}${st.allRemainingBlocked === true ? " | BLOCKED:allRemainingBlocked=true" : ""}`,
		`budget: delegates=${Number(st.delegatesDispatched) || 0}/${maxDelegates}${costUsd > 0 ? ` | cost=$${costUsd.toFixed(3)}` : ""}${typeof st.predicate === "string" && st.predicate.trim() ? ` | predicate=${st.predicate.trim().slice(0, 60)}` : ""}${typeof st.resumeNext === "string" && st.resumeNext.trim() ? ` | resumeNext=${st.resumeNext.trim()}` : ""}`,
		...readRecentDecisionLines(busDir, 3),
	];
	return redactSensitiveText(lines.slice(0, 8).join("\n"));
}

const buildZeeSection = (mode: Exclude<ZeeMode, "off">) => [
	"## zee 个人主厨自动驾驶路由",
	mode === "strict"
		? `- Mode: **STRICT**（非闲聊工程任务须先加载 \`${ZEE_SKILL_DIR}/SKILL.md\` 并全自动交付）`
		: `- Mode: **AUTO**（纯问答直答；创建项目/新增需求/修改设计/Bug修复/性能迭代自动加载 \`${ZEE_SKILL_DIR}/SKILL.md\` 零干扰推进到底）`,
	"- **Skills & Subagents**: 自动唤醒技能（`zee` / `zee-why` / `zee-catchup`）已通过 `<available_skills>` 去重注入，其余显式单刀仅在用户输入 `/zee-*` 命令时激活；并发/隔离派发统一调用 `zee_subagent`（传递 `role`, `provider`, `model`, `thinkingLevel`, `worktree`, `authorFamily`）。",
].join("\n");

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const envBin = process.env.ZEE_PI_BIN?.trim();
	if (envBin) return /\.(?:mjs|cjs|js|ts)$/i.test(envBin) ? { command: process.execPath, args: [envBin, ...args] } : { command: envBin, args };
	const cur = process.argv[1];
	const isBunVirt = cur !== undefined && (cur.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(cur));
	if (cur && !isBunVirt && (cur.includes("pi-coding-agent") || path.basename(cur).replace(/\.[^.]+$/, "") === "pi") && fs.existsSync(cur)) return { command: process.execPath, args: [cur, ...args] };
	const execName = path.basename(process.execPath).toLowerCase();
	return !/^(node|bun)(\.exe)?$/.test(execName) && execName.includes("pi") ? { command: process.execPath, args } : { command: "pi", args };
}

const truncateSubagentOutput = (output: string): string => {
	const init = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	return init.truncated ? `${init.content}\n\n[输出已截断：省略 ${init.totalBytes - init.outputBytes} 字节，完整内容请通过总线文件传递]` : output;
};

const optStr = (description?: string) => Type.Optional(Type.String(description ? { description } : undefined));
const ZeeWorktreeSpecSchema = Type.Object({ repoRoot: Type.String(), slug: Type.String(), lane: Type.String(), baseRef: Type.String(), branch: optStr(), autoCleanup: Type.Optional(Type.Boolean()) }, { additionalProperties: false });
const ZeeSubagentParams = Type.Object({
	task: Type.String({ description: "完整子代理任务提示词（内置角色将自动前置角色契约与项目门禁）" }),
	role: optStr("角色标识（scout / architect / ui / coder / verifier / reviewer / judge）"),
	unitId: optStr("本次计划单元 id，优先于 worktree.lane，无 worktree 时也可用"),
	provider: optStr("模型提供方 ID（必须与 model 同传，切勿传路径前缀如 vm/devin/codex）"),
	model: optStr("目标模型 ID 或 provider/model"),
	authorFamily: optStr("当 role='reviewer'/'judge'/'adversary' 时传入作者家族（省略时自动以父会话模型家族兜底），拦截同家族自审"),
	thinkingLevel: Type.Optional(Type.Union(["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((v) => Type.Literal(v)), { description: "思考强度" })),
	tools: Type.Optional(Type.Array(Type.String(), { description: "最小权限工具白名单（按 role 硬兜底裁剪）" })),
	cwd: optStr("可选工作目录"), busDir: optStr("运行总线绝对路径（缺省时自动绑定当前活跃运行总线）"), worktree: Type.Optional(ZeeWorktreeSpecSchema),
	timeoutMs: Type.Optional(Type.Number({ minimum: 5000, maximum: MAX_SUBAGENT_TIMEOUT_MS, description: "墙钟超时(ms)；推荐省略以使用角色默认值" })),
	idleTimeoutMs: Type.Optional(Type.Number({ minimum: 15000, maximum: 600000 })), maxRepeatToolErrors: Type.Optional(Type.Number({ minimum: 2, maximum: 10 })),
	commandFailureLimit: Type.Optional(Type.Number({ minimum: 2, maximum: 20, description: "同一构建/测试命令连续相同报错的早停阈值（默认 5）" })),
	delegateId: optStr("可选幂等派发 ID（与 resolve-model --delegate-id 对齐，避免双端重复扣预算）"),
	includeSkills: Type.Optional(Type.Boolean()), bypassCooldown: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

const ALLOWED_SUBAGENT_PARAM_KEYS = new Set(Object.keys((ZeeSubagentParams as { properties?: Record<string, unknown> }).properties ?? {}));
const ALLOWED_WORKTREE_PARAM_KEYS = new Set(Object.keys((ZeeWorktreeSpecSchema as { properties?: Record<string, unknown> }).properties ?? {}));
interface SubagentDetails { role: string; provider?: string; model?: string; thinkingLevel?: string; tools?: string[]; cwd: string; worktreePath?: string; branch?: string; worktreeCleaned?: boolean; worktreePreservedReason?: string; mountedNodeModules?: boolean; partialArtifactPath?: string; budgetCutoffTriggered?: boolean; budgetExhausted?: boolean; cooldownSwitchedFrom?: string; receipt?: unknown; unitReport?: "recorded" | "stale" | "manual"; execution?: ReturnType<ReturnType<typeof createExecutionTrace>["summary"]>; status: "running" | "completed" | "blocked" | "failed" | "aborted" | "timeout" | "idle_timeout" | "stagnancy_loop"; exitCode: number | null; stopReason?: string; errorMessage?: string; roleViolation?: boolean; lastActions: string[]; usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number }; }

const PLAN_UNLOCK_RE = /^(?:(?:解锁|解除锁定|开始写代码|开始实现|开始实施|执行计划|按推荐|按计划|直接实施|直接开始|开始吧|开始干|实施吧|可以开始|好的?[,，。!\s]*(?:开始|实施|改|做|执行|按推荐|按计划))|(?:lgtm|proceed|go ahead|implement|approve|ship it)\b)/i;
const REVIEW_SKILLS = new Set(["zee-review", "zee-interrogate", "zee-why", "zee-catchup", "zee-help", "zee-restate"]);

const resolveSkillGate = (sName: string, sArgs: string): GateMode =>
	sName === "zee-plan" ? "plan" : REVIEW_SKILLS.has(sName) ? "review" : sName === "zee-verify" ? (/^run\b/i.test(sArgs) ? "review" : "none") : sName === "zee" ? inferGateFromZeeArgs(sArgs) : "none";

const comp = (...items: [string, string][]) => items.map(([value, label]) => ({ value, label }));
const SKILL_CMDS: Array<[string, string, GateMode | ((a: string) => GateMode), Array<{ value: string; label: string }>?]> = [
	["zee", "个人主厨全自动研发入口（建项/新需求/改设计/修Bug/性能迭代 + 9 份按需剧本）", inferGateFromZeeArgs],
	["zee-plan", "先查代码与原型探针再极简提问，产出可执行计划与原子 units（带 plan 锁）", "plan"],
	["zee-help", "不知道用哪个技能、怎么写需求、跑偏怎么救时问它：只回答并给示例话术，不开工", "review"],
	["zee-restate", "用自己的话复述你的目标和要解决的问题，确认理解没错再开工（只复述不执行）", "review"],
	["zee-why", "只读溯源：从提交、PR 与决策记录回答“为什么这样写”（带引用，标注推断）", "review"],
	["zee-catchup", "只读进度速览：大白话讲清做了什么、哪些等你拍板；plain 把上一条回复说成人话", "review", comp(["plain", "plain — 把上一条回复用大白话重讲"])],
	["zee-verify", "项目实机验证全生命周期：init / maintain / run（含 --fuzz）", (a) => (/^run\b/i.test(a.trim()) ? "review" : "none"), comp(["run", "run — 执行实机验证 + gate-tamper-diff（默认）"], ["run --fuzz", "run --fuzz — 实机验证 + 限时边界探索压测"], ["init", "init — 读仓生成并自跑验真 .agents/verify-ctl.mjs"], ["maintain", "maintain — 核对入口漂移并串行复跑保鲜"])],
	["zee-review", "只读跨家族实证对抗审查与爆炸半径校验", "review", comp(["--strict", "--strict — 隔离沙盒 + 跨家族实证对抗审查（默认）"], ["--quick", "--quick — 聚焦 diff 轻量单轮快审"])],
	["zee-interrogate", "多家族异构 adversary 隔离沙盒对抗拷问，只保留复跑实证的发现（只报告不修复）", "review"],
	["zee-arena", "多家族模型各做一版，跨家族盲评选底子，手工嫁接亮点后实机验证", "none"],
	["zee-prove", "形式化验证：为关键承诺建可穷举重跑的项目内校验技能，或 maintain 在代码变更后保鲜", "none", comp(["maintain", "maintain — 复核已有形式化校验是否仍与代码同步"])],
	["zee-night", "个人主厨无人值守过夜模式（本地隔离分支 + 3 分钟中文晨报）", "none"],
	["zee-retro", "实证复盘 + 4 级环境固化阶梯（架构/Lint/测试/文档 + 园艺队列 + Bite Proof）", "none"],
	["zee-automate", "从本工作区历史会话与极简提问提炼你的习惯，生成或更新个人 <handle>-mode 技能", "none"],
	["zee-reframe", "教行内专家术语与邻近领域说法，用新术语重写需求并产出 GLOSSARY 片段", "none"],
	["zee-unslop", "中英文去 AI 腔改写（稳定编号规则，保留原意与语气）", "none"],
	["zee-setup", "按能力梯队为当前宿主配置 fast / workhorse / adversary 三槽位（单宿主隔离）", "none"],
];

export default function zeeExtension(pi: ExtensionAPI) {
	const parseModeFlag = (): ZeeMode => { const r = String(pi.getFlag("zee-mode") ?? "").trim().toLowerCase(); return r === "auto" || r === "strict" || r === "off" ? r : "auto"; };
	let [routingMode, writeGate, hudMode] = [parseModeFlag(), "none" as GateMode, "auto" as HudMode];
	let [gatePreSnapshot, gateDirtyWarnedThisRun, nightContinuationCount, activeSubagents, inFlightSlots, lastInvalidProjectConfigWarn] = [null as Set<string> | null, false, 0, 0, 0, ""];

	const slotWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; cleanup?: () => void }> = [];
	const getMaxConcurrent = () => { const n = Number(process.env.ZEE_MAX_CONCURRENT_SUBAGENTS); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_MAX_CONCURRENT_SUBAGENTS; };
	const acquireConcurrencySlot = (signal: AbortSignal | undefined, roleLabel: string): Promise<void> => {
		if (signal?.aborted) return Promise.reject(new Error(`[zee_subagent:${roleLabel}] 排队等待并发槽位前已被取消。`));
		if (inFlightSlots < getMaxConcurrent()) { inFlightSlots++; return Promise.resolve(); }
		return new Promise<void>((resolve, reject) => {
			const waiter: { resolve: () => void; reject: (err: Error) => void; cleanup?: () => void } = { resolve, reject };
			if (signal) {
				const onAbort = () => { const idx = slotWaiters.indexOf(waiter); if (idx >= 0) slotWaiters.splice(idx, 1); reject(new Error(`[zee_subagent:${roleLabel}] 排队等待并发槽位时已被取消。`)); };
				waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
				signal.addEventListener("abort", onAbort, { once: true });
			}
			slotWaiters.push(waiter);
		});
	};
	const releaseConcurrencySlot = () => {
		inFlightSlots = Math.max(0, inFlightSlots - 1);
		const limit = getMaxConcurrent();
		while (slotWaiters.length > 0 && inFlightSlots < limit) { const next = slotWaiters.shift()!; next.cleanup?.(); inFlightSlots++; next.resolve(); }
	};

	const hud = createZeeHud({ readRun: (cwd) => readActiveHudRun(cwd), getState: () => ({ routingMode, writeGate }) });
	const isSilent = (ctx: ExtensionContext) => process.env.ZEE_WORKER === "1" || !ctx.hasUI || ["print", "json"].includes(String((ctx as { mode?: unknown }).mode));
	const notify = (ctx: ExtensionContext, msg: string, level: "info" | "warning") => { if (!isSilent(ctx)) ctx.ui.notify(msg, level); };
	const captureGateSnapshot = (cwd: string) => { const snap = readGitSnapshot(cwd); return snap.isGit ? new Set(snap.statusLines) : null; };

	const updateStatusBar = (ctx: ExtensionContext, nightWarning = false, forceRefresh = false) => {
		if (isSilent(ctx)) return;
		ctx.ui.setStatus("zee-mode", formatZeeStatusBadge({ routingMode, writeGate, activeSubagents, unitProgress: deriveUnitProgressFromHudRun(hud.refreshRun(ctx.cwd, forceRefresh)), nightWarning }));
		hud.attach(ctx as unknown as HudHostContext, { nightWarning, force: false });
	};
	const setHudMode = (next: HudMode, ctx: ExtensionContext, persist = true) => { hudMode = next; hud.setMode(next); if (persist) pi.appendEntry("zee-hud", { mode: next }); updateStatusBar(ctx); };
	const setMode = (next: ZeeMode, ctx: ExtensionContext, persist = true) => { routingMode = next; if (persist) pi.appendEntry("zee-mode", { mode: next }); updateStatusBar(ctx); };
	const setGate = (next: GateMode, ctx: ExtensionContext, persist = true) => {
		const changed = writeGate !== next;
		writeGate = next;
		gatePreSnapshot = next === "none" ? null : (changed || gatePreSnapshot === null ? captureGateSnapshot(ctx.cwd) : gatePreSnapshot);
		if (persist) pi.appendEntry("zee-gate", { gate: next });
		updateStatusBar(ctx);
	};

	const restoreState = (ctx: ExtensionContext) => {
		let [nextMode, nextGate, nextHud] = [null as ZeeMode | null, null as GateMode | null, null as HudMode | null];
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0 && !(nextMode && nextGate && nextHud); i--) {
			const e = branch[i] as { type?: string; customType?: string; data?: { mode?: unknown; gate?: unknown } };
			if (e.type !== "custom" || !e.data) continue;
			const [m, g] = [String(e.data.mode ?? "").toLowerCase(), String(e.data.gate ?? "").toLowerCase()];
			if (!nextMode && e.customType === "zee-mode" && (m === "off" || m === "auto" || m === "strict")) nextMode = m;
			else if (!nextGate && e.customType === "zee-gate" && (g === "none" || g === "plan" || g === "review" || g === "init-design")) nextGate = g === "init-design" ? "plan" : g;
			else if (!nextHud && e.customType === "zee-hud" && (m === "auto" || m === "on" || m === "off")) nextHud = m;
		}
		routingMode = nextMode ?? parseModeFlag(); writeGate = nextGate ?? "none"; hudMode = nextHud ?? "auto";
		hud.setMode(hudMode);
		gatePreSnapshot = writeGate !== "none" ? captureGateSnapshot(ctx.cwd) : null;
		gateDirtyWarnedThisRun = false; nightContinuationCount = 0;
		updateStatusBar(ctx, false, true);
	};

	const checkAndAdvanceGateDirtySnapshot = (ctx: ExtensionContext): string | null => {
		if (writeGate === "none" || !gatePreSnapshot) return null;
		const postSnap = readGitSnapshot(ctx.cwd);
		if (!postSnap.isGit) return null;
		const unexpected: string[] = [];
		for (const line of postSnap.statusLines) {
			if (gatePreSnapshot.has(line) || line.trim() === "?? node_modules" || line.trim() === "?? node_modules/") continue;
			for (const rel of parsePorcelainPaths(line)) {
				for (const p of line.startsWith("?? ") && rel.endsWith("/") && rel !== "node_modules/" ? expandUntrackedDirPaths(ctx.cwd, rel.replace(/\/+$/, "")) : [rel]) {
					if (!sharedIsWriteAllowedUnderGate(p, ctx.cwd, writeGate)) unexpected.push(p);
				}
			}
		}
		gatePreSnapshot = new Set(postSnap.statusLines);
		if (!unexpected.length) return null;
		const uniq = [...new Set(unexpected)];
		return `[zee-${writeGate}🔒] 检测到保护锁期间新增非白名单仓库改动（可能由终端命令写入）：${uniq.slice(0, 5).join(", ")}${uniq.length > 5 ? ` (+${uniq.length - 5})` : ""}。请确认是否需要回滚。`;
	};

	pi.registerFlag("zee-mode", { type: "string", description: "启动时启用 zee 自动路由模式：auto（默认） | strict | off" });
	pi.on("session_start", (_e, ctx) => restoreState(ctx));
	pi.on("session_tree", (_e, ctx) => restoreState(ctx));
	pi.on("session_compact", (_e, ctx) => {
		if (isSubagentSession(ctx)) return;
		const active = findLatestActiveRun(ctx.cwd, (st) => matchesRunConversation(st, String(ctx.sessionManager?.getSessionId?.() || "").trim(), "visible"));
		if (active) pi.sendMessage?.({ customType: "zee-compact-pickup", content: buildCompactPickupCapsule(active.runDir, active.st, writeGate), display: false }, { triggerTurn: false, deliverAs: "nextTurn" });
	});
	pi.on("session_shutdown", (_e, ctx) => { hud.dispose(); if (!isSilent(ctx)) ctx.ui.setStatus("zee-mode", undefined); });

	pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx) => {
		if (isSubagentSession(ctx) || event.outcome !== "completed") return undefined;
		if (writeGate !== "none") {
			const warn = checkAndAdvanceGateDirtySnapshot(ctx);
			if (warn && !gateDirtyWarnedThisRun) {
				gateDirtyWarnedThisRun = true;
				if (isSilent(ctx)) return { entries: [{ type: "custom_message", customType: "zee-gate-dirty", content: warn, display: true }], continue: true };
				ctx.ui.notify(warn, "warning");
			}
			return undefined;
		}
		const sid = String(ctx.sessionManager?.getSessionId?.() || "").trim();
		const nightRun = findLatestActiveRun(ctx.cwd, (st) => isRunningNightRun(st) && matchesRunConversation(st, sid, "owner"));
		if (!nightRun) return undefined;
		const res = evaluateNightContinuation({ busDir: nightRun.runDir, state: nightRun.st, cwd: ctx.cwd, executionNum: nightContinuationCount });
		if (res?.shouldContinue === true) { nightContinuationCount++; return { entries: [{ type: "custom_message", customType: "zee-night-continue", content: res.reason, display: true }], continue: true }; }
		return undefined;
	});

	pi.on("agent_settled", (_e, ctx) => {
		if (writeGate !== "none") { const warn = checkAndAdvanceGateDirtySnapshot(ctx); if (warn) notify(ctx, warn, "warning"); }
		if (writeGate === "review") setGate("none", ctx);
		if (isSilent(ctx)) return;
		const unfinished = findUnfinishedNightRun(ctx.cwd, String(ctx.sessionManager?.getSessionId?.() || "").trim());
		if (unfinished && writeGate === "none") {
			updateStatusBar(ctx, true, true);
			ctx.ui.notify(`[zee-night] 过夜任务 (${unfinished.slug}) 仍处于 running 且尚未输出 morning-report.md${unfinished.resumeNext ? `（resumeNext=${unfinished.resumeNext}）` : ""}，请收尾并生成晨报。`, "warning");
		} else updateStatusBar(ctx, false, true);
	});

	pi.on("tool_result", (event, ctx) => {
		const tn = String((event as { toolName?: unknown } | undefined)?.toolName ?? "").trim().toLowerCase();
		if (tn === "bash" || tn === "powershell" || tn === "zee_subagent") updateStatusBar(ctx, false, true);
	});

	pi.on("before_agent_start", (event: BeforeAgentStartEvent, ctx) => {
		const promptTrimmed = (event.messageType === "user" ? event.prompt || "" : "").trim();
		if (event.messageType === "user") {
			nightContinuationCount = 0; gateDirtyWarnedThisRun = false;
			const sm = promptTrimmed.match(/^<skill\s+name="(zee(?:-[a-z-]+)?)"(?=[\s>])[\s\S]*?\n<\/skill>([\s\S]*)$/i);
			const slash = !sm ? promptTrimmed.match(/^\/(?:skill:)?(zee(?:-[a-z-]+)?)(?:\s+([\s\S]*))?$/i) : null;
			const hitName = (sm?.[1] || slash?.[1] || "").toLowerCase();
			if (sm || (slash && STATIC_ZEE_SKILL_NAMES.includes(hitName))) {
				const nextGate = resolveSkillGate(hitName, (sm ? sm[2] : slash![2] || "").trim());
				if (writeGate !== nextGate) setGate(nextGate, ctx);
			} else if (writeGate === "plan" && PLAN_UNLOCK_RE.test(promptTrimmed)) setGate("none", ctx);
		}
		const subagentCtx = isSubagentSession(ctx, event.messageType === "user" ? event.prompt : undefined);
		if (Array.isArray(event?.systemPromptOptions?.skills)) {
			const list = event.systemPromptOptions.skills;
			const filtered = list.filter((s) => !s || !BUNDLED_ZEE_SKILL_NAMES.has(String(s.name || "").trim().toLowerCase()));
			if (!subagentCtx && routingMode !== "off") filtered.push(...loadBundledAutoSkills());
			list.splice(0, list.length, ...filtered);
		}
		const sections = event.systemPromptOptions?.sections;
		if (sections) { if (subagentCtx || routingMode === "off") delete sections.zee; else sections.zee = buildZeeSection(routingMode); }
		return undefined;
	});

	const notifyInvalidConfig = (cwd: string, ctx: ExtensionContext) => {
		const warn = getInvalidProjectConfigWarning(cwd);
		if (!warn) { lastInvalidProjectConfigWarn = ""; return; }
		if (warn !== lastInvalidProjectConfigWarn) { lastInvalidProjectConfigWarn = warn; notify(ctx, warn, "warning"); }
	};

	pi.on("tool_call", (event, ctx) => {
		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			notifyInvalidConfig(ctx.cwd, ctx);
			const cmd = String((event.input as { command?: unknown } | undefined)?.command ?? "");
			const deny = checkProjectDenyCommands(cmd, ctx.cwd);
			if (deny) { notify(ctx, deny, "warning"); return { block: true, reason: deny }; }
			const dest = evaluateDestructiveCommand(cmd, ctx.cwd);
			if (dest) { const reason = `[zee 安全护栏] ${dest.reason}，已自动拦截。请由用户在终端亲自确认执行。`; notify(ctx, reason, "warning"); return { block: true, reason }; }
		} else if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			notifyInvalidConfig(ctx.cwd, ctx);
			if (writeGate !== "none") {
				const rawPath = String((event.input as { path?: unknown } | undefined)?.path ?? "");
				if (!sharedIsWriteAllowedUnderGate(rawPath, ctx.cwd, writeGate)) {
					const reason = `当前处于 zee-${writeGate} 保护锁，禁止修改 "${rawPath}"。如需写代码请回复“开始实施”或调用 /zee 执行计划。`;
					notify(ctx, reason, "warning"); return { block: true, reason };
				}
			}
		}
		return undefined;
	});

	const filterComp = (items: Array<{ value: string; label: string }>) => (p: string) => items.filter((i) => !p.trim() || i.value.startsWith(p.trim().toLowerCase()));
	const regSkills = (entries: typeof SKILL_CMDS) => {
		for (const [name, description, nextGate, completions] of entries) {
			pi.registerCommand(name, {
				description, ...(completions ? { getArgumentCompletions: filterComp(completions) } : {}),
				handler: async (args, ctx) => {
					const gate = typeof nextGate === "function" ? nextGate(args) : nextGate;
					setGate(gate, ctx);
					const tail = gate === "plan" ? "\n\n[zee-gate: plan] 写保护锁已激活（禁止写业务源码，仅允许写计划/设计文档、GLOSSARY/ADR、总线或 /tmp/zee-*，由 tool_call 物理强制）。" : gate === "review" ? "\n\n[zee-gate: review] 只读审查保护锁已激活（禁止修改仓库文件，由 tool_call 物理强制）。" : "";
					pi.sendUserMessage(`${expandBundledZeeSkill(name, args)}${tail}`, { expandPromptTemplates: false, deliverAs: "followUp" });
				},
			});
		}
	};
	regSkills(SKILL_CMDS.slice(0, 5));

	pi.registerCommand("zee-mode", {
		description: "切换 zee 自动路由模式：auto（默认） | strict | off | status",
		getArgumentCompletions: filterComp([{ value: "auto", label: "auto — 智能自动驾驶路由（默认，简单直答，工程任务直通）" }, { value: "strict", label: "strict — 严格编排模式" }, { value: "off", label: "off — 关闭自动路由" }, { value: "status", label: "status — 查看当前状态" }]),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg || arg === "status") {
				const p = readActiveRunUnitProgress(ctx.cwd);
				notify(ctx, `zee 当前模式：${routingMode} | 写保护锁：${writeGate} | 运行中子代理：${activeSubagents}${p ? ` | 单元进度：${p.label}` : ""}`, "info");
			} else if (arg === "off" || arg === "auto" || arg === "strict") { setMode(arg, ctx); notify(ctx, `zee 模式已切换为：${arg}`, "info"); }
			else notify(ctx, "用法：/zee-mode auto | strict | off | status", "warning");
		},
	});

	pi.registerCommand("zee-hud", {
		description: "zee Todo 面板：auto（有任务/子代理时显示，默认） | on | off | status",
		getArgumentCompletions: filterComp([{ value: "auto", label: "auto — 有活动运行或子代理时自动展开（默认）" }, { value: "on", label: "on — 常驻显示（空闲也显示）" }, { value: "off", label: "off — 隐藏面板（保留状态栏徽标）" }, { value: "status", label: "status — 输出当前 HUD 文本快照" }]),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "auto" || arg === "on" || arg === "off") { setHudMode(arg, ctx); notify(ctx, `zee HUD 已切换为：${arg}`, "info"); }
			else if (arg === "toggle" || (!arg && hudMode === "off")) { setHudMode(hudMode === "off" ? "on" : "off", ctx); notify(ctx, `zee HUD 已切换为：${hudMode}`, "info"); }
			else if (!arg || arg === "status") { if (!isSilent(ctx)) { updateStatusBar(ctx, false, true); ctx.ui.notify(`zee HUD 模式：${hudMode}\n${hud.render(100).join("\n")}`, "info"); } }
			else notify(ctx, "用法：/zee-hud auto | on | off | status", "warning");
		},
	});
	regSkills(SKILL_CMDS.slice(5));

	pi.registerTool({
		name: "zee_subagent",
		label: "zee 子代理",
		description: "在隔离 Pi 子进程中执行单个 zee 角色任务（-ne -e worker-guard.ts + ZEE_WORKER=1、429/5xx 跨会话熔断 0ms 切备免扣预算、10s 心跳、原子 worktree + junction node_modules、>2KB 抢救、70% 截断与同家族审查硬拦截）。",
		promptSnippet: "Delegate an isolated zee worker with explicit role, provider, model, thinkingLevel, worktree, and authorFamily",
		executionMode: "parallel",
		parameters: ZeeSubagentParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (process.env.ZEE_WORKER === "1") throw new Error("禁止递归派发：当前进程已是 zee 子代理（ZEE_WORKER=1）。");
			if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("参数错误：zee_subagent 参数必须是对象。");
			for (const k of Object.keys(params as Record<string, unknown>)) if (!ALLOWED_SUBAGENT_PARAM_KEYS.has(k)) throw new Error(`参数错误：zee_subagent 不支持未知字段 "${k}"（请检查是否将 authorFamily 等字段名拼错）。`);
			if (params.worktree && typeof params.worktree === "object") {
				for (const wk of Object.keys(params.worktree as Record<string, unknown>)) if (!ALLOWED_WORKTREE_PARAM_KEYS.has(wk)) throw new Error(`参数错误：zee_subagent.worktree 不支持未知字段 "${wk}"。`);
			}
			if (params.provider && !params.model) throw new Error("参数错误：指定 provider 时必须同时提供 model。");

			const resolvedTarget = resolvePiProviderModel(params.provider, params.model);
			let [effectiveProvider, effectiveModel] = [resolvedTarget.provider, resolvedTarget.model];
			const role = (params.role?.trim() || "worker").toLowerCase();
			const [baseRole, isAdversaryRole, singleFamilyMode] = [isScoutRole(role) ? "scout" : role.split(".")[0] || role, mapRoleToSlotName(role) === "adversary", isSingleFamilyFromConfig()];
			const effectiveAuthorFamily = params.authorFamily?.trim() || extractModelFamily(String(ctx?.model?.id || ctx?.model?.provider || ""));
			let [singleFamilyBanner, cooldownNoticeBanner, cooldownSwitchedFrom] = ["", "", undefined as string | undefined];
			if (isAdversaryRole && !effectiveModel) {
				const auto = findHealthyPiFallback({ role, authorFamily: effectiveAuthorFamily || undefined });
				if (auto) { effectiveProvider = auto.provider; effectiveModel = auto.model; }
				else if (singleFamilyMode) singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许同家族 (${effectiveAuthorFamily || "default"}) 独立只读审查。\n`;
				else if (effectiveAuthorFamily) throw new Error(`[zee_subagent:${role}] 跨家族拦截：未指定异构 model 且无健康异构 adversary 槽位，禁止默认继承同家族 ("${effectiveAuthorFamily}") 自审！`);
			}
			if (!params.bypassCooldown && effectiveModel) {
				const cd = getModelCooldown(effectiveProvider, effectiveModel);
				if (cd.active) {
					const alt = findHealthyPiFallback({ role, failedProvider: effectiveProvider, failedModel: effectiveModel, authorFamily: effectiveAuthorFamily || undefined });
					if (!alt) throw new Error(`[zee_subagent:${role}] 目标通道 "${cd.key}" 处于 429/5xx 熔断冷却期（剩余 ${cd.remainingSec}s），暂无健康备胎（未扣预算）。`);
					cooldownSwitchedFrom = cd.key;
					cooldownNoticeBanner = `[zee_subagent] 命中 429/5xx 冷却（${cd.key}，余 ${cd.remainingSec}s），0ms 切备至 ${alt.provider}/${alt.model}。\n`;
					effectiveProvider = alt.provider; effectiveModel = alt.model;
				}
			}
			if (isAdversaryRole && effectiveModel) {
				const [authorFam, reviewerFam] = [extractModelFamily(effectiveAuthorFamily), extractModelFamily(effectiveModel)];
				if (authorFam && reviewerFam && authorFam === reviewerFam) {
					if (singleFamilyMode) singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许同家族 (${reviewerFam}) 独立只读审查。\n`;
					else throw new Error(`[zee_subagent:${role}] 跨家族拦截：审查/裁决模型 "${effectiveModel}" (${reviewerFam}) 与作者家族 "${authorFam}" 相同！`);
				} else if (singleFamilyMode && !singleFamilyBanner) singleFamilyBanner = "[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许单家族独立只读审查。\n";
			} else if (isAdversaryRole && singleFamilyMode && !singleFamilyBanner) singleFamilyBanner = "[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许单家族独立只读审查。\n";
			if (signal?.aborted) throw new Error(`[zee_subagent:${role}] 启动前已被取消。`);
			let [createdWorktreePath, resolvedWorktreeBranch, worktreeBaseSha, activeLockPath, tempPromptPath] = [undefined, undefined, undefined, undefined, undefined] as Array<string | undefined>;
			let [mountedNodeModules, effectiveCwd] = [false, path.resolve(ctx.cwd, params.cwd ?? ".")];
			const [effectiveDelegateId, sessionSid] = [params.delegateId?.trim() || toolCallId, String(ctx?.sessionManager?.getSessionId?.() || "").trim()];
			const effectiveBusDir = params.busDir?.trim() || (params.worktree ? path.join(resolveRepoRunDir(getRunsRoot(), params.worktree.repoRoot), sanitizeSlug(params.worktree.slug)) : findLatestActiveRun(effectiveCwd, (st) => matchesRunConversation(st, sessionSid, "visible"))?.runDir || "");
			let budgetReserved = false;
			if (effectiveBusDir) {
				const res = reserveSubagentBudgetSlot(effectiveBusDir, effectiveDelegateId, params.unitId?.trim() || params.worktree?.lane);
				if (res?.blocked) {
					appendBusEvent(effectiveBusDir, { type: "subagent_unit_blocked", host: "pi", delegateId: effectiveDelegateId, role, reason: res.reason });
					return { content: [{ type: "text", text: res.reason }], isError: true, details: { role, status: "blocked", stopReason: "unit_blocked" } };
				}
				if (res?.allowed === false) {
					const reasonText = res.reason || "[BUDGET_EXHAUSTED] 运行总线预算已达 100% 硬上限，停止派发新子代理，请立即合流交付。";
					appendBusEvent(effectiveBusDir, { type: "subagent_budget_blocked", host: "pi", delegateId: effectiveDelegateId, role, reason: reasonText });
					return { content: [{ type: "text", text: reasonText }], isError: true, details: { role, provider: effectiveProvider, model: effectiveModel, thinkingLevel: params.thinkingLevel, cwd: effectiveCwd, budgetExhausted: true, status: "failed", exitCode: null, stopReason: "budget_exhausted", errorMessage: reasonText, lastActions: [], usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0 } } };
				}
				budgetReserved = Boolean(res?.reserved);
			}
			const refundReservedBudget = () => { if (budgetReserved && effectiveBusDir) { releaseSubagentBudgetSlot(effectiveBusDir, effectiveDelegateId); budgetReserved = false; } };
			try { await acquireConcurrencySlot(signal, role); } catch (err) { refundReservedBudget(); throw err; }
			const cleanTmp = () => { for (const p of [activeLockPath, tempPromptPath]) if (p) try { fs.rmSync(p, { force: true }); } catch {} };
			let slotHeld = true;
			const releaseSlotOnce = () => { if (slotHeld) { slotHeld = false; releaseConcurrencySlot(); } };
			let [timeoutMs, idleTimeoutMs, toolIdleTimeoutMs, maxRepeatErrors, commandFailureLimit] = [DEFAULT_SUBAGENT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS, TOOL_EXEC_IDLE_TIMEOUT_MS, DEFAULT_MAX_REPEAT_ERRORS, DEFAULT_COMMAND_FAILURE_LIMIT];
			let [effectiveTools, preSnapshot, writerPreDirtyCount] = [null as string[] | null, null as { isGit: boolean; head: string; statusLines: string[] } | null, -1];
			const cliArgs = ["--mode", "json", "-p", "--no-session", "-ne"];
			const unitId = params.unitId?.trim() || params.worktree?.lane;
			let dispatchedUnit: Record<string, unknown> | undefined;
			let unitMatched: boolean | null = null, briefDigest: string | null = null, promptDigest: string | null = null;
			let loadedFiles: string[] = [], planIncluded = false;
			let observedModel: string | null = null, costReported: boolean | null = null, usageReported: boolean | null = null;
			try {
				const stObj = effectiveBusDir && unitId ? (readRunState(effectiveBusDir) as { units?: Array<Record<string, unknown>> } | null) : null;
				const matchedUnit = Array.isArray(stObj?.units) ? stObj.units.find((u) => String(u?.id || "") === unitId) : undefined;
				unitMatched = unitId ? Boolean(matchedUnit) : null;
				dispatchedUnit = matchedUnit;
				if (unitDispatchBlock(stObj, unitId)) throw new Error("[UNIT_BLOCKED] 等待派发期间单元已阻塞，请核对最新结果。");
				let assembledTask = params.task;
				const prebuilt = /#\s*角色卡[:：]|##\s*结构化回执必填契约/i.test(params.task);
				if (prebuilt && unitId && BUILTIN_WORKER_ROLES.has(baseRole)) {
					assembledTask = refreshUnitBrief(assembledTask, matchedUnit, unitId, effectiveCwd);
				}
				if (params.worktree) {
					const wt = prepareAtomicWorktree(params.worktree);
					createdWorktreePath = wt.wtPath; resolvedWorktreeBranch = wt.branch; worktreeBaseSha = wt.baseSha; mountedNodeModules = wt.mountedNodeModules;
					activeLockPath = `${createdWorktreePath}.zee-lock.json`;
					try { fs.writeFileSync(activeLockPath, `${JSON.stringify({ pid: process.pid, role, createdAt: new Date().toISOString() })}\n`, "utf8"); } catch {}
					effectiveCwd = createdWorktreePath;
				}
				if (!fs.existsSync(effectiveCwd)) throw new Error(`工作目录不存在：${effectiveCwd}`);
				timeoutMs = resolveEffectiveSubagentTimeout(role, params.timeoutMs);
				idleTimeoutMs = Math.min(600_000, Math.max(15_000, params.idleTimeoutMs ?? (ROLE_DEFAULT_IDLE_TIMEOUT_MS[role] ?? DEFAULT_IDLE_TIMEOUT_MS)));
				toolIdleTimeoutMs = Math.max(idleTimeoutMs, TOOL_EXEC_IDLE_TIMEOUT_MS);
				maxRepeatErrors = Math.min(10, Math.max(2, params.maxRepeatToolErrors ?? DEFAULT_MAX_REPEAT_ERRORS));
				commandFailureLimit = Math.min(20, Math.max(2, Math.floor(params.commandFailureLimit ?? DEFAULT_COMMAND_FAILURE_LIMIT)));
				effectiveTools = enforcePiRoleTools(role, params.tools);
				if (BUILTIN_WORKER_ROLES.has(baseRole) && !prebuilt) {
					const repoForBrief = params.worktree?.repoRoot ? path.resolve(params.worktree.repoRoot) : resolveGitRoot(effectiveCwd) || effectiveCwd;
					const brief = assembleRoleBrief({ role: baseRole, repoRoot: repoForBrief, busDir: effectiveBusDir || undefined, unit: matchedUnit, authorFamily: effectiveAuthorFamily || undefined, reviewerFamily: effectiveModel || undefined, singleFamilyDegraded: Boolean(singleFamilyBanner) });
					if (brief?.text) {
						({ loadedFiles, briefDigest, planIncluded } = brief);
						const prefix = containsWorkerSentinel(brief.text) ? brief.text.trim() : `[zee-worker]\n${brief.text.trim()}`;
						assembledTask = `${prefix}\n\n---\n${params.task.replace(/^\s*\[zee-worker\]\s*/i, "")}`;
					}
				}
				if (!containsWorkerSentinel(assembledTask)) assembledTask = `[zee-worker]\n${assembledTask}`;
				promptDigest = crypto.createHash("sha256").update(assembledTask.replace(/\r\n/g, "\n")).digest("hex");
				if (fs.existsSync(WORKER_GUARD_PATH)) cliArgs.push("-e", WORKER_GUARD_PATH);
				cliArgs.push("--no-mcp");
				if (!params.includeSkills) cliArgs.push("-ns");
				if (effectiveModel) { if (effectiveProvider) cliArgs.push("--provider", effectiveProvider); cliArgs.push("--model", effectiveModel); }
				if (params.thinkingLevel) cliArgs.push("--thinking", params.thinkingLevel);
				if (effectiveTools?.length) cliArgs.push("--tools", effectiveTools.join(","));
				if (Buffer.byteLength(assembledTask, "utf8") > MAX_ARGV_PROMPT_BYTES) {
					tempPromptPath = path.join(os.tmpdir(), `zee-prompt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
					fs.writeFileSync(tempPromptPath, `${assembledTask}\n`, "utf8");
					cliArgs.push(`@${tempPromptPath}`, "--", "[zee-worker] Follow all instructions in the attached prompt file.");
				} else cliArgs.push("--", assembledTask);
				preSnapshot = READ_ONLY_AUDIT_ROLES.has(baseRole) || READ_ONLY_AUDIT_ROLES.has(role) ? readGitSnapshot(effectiveCwd) : null;
				writerPreDirtyCount = !createdWorktreePath && (baseRole === "coder" || baseRole === "ui") ? readGitSnapshot(effectiveCwd).statusLines.length : -1;
			} catch (setupErr) {
				cleanTmp(); releaseSlotOnce(); refundReservedBudget(); throw setupErr;
			}

			const startedAt = Date.now();
			const details: SubagentDetails = {
				role, provider: effectiveProvider, model: effectiveModel, thinkingLevel: params.thinkingLevel, tools: effectiveTools ?? undefined,
				cwd: effectiveCwd, worktreePath: createdWorktreePath, branch: resolvedWorktreeBranch, mountedNodeModules,
				...(cooldownSwitchedFrom ? { cooldownSwitchedFrom } : {}), status: "running", exitCode: null, lastActions: [],
				usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0 },
			};
			const emitSubagentEnd = (status: string, stopReason: string | undefined, extra: Record<string, unknown> = {}) => {
				if (effectiveBusDir) appendBusEvent(effectiveBusDir, {
					type: "subagent_end", host: "pi", delegateId: effectiveDelegateId, role, unitId: unitId || null, unitMatched,
					model: details.model || effectiveModel || "default", selectedModel: effectiveModel || null, observedModel,
					requestedEffort: params.thinkingLevel ?? null, loadedFiles, planIncluded, briefDigest, promptDigest,
					status, stopReason, durationMs: Date.now() - startedAt, turns: details.usage.turns,
					costUsd: details.usage.cost, costReported: costReported === true, usageReported: usageReported === true,
					tokens: details.usage.input + details.usage.output + details.usage.cacheRead + details.usage.cacheWrite,
					roleViolation: Boolean(details.roleViolation), ...extra,
				});
			};

			let [latestAssistantText, streamingAssistantText, stderrText, idleReasonDetail, stagnancyDetail, lastToolSig, lastToolLabel] = ["", "", "", "", "", "", "init"];
			let [timedOut, idleTimedOut, stagnancyTripped, aborted, repeatSigCount, consecutiveToolErrors, toolSeq, thinkingStreamStartedAt] = [false, false, false, false, 0, 0, 0, 0];
			const commandFailureStates = new Map<string, { lastSig: string; consecutiveSame: number }>();
			const executionTrace = createExecutionTrace();
			let blockedReason: string | null = null;
			const [exactCallHistory, stepOutcomeHistory] = [[] as string[], [] as string[]];
			const inFlightTools = new Map<string, { name: string; startedAt: number; benignSearch: boolean; normBuildTestCmd: string | null; targetKey: string; detail: string }>();

			const getOldestInFlight = () => {
				let oldest: { name: string; startedAt: number; detail: string } | null = null;
				for (const item of inFlightTools.values()) if (!oldest || item.startedAt < oldest.startedAt) oldest = item;
				return oldest;
			};
			const syncHud = () => {
				const oldest = getOldestInFlight();
				hud.patchSubagent(toolCallId, { model: details.model, turns: details.usage.turns, cost: details.usage.cost, lastAction: lastToolLabel === "init" ? undefined : lastToolLabel, inFlight: oldest ? { name: oldest.name, detail: oldest.detail, since: oldest.startedAt } : undefined, thinkingSince: thinkingStreamStartedAt > 0 ? thinkingStreamStartedAt : undefined });
			};
			const recordAction = (label: string) => { lastToolLabel = label; details.lastActions.push(label); if (details.lastActions.length > 5) details.lastActions.shift(); };
			const emitProgress = () => {
				const oldest = getOldestInFlight();
				const inFlightPart = oldest ? ` | inFlight=${oldest.name}(${Math.round((Date.now() - oldest.startedAt) / 1000)}s)` : thinkingStreamStartedAt > 0 ? ` | thinking=${Math.round((Date.now() - thinkingStreamStartedAt) / 1000)}s` : "";
				const header = `[zee_subagent:${role}] model=${details.model || params.model || "default"} | ${Math.round((Date.now() - startedAt) / 1000)}s | turns=${details.usage.turns} | cost=$${details.usage.cost.toFixed(4)} | last=${lastToolLabel}${inFlightPart}`;
				syncHud();
				const preview = streamingAssistantText.trim() || latestAssistantText.trim();
				onUpdate?.({ content: [{ type: "text", text: preview ? `${header}\n${truncateSubagentOutput(preview.slice(0, 600))}` : header }], details: { ...details, lastActions: [...details.lastActions], usage: { ...details.usage } } });
			};

			emitProgress();
			let [outcome, hudOutcome] = [undefined, undefined] as [undefined | { code: number | null; termSignal: NodeJS.Signals | null; spawnError?: Error }, undefined | { code: number | null; termSignal: NodeJS.Signals | null; spawnError?: Error }];
			activeSubagents++;
			hud.startSubagent({ id: toolCallId, role, label: summarizeSubagentTask(params.task), unit: params.worktree?.lane, model: details.model, thinkingLevel: params.thinkingLevel, branch: resolvedWorktreeBranch, startedAt });
			updateStatusBar(ctx);

			try {
				outcome = await new Promise((resolve) => {
					const invocation = getPiInvocation(cliArgs);
					let [settled, exited, closed, buffer] = [false, false, false, ""];
					let [exitCodeSeen, exitSignalSeen] = [null as number | null, null as NodeJS.Signals | null];
					let [killTimer, exitCloseTimer, timeoutTimer, idleTimer] = [undefined, undefined, undefined, undefined] as Array<ReturnType<typeof setTimeout> | undefined>;
					let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
					let proc: ReturnType<typeof spawn>;

					const finish = (res: { code: number | null; termSignal: NodeJS.Signals | null; spawnError?: Error }) => {
						if (settled) return;
						settled = true; closed = true;
						for (const t of [killTimer, exitCloseTimer, timeoutTimer, idleTimer]) if (t) clearTimeout(t);
						if (heartbeatTimer) clearInterval(heartbeatTimer);
						if (signal) signal.removeEventListener("abort", onAbort);
						resolve(res);
					};
					const drainAndFinish = (code: number | null, termSignal: NodeJS.Signals | null) => {
						try { proc.stdout?.destroy(); } catch {}
						try { proc.stderr?.destroy(); } catch {}
						if (buffer.trim()) processLine(buffer);
						finish({ code, termSignal });
					};
					const terminateChild = () => {
						if (closed) return;
						if (exited || proc.exitCode !== null || proc.signalCode !== null) { drainAndFinish(exitCodeSeen ?? proc.exitCode, exitSignalSeen ?? proc.signalCode); return; }
						if (killTimer) clearTimeout(killTimer);
						killProcessTree(proc, { force: false });
						killTimer = setTimeout(() => { if (!closed && !exited) killProcessTree(proc, { force: true }); }, 5000);
					};
					const resetIdleTimer = (customWindowMs?: number) => {
						if (idleTimer) clearTimeout(idleTimer);
						const windowMs = customWindowMs ?? (getOldestInFlight() ? toolIdleTimeoutMs : idleTimeoutMs);
						idleTimer = setTimeout(() => {
							idleTimedOut = true;
							const cur = getOldestInFlight();
							idleReasonDetail = cur ? `工具 ${cur.name} 执行超过 ${Math.round(windowMs / 1000)}s 无新事件` : `空闲看门狗超时（>${Math.round(windowMs / 1000)}s 无新事件）`;
							terminateChild();
						}, windowMs);
					};
					const tripStagnancy = (detail: string) => { if (!stagnancyTripped) { stagnancyTripped = true; stagnancyDetail = detail; terminateChild(); } };

					const processLine = (line: string) => {
						if (!line.trim()) return;
						let evt: JsonAgentSessionEvent & Record<string, unknown>;
						try { evt = JSON.parse(line) as JsonAgentSessionEvent & Record<string, unknown>; } catch { return; }
						executionTrace.observe(evt);

						if (evt.type === "tool_execution_start") {
							thinkingStreamStartedAt = 0;
							const [tName, callKey] = [String(evt.toolName ?? "tool"), String(evt.toolCallId ?? `${String(evt.toolName ?? "tool")}#${++toolSeq}`)];
							const rawArgs = evt.args !== undefined ? JSON.stringify(evt.args) : "";
							const shortArg = rawArgs.length > 80 ? `${rawArgs.slice(0, 77)}...` : rawArgs;
							inFlightTools.set(callKey, { name: tName, startedAt: Date.now(), benignSearch: isBenignReadOnlySearchCommand(tName, evt.args), normBuildTestCmd: normalizeBuildOrTestCommand(tName, evt.args), targetKey: summarizeStepTarget(tName, evt.args), detail: describeToolArgs(evt.args) });
							recordAction(`${tName}(${shortArg})`);
							resetIdleTimer(toolIdleTimeoutMs);
							const sig = `${tName}:${crypto.createHash("sha1").update(rawArgs).digest("hex").slice(0, 12)}`;
							repeatSigCount = sig === lastToolSig ? repeatSigCount + 1 : 1; lastToolSig = sig;
							exactCallHistory.push(sig); if (exactCallHistory.length > 6) exactCallHistory.shift();
							emitProgress();
							if (repeatSigCount >= maxRepeatErrors) tripStagnancy(`连续 ${repeatSigCount} 次重复相同调用 ${tName}(${shortArg})`);
							else if (isAlternatingSixStepCycle(exactCallHistory, false)) tripStagnancy(`最近 6 步出现 [A,B,A,B,A,B] 交替死循环（最近：${tName}）`);
							return;
						}
						if (evt.type === "tool_execution_end") {
							const tName = String(evt.toolName ?? "tool");
							let fin = evt.toolCallId !== undefined ? inFlightTools.get(String(evt.toolCallId)) : undefined;
							if (fin && evt.toolCallId !== undefined) inFlightTools.delete(String(evt.toolCallId));
							else for (const [k, v] of inFlightTools.entries()) if (v.name === tName) { fin = v; inFlightTools.delete(k); break; }
							resetIdleTimer(inFlightTools.size > 0 ? toolIdleTimeoutMs : idleTimeoutMs);
							const isErr = Boolean(evt.isError);
							const [errSig, baseStep] = [isErr ? extractToolErrorSignature(evt.result) : "", fin?.targetKey || tName];
							stepOutcomeHistory.push(isErr ? (errSig !== "generic_err" ? `${baseStep}[${errSig}]:ERR` : `${baseStep}:ERR`) : `${baseStep}:OK`);
							if (stepOutcomeHistory.length > 6) stepOutcomeHistory.shift();

							if (fin?.normBuildTestCmd) {
								if (isErr) {
									const prev = commandFailureStates.get(fin.normBuildTestCmd);
									const consecutiveSame = prev && prev.lastSig === errSig ? prev.consecutiveSame + 1 : 1;
									commandFailureStates.set(fin.normBuildTestCmd, { lastSig: errSig, consecutiveSame });
									if (consecutiveSame >= commandFailureLimit) tripStagnancy(`构建/测试命令 "${fin.normBuildTestCmd}" 连续 ${consecutiveSame} 次出现相同报错（乒乓修复未收敛）`);
								} else commandFailureStates.delete(fin.normBuildTestCmd);
							}
							if (isErr && !fin?.benignSearch) {
								consecutiveToolErrors++; recordAction(`${tName}:ERROR#${consecutiveToolErrors}`);
								if (consecutiveToolErrors >= maxRepeatErrors) tripStagnancy(`连续 ${consecutiveToolErrors} 次工具调用报错（最近：${tName}）`);
							} else consecutiveToolErrors = 0;

							if (isAlternatingSixStepCycle(stepOutcomeHistory, true)) tripStagnancy(`最近 6 步出现 [A,B,A,B,A,B] 交替报错死循环（${stepOutcomeHistory.slice(-2).join(" ↔ ")}）`);
							emitProgress();
							return;
						}
						if (evt.type === "message_start") {
							if ((evt.message as { role?: string } | undefined)?.role === "assistant") { streamingAssistantText = ""; thinkingStreamStartedAt = 0; }
							resetIdleTimer(); return;
						}
						if (evt.type === "message_update") {
							const ame = evt.assistantMessageEvent as { type?: string; delta?: string; content?: string } | undefined;
							if (ame?.type === "text_delta" && typeof ame.delta === "string") { thinkingStreamStartedAt = 0; streamingAssistantText += ame.delta; resetIdleTimer(); }
							else if (ame?.type === "text_end" && typeof ame.content === "string" && ame.content.trim()) { thinkingStreamStartedAt = 0; streamingAssistantText = ame.content; resetIdleTimer(); }
							else if (ame?.type === "thinking_delta" || ame?.type === "reasoning_delta") {
								if (!thinkingStreamStartedAt) { thinkingStreamStartedAt = Date.now(); syncHud(); }
								const el = Date.now() - thinkingStreamStartedAt;
								if (el >= THINKING_STREAM_TIMEOUT_MS) { idleTimedOut = true; idleReasonDetail = `连续纯思考超过 ${Math.round(THINKING_STREAM_TIMEOUT_MS / 1000)}s 未产出正文或工具调用`; terminateChild(); }
								else resetIdleTimer(Math.min(idleTimeoutMs, THINKING_STREAM_TIMEOUT_MS - el));
							} else resetIdleTimer();
							return;
						}
						if (evt.type !== "message_end") { resetIdleTimer(); return; }
						resetIdleTimer();
						const msg = evt.message as { role?: string; content?: unknown; model?: string; stopReason?: string; errorMessage?: string; usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } };
						if (msg?.role !== "assistant") return;
						thinkingStreamStartedAt = 0;
						const text = extractMessageText(msg.content).trim();
						if (!(msg.stopReason === "error" && (msg.usage?.output ?? 0) === 0 && details.lastActions.length === 0)) details.usage.turns++;
						// 任一轮缺少回报，整次调用的费用或用量就不可当作完整数据。
						costReported = costReported !== false && Number.isFinite(msg.usage?.cost?.total);
						usageReported = usageReported !== false && Number.isFinite(msg.usage?.input) && Number.isFinite(msg.usage?.output);
						if (msg.usage) {
							details.usage.input += msg.usage.input ?? 0; details.usage.output += msg.usage.output ?? 0;
							details.usage.cacheRead += msg.usage.cacheRead ?? 0; details.usage.cacheWrite += msg.usage.cacheWrite ?? 0;
							details.usage.cost += msg.usage.cost?.total ?? 0; details.usage.contextTokens = msg.usage.totalTokens ?? details.usage.contextTokens;
						}
						if (msg.model) details.model = observedModel = msg.model;
						if (msg.stopReason) details.stopReason = msg.stopReason;
						if (msg.errorMessage) details.errorMessage = msg.errorMessage;
						if (text) latestAssistantText = text;
						syncHud(); streamingAssistantText = ""; emitProgress();
					};

					const onAbort = () => { aborted = true; terminateChild(); };
					try { proc = (customSpawner ?? spawn)(invocation.command, invocation.args, { cwd: effectiveCwd, shell: false, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ZEE_WORKER: "1", ZEE_ROLE: role, ...(effectiveBusDir ? { ZEE_BUS_DIR: effectiveBusDir } : {}) } }); }
					catch (error) { finish({ code: null, termSignal: null, spawnError: error instanceof Error ? error : new Error(String(error)) }); return; }

					timeoutTimer = setTimeout(() => { timedOut = true; terminateChild(); }, timeoutMs);
					resetIdleTimer(idleTimeoutMs);
					heartbeatTimer = setInterval(() => { if (!settled) emitProgress(); }, HEARTBEAT_INTERVAL_MS);
					proc.stdout?.on("data", (chunk) => {
						buffer += chunk.toString();
						const lines = buffer.split("\n");
						buffer = lines.pop() ?? "";
						for (const l of lines) processLine(l);
					});
					proc.stderr?.on("data", (chunk) => { if (stderrText.length < MAX_STDERR_CHARS) stderrText += chunk.toString().slice(0, MAX_STDERR_CHARS - stderrText.length); });
					proc.on("exit", (code, termSignal) => {
						exited = true; exitCodeSeen = code; exitSignalSeen = termSignal;
						if (!closed) exitCloseTimer = setTimeout(() => { if (!closed) drainAndFinish(exitCodeSeen, exitSignalSeen); }, EXIT_CLOSE_GRACE_MS);
					});
					proc.on("close", (code, termSignal) => { if (buffer.trim()) processLine(buffer); finish({ code, termSignal }); });
					proc.on("error", (error) => finish({ code: null, termSignal: null, spawnError: error }));
					if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true }); }
				});
				hudOutcome = outcome;
				details.execution = executionTrace.summary();
				blockedReason = details.execution.reason;
				if (BUILTIN_WORKER_ROLES.has(baseRole)) {
					const check = verifyWorkerReceipt({ role: baseRole, outputText: latestAssistantText.trim() || streamingAssistantText.trim() });
					details.receipt = check;
					if (baseRole === "scout" && !check.ok) blockedReason ||= "scout_unverified";
					if (check.verdict === "UNVERIFIED") blockedReason ||= "verification_unverified";
					if (check.verdict === "BLOCKED" || check.status === "BLOCKED") blockedReason ||= "worker_blocked";
				}
			} finally {
				activeSubagents = Math.max(0, activeSubagents - 1);
				releaseSlotOnce(); cleanTmp();
				const o = hudOutcome;
				hud.finishSubagent(toolCallId, !o || o.spawnError ? "failed" : stagnancyTripped ? "stagnancy_loop" : idleTimedOut ? "idle_timeout" : timedOut ? "timeout" : aborted ? "aborted" : o.code !== 0 || details.stopReason === "error" || o.termSignal ? "failed" : blockedReason ? "blocked" : "completed");
				updateStatusBar(ctx, false, false);
			}

			details.exitCode = outcome!.code;
			let violationBanner = "";
			const postSnapshot = readGitSnapshot(effectiveCwd);
			if (preSnapshot?.isGit && postSnapshot.isGit) {
				const [preSet, preDirtyPaths] = [new Set(preSnapshot.statusLines), new Set(preSnapshot.statusLines.flatMap(parsePorcelainPaths))];
				const isBenignSymlink = (line: string) => {
					if (line.trim() !== "?? node_modules" && line.trim() !== "?? node_modules/") return false;
					try { return fs.lstatSync(path.join(effectiveCwd, "node_modules")).isSymbolicLink(); } catch { return false; }
				};
				const newDirty = postSnapshot.statusLines.filter((l) => !preSet.has(l) && !isBenignSymlink(l));
				const headMoved = Boolean(preSnapshot.head && postSnapshot.head && preSnapshot.head !== postSnapshot.head);
				if ((newDirty.length > 0 || headMoved) && !createdWorktreePath) {
					details.roleViolation = true;
					const chg = [...new Set(newDirty.flatMap(parsePorcelainPaths))];
					const preview = `${chg.slice(0, 10).join(", ")}${chg.length > 10 ? ` 等 ${chg.length} 项` : ""}`;
					violationBanner = `\n[ROLE_VIOLATION] 只读/门禁角色 (${role}) 运行期间共享工作区出现新改动：${preview || "无文件改动"}${headMoved ? `；HEAD 从 ${preSnapshot.head.slice(0, 10)} 变为 ${postSnapshot.head.slice(0, 10)}` : ""}。无法区分改动来自子代理还是主会话/用户，未自动回滚，请用 git status / git diff 核对。\n`;
				} else if (newDirty.length > 0 || headMoved) {
					details.roleViolation = true;
					const [tracked, untracked, preserved] = [new Set<string>(), new Set<string>(), new Set<string>()];
					for (const line of newDirty) for (const p of parsePorcelainPaths(line)) {
						if (preDirtyPaths.has(p)) preserved.add(p); else if (line.startsWith("?? ")) untracked.add(p); else tracked.add(p);
					}
					try { rollbackWorktreePaths(effectiveCwd, preSnapshot.head, postSnapshot.head, [...tracked], untracked, Boolean(headMoved && createdWorktreePath && !params.worktree?.branch)); } catch {}
					const pNote = preserved.size > 0 ? `（已保护运行前既有未提交文件不误删：${[...preserved].slice(0, 5).join(", ")}）` : "";
					violationBanner = `\n[ROLE_VIOLATION] 只读/门禁角色 (${role}) 越权修改仓库工作区，已精准回滚新增脏区${pNote}。\n`;
				}
			}

			const isPartialOutcome = aborted || timedOut || idleTimedOut || stagnancyTripped;
			const hasProducedText = Boolean(latestAssistantText.trim() || streamingAssistantText.trim());
			const isRunError = !outcome!.spawnError && !isPartialOutcome && (outcome!.code !== 0 || details.stopReason === "error" || Boolean(outcome!.termSignal));
			let handoffWarningBanner = "";
			if (!outcome!.spawnError && !isPartialOutcome && !isRunError && BUILTIN_WORKER_ROLES.has(baseRole)) {
				const candWt = createdWorktreePath || (writerPreDirtyCount === 0 ? effectiveCwd : undefined);
				const receipt = !candWt && details.receipt ? details.receipt as ReturnType<typeof verifyWorkerReceipt> : verifyWorkerReceipt({ role: baseRole, outputText: latestAssistantText.trim() || streamingAssistantText.trim(), worktreePath: candWt && postSnapshot.isGit && !postSnapshot.statusLines.length ? undefined : candWt });
				details.receipt = receipt;
				const warns = Array.isArray(receipt?.warnings) ? receipt.warnings.filter(Boolean) : [];
				if (warns.length > 0) handoffWarningBanner = `[HANDOFF_CONTRACT_WARNING] ${warns.join("；")}\n`;
			}
			if (createdWorktreePath && params.worktree) {
				const curSnap = details.roleViolation ? readGitSnapshot(createdWorktreePath) : postSnapshot;
				if (worktreeBaseSha && curSnap.head && curSnap.head !== worktreeBaseSha && params.worktree.autoCleanup !== true) {
					details.worktreeCleaned = false; details.worktreePreservedReason = "commits_present";
				} else {
					const unsaved = (params.worktree.autoCleanup ?? !params.worktree.branch) ? listUnsavedWorktreeEntries(createdWorktreePath) : null;
					details.worktreeCleaned = Boolean(unsaved && !unsaved.changed.length && !unsaved.ignored.length && removeWorktreeFast(path.resolve(params.worktree.repoRoot), createdWorktreePath));
				}
			}
			if (outcome!.spawnError) { details.status = "failed"; refundReservedBudget(); throw new Error(`[zee_subagent:${role}] 启动 Pi 子进程失败：${outcome!.spawnError.message}`); }
			if (isRunError) {
				details.status = "failed";
				const errText = details.errorMessage || (details.stopReason === "error" ? latestAssistantText : "");
				const tr = classifyTransientProviderFailure({ errorMessage: errText, stderrText, exitCode: outcome!.code, turns: details.usage.turns, hasOutput: hasProducedText && details.stopReason !== "error", hasToolCalls: details.lastActions.length > 0, outputTokens: details.usage.output });
				if (tr.transient) {
					refundReservedBudget();
					let cdNote = "";
					const cdModel = effectiveModel || details.model;
					if (cdModel || effectiveProvider) { recordModelCooldown(effectiveProvider, cdModel, { kind: tr.kind ?? "rate_limit", reason: tr.reason, ttlMs: tr.ttlMs, errorSnippet: errText || stderrText }); cdNote = `已写入 ${Math.round(tr.ttlMs / 60000)}m 熔断冷却，`; }
					const parts = [`[BUDGET_EXEMPT: ${tr.reason} 未扣减预算，${cdNote}下次将自动 0ms 切备]`, errText, outcome!.code !== null && outcome!.code !== 0 ? `退出码 ${outcome!.code}` : "", stderrText.trim() ? `stderr: ${stderrText.trim().slice(0, 600)}` : ""].filter(Boolean);
					throw new Error(`[zee_subagent:${role}] 上游故障未执行：${parts.join(" | ")}`);
				}
				recordSubagentBudgetAndCutoff(effectiveBusDir, false, effectiveDelegateId, details.usage, { reserved: budgetReserved, recordUsageOnDedup: true });
				emitSubagentEnd("failed", details.stopReason || "error");
				const parts = [details.errorMessage, outcome!.termSignal ? `信号 ${outcome!.termSignal}` : "", outcome!.code !== null && outcome!.code !== 0 ? `退出码 ${outcome!.code}` : "", stderrText.trim() ? `stderr: ${stderrText.trim().slice(0, 800)}` : "", latestAssistantText ? `最后输出: ${latestAssistantText.slice(0, 800)}` : ""].filter(Boolean);
				throw new Error(`[zee_subagent:${role}] 执行失败：${parts.join(" | ") || "未知错误"}`);
			}
			if (!isPartialOutcome && (effectiveModel || effectiveProvider)) { const hk = makeModelHealthKey(effectiveProvider, effectiveModel); if (hk) clearModelCooldown(hk); }
			const budgetTick = recordSubagentBudgetAndCutoff(effectiveBusDir, isPartialOutcome, effectiveDelegateId, details.usage, { reserved: budgetReserved, recordUsageOnDedup: true });
			let budgetCutoffBanner = "";
			if (budgetTick?.cutoffTriggered) {
				details.budgetCutoffTriggered = true;
				budgetCutoffBanner = `\n[ZEE_BUDGET_CUTOFF] 已派发 ${budgetTick.dispatched}/${budgetTick.maxDelegates}（达 70% 截断线 ${budgetTick.cutoffAt}）：请停止新开切片，完成合流与中文交付！\n`;
			}
			const normNoticeBanner = resolvedTarget.notice ? `[zee_subagent] ${resolvedTarget.notice}\n` : "";
			const branchNote = resolvedWorktreeBranch && params.worktree?.branch && resolvedWorktreeBranch !== params.worktree.branch.trim() ? `[zee_subagent] 嵌套分支已扁平化为 "${resolvedWorktreeBranch}"。\n` : "";
			const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
			const gitSummary = postSnapshot.isGit ? `HEAD=${postSnapshot.head ? postSnapshot.head.slice(0, 8) : "none"} dirty=${postSnapshot.statusLines.length}` : "non-git";
			const metaLine = `\n\n---\n[zee_subagent] role=${role} status=${details.status} model=${details.model ?? "default"} elapsed=${elapsedSec}s turns=${details.usage.turns} cost=$${details.usage.cost.toFixed(4)} ${gitSummary}${resolvedWorktreeBranch ? ` branch=${resolvedWorktreeBranch}` : ""}${createdWorktreePath ? ` worktree=${createdWorktreePath}(cleaned=${Boolean(details.worktreeCleaned)})` : ""}`;

			if (isPartialOutcome) {
				const [pStatus, tag, reasonLine] = stagnancyTripped ? ["stagnancy_loop" as const, "STAGNANCY_LOOP_PARTIAL", `循环早停：${stagnancyDetail}`]
					: idleTimedOut ? ["idle_timeout" as const, "IDLE_TIMEOUT_PARTIAL", idleReasonDetail]
					: timedOut ? ["timeout" as const, "TIMEOUT_PARTIAL", `墙钟超时（>${Math.round(timeoutMs / 1000)}s）`]
					: ["aborted" as const, "ABORTED_PARTIAL", "子代理已被外部中止"];
				details.status = pStatus; details.stopReason = pStatus;

				const streamTrimmed = stripAnsiAndControl(streamingAssistantText).trim();
				const rescuedText = streamTrimmed || stripAnsiAndControl(latestAssistantText).trim();
				const partialArtifactPath = persistPartialSalvage(effectiveBusDir, role, rescuedText);
				if (partialArtifactPath) details.partialArtifactPath = partialArtifactPath;
				emitSubagentEnd(details.status, details.stopReason);

				const cleanStderr = stripAnsiAndControl(stderrText).trim();
				const partialParts = [
					cooldownNoticeBanner.trim(), singleFamilyBanner.trim(), normNoticeBanner.trim(), branchNote.trim(),
					`[STATUS: ${tag}] ${reasonLine}`, `[进度] elapsed=${elapsedSec}s | turns=${details.usage.turns} | cost=$${details.usage.cost.toFixed(4)} | ${gitSummary}`,
					partialArtifactPath ? `[已落盘完整抢救稿] ${partialArtifactPath}` : "", violationBanner.trim(), budgetCutoffBanner.trim(),
					rescuedText ? `${streamTrimmed ? "[已抢救的部分输出（流式未结正文）]" : "[已抢救的部分输出]"}\n${truncateSubagentOutput(rescuedText)}` : "[已抢救的部分输出] （无正文）",
					cleanStderr ? `[stderr 摘要]\n${cleanStderr.slice(0, 400)}` : "",
				].filter(Boolean);
				return { content: [{ type: "text", text: `${partialParts.join("\n\n")}${metaLine.replace("status=running", `status=${details.status}`)}` }], details };
			}

			if (blockedReason) {
				details.status = "blocked";
				details.stopReason = blockedReason;
				details.unitReport = await recordBlockedUnit(effectiveBusDir, dispatchedUnit, blockedReason, effectiveDelegateId);
				emitSubagentEnd("blocked", blockedReason, { unitReport: details.unitReport, execution: details.execution, unitId: unitId || null });
				const action = details.unitReport === "recorded" ? "已回写 blocked，核实已有结果后再恢复。" : details.unitReport === "stale" ? "单元已更新，未覆盖新状态，请核对当前尝试。" : "请核实单元并回报 blocked。";
				const note = "[UNIT_BLOCKED] " + blockedReason + "。" + action + "勿自动重派。"
				const partial = truncateSubagentOutput(stripAnsiAndControl(latestAssistantText.trim() || streamingAssistantText.trim()));
				return { content: [{ type: "text", text: [note, handoffWarningBanner, violationBanner, budgetCutoffBanner, partial, metaLine.replace("status=running", "status=blocked")].filter(Boolean).join("\n") }], details };
			}
			details.status = "completed";
			emitSubagentEnd("completed", details.stopReason || "completed", { receiptOk: Boolean((details.receipt as { ok?: boolean } | undefined)?.ok ?? true) });
			const body = truncateSubagentOutput(stripAnsiAndControl(latestAssistantText.trim() || streamingAssistantText.trim()) || "(子代理未返回文本输出)");
			return { content: [{ type: "text", text: `${cooldownNoticeBanner}${singleFamilyBanner}${normNoticeBanner}${branchNote}${handoffWarningBanner}${violationBanner}${budgetCutoffBanner}${body}${metaLine.replace("status=running", "status=completed")}` }], details };
		},
	});
}
