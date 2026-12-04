/**
 * zee Pi Extension v5.4.0 — 个人主厨自动驾驶编排器 + zee_subagent 并行引擎
 *
 * 保留硬核能力并对齐官方指南双端同效升级：
 * 1. 18 个干净命令（/zee、/zee-plan、/zee-verify、/zee-review、/zee-interrogate、/zee-arena、/zee-prove、/zee-why、/zee-catchup、/zee-night、/zee-retro、/zee-setup、/zee-reframe、/zee-unslop、/zee-help、/zee-restate、/zee-mode、/zee-hud），默认 auto 开箱即用
 * 2. 1 行状态栏徽章（setStatus("zee-mode") 实时展示模式/锁、运行中子代理数 sub:N 与当前单元进度 U?(done/total)，绝不调用 setFooter()，静默支持 Print/JSON/ZEE_WORKER=1；非交互 pi -p 主会话仍注入路由）
 *    + 编辑器上方多行 HUD（setWidget("zee-hud")，渲染见 hud.ts）：单元/并发批次/全阻塞/预算/成本/子代理在途任务与工具/最近决策
 * 3. 工具级安全守卫与会话生命周期：项目 denyCommands + 跨平台破坏性命令 + plan/review 写路径锁与 agent_before_settle 脏树回查 + /zee-night 自动续命与 sessionId 隔离 + session_compact 紧凑总线胶囊 + 技能去重防遮蔽
 * 4. zee_subagent：严格 Schema + ctx.model 作者家族兜底、自动装配角色契约与回执验真、自动绑总线与 100% 硬预算断路、构建/测试命令连败与 6 步乒乓死循环早停、已提交 worktree 保留保护、写前脱敏与 events.jsonl 遥测
 */

import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type AgentBeforeSettleEvent,
	type BeforeAgentStartEvent,
	type ExtensionAPI,
	type ExtensionContext,
	type JsonAgentSessionEvent,
	type Skill,
	isToolCallEventType,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	appendBusEvent,
	assembleRoleBrief,
	atomicWriteJson,
	checkBudgetGate,
	checkProjectDenyCommands,
	classifyTransientProviderFailure,
	clearModelCooldown,
	enforcePiRoleTools,
	ensureNodeModulesMount,
	evaluateDestructiveCommand,
	evaluateNightContinuation,
	extractModelFamily,
	findHealthyPiFallback,
	getModelCooldown,
	getRunsRoot,
	isWriteAllowedUnderGate as sharedIsWriteAllowedUnderGate,
	killProcessTree,
	makeModelHealthKey,
	mapRoleToSlotName,
	recordModelCooldown,
	listUnsavedWorktreeEntries,
	redactSensitiveText,
	repoKeyCandidates,
	resolveDefaultMaxDelegates,
	resolveGitRoot,
	resolveRepoRunDir,
	resolveSafeWorktreeBranch,
	sanitizeSlug,
	stripAnsiAndControl,
	unmountNodeModulesLink,
	verifyWorkerReceipt,
	withFileLock,
} from "./lib-bridge.ts";

import { buildHudRun, createZeeHud, describeToolArgs, summarizeSubagentTask, type HudHostContext, type HudMode, type HudRun, type HudSubagentStatus } from "./hud.ts";

export { resolveSafeWorktreeBranch };
export { renderHudLines, renderZeeHud, summarizeSubagentTask } from "./hud.ts";
export type ZeeMode = "off" | "auto" | "strict";
export type GateMode = "none" | "plan" | "review";

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_ROOT = path.resolve(EXTENSION_DIR, "..", "skills");
const ZEE_SKILL_DIR = path.join(SKILLS_ROOT, "zee");
const WORKER_GUARD_PATH = path.join(EXTENSION_DIR, "worker-guard.ts");

const ROLE_DEFAULT_TIMEOUT_MS: Record<string, number> = {
	scout: 240_000,
	judge: 240_000,
	verifier: 300_000,
	reviewer: 480_000,
	architect: 600_000,
	coder: 600_000,
	ui: 600_000,
};
const DEFAULT_SUBAGENT_TIMEOUT_MS = 300_000;
const MAX_SUBAGENT_TIMEOUT_MS = 1_800_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const ROLE_DEFAULT_IDLE_TIMEOUT_MS: Record<string, number> = { reviewer: 180_000 };
const TOOL_EXEC_IDLE_TIMEOUT_MS = 180_000;
const THINKING_STREAM_TIMEOUT_MS = 240_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const EXIT_CLOSE_GRACE_MS = 2_000;
const MAX_STDERR_CHARS = 65_536;
const DEFAULT_MAX_REPEAT_ERRORS = 4;
const READ_ONLY_AUDIT_ROLES = new Set(["scout", "architect", "judge", "verifier", "reviewer"]);
const BUILTIN_WORKER_ROLES = new Set(["scout", "architect", "ui", "coder", "verifier", "reviewer", "judge", "adversary"]);
const MIN_ROLE_TIMEOUT_FLOOR_MS = 120_000;
const SAFE_TIMEOUT_ROLES = new Set(["scout", "judge", "verifier", "reviewer", "coder", "ui", "architect"]);
const DEFAULT_NIGHT_STALE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WORKTREE_LOCK_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_COMMAND_FAILURE_LIMIT = 5;
const DEFAULT_MAX_CONCURRENT_SUBAGENTS = 4;
const MAX_ARGV_PROMPT_BYTES = 8192;

const STATIC_ZEE_SKILL_NAMES = [
	"zee",
	"zee-plan",
	"zee-verify",
	"zee-review",
	"zee-night",
	"zee-retro",
	"zee-setup",
	"zee-interrogate",
	"zee-arena",
	"zee-prove",
	"zee-why",
	"zee-catchup",
	"zee-reframe",
	"zee-unslop",
	"zee-help",
	"zee-restate",
];
const AUTO_WAKE_SKILL_NAMES = ["zee", "zee-why", "zee-catchup"] as const;

function collectBundledZeeSkillNames(): Set<string> {
	const set = new Set<string>(STATIC_ZEE_SKILL_NAMES);
	try {
		if (fs.existsSync(SKILLS_ROOT)) {
			for (const ent of fs.readdirSync(SKILLS_ROOT, { withFileTypes: true })) {
				if (ent.isDirectory()) set.add(ent.name.toLowerCase());
			}
		}
	} catch {}
	return set;
}
const BUNDLED_ZEE_SKILL_NAMES = collectBundledZeeSkillNames();

function parseSimpleFrontmatter(raw: string): Record<string, string> {
	const out: Record<string, string> = {};
	const match = raw.match(/^(?:\ufeff)?---\r?\n([\s\S]*?)\r?\n---/);
	if (!match) return out;
	for (const line of match[1].split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim();
		let val = line.slice(idx + 1).trim();
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			val = val.slice(1, -1);
		}
		if (key) out[key] = val;
	}
	return out;
}

let cachedBundledAutoSkills: Skill[] | null = null;

export function loadBundledAutoSkills(): Skill[] {
	if (cachedBundledAutoSkills) {
		return cachedBundledAutoSkills.map((s) => ({ ...s, sourceInfo: { ...s.sourceInfo } }));
	}
	const skills: Skill[] = [];
	for (const skillName of AUTO_WAKE_SKILL_NAMES) {
		const baseDir = path.join(SKILLS_ROOT, skillName);
		const filePath = path.join(baseDir, "SKILL.md");
		if (!fs.existsSync(filePath)) continue;
		try {
			const raw = fs.readFileSync(filePath, "utf8");
			const fm = parseSimpleFrontmatter(raw);
			const description = (fm.description || "").trim();
			if (!description) continue;
			skills.push({
				name: (fm.name || skillName).trim(),
				description,
				filePath,
				baseDir,
				sourceInfo: {
					path: filePath,
					source: "zee-bundled",
					scope: "user",
					origin: "package",
					baseDir,
				},
				disableModelInvocation: fm["disable-model-invocation"] === "true",
			});
		} catch {}
	}
	cachedBundledAutoSkills = skills;
	return skills.map((s) => ({ ...s, sourceInfo: { ...s.sourceInfo } }));
}

export function resolveEffectiveSubagentTimeout(role: string, requestedMs?: number): number {
	const r = String(role || "").trim().toLowerCase();
	const fallbackDefault = ROLE_DEFAULT_TIMEOUT_MS[r] ?? DEFAULT_SUBAGENT_TIMEOUT_MS;
	let candidate = typeof requestedMs === "number" && Number.isFinite(requestedMs) ? requestedMs : fallbackDefault;
	if (process.env.ZEE_ALLOW_SHORT_TIMEOUT !== "1" && SAFE_TIMEOUT_ROLES.has(r)) {
		candidate = Math.max(MIN_ROLE_TIMEOUT_FLOOR_MS, candidate);
	}
	return Math.min(MAX_SUBAGENT_TIMEOUT_MS, Math.max(5000, candidate));
}
const WORKER_SENTINELS = ["[zee-worker]", "# zee Worker Standing Contract", "You are already running as a delegate"];

export function expandBundledZeeSkill(skillName: string, args = ""): string {
	const skillBaseDir = path.join(SKILLS_ROOT, skillName);
	const skillFilePath = path.join(skillBaseDir, "SKILL.md");
	const raw = fs.readFileSync(skillFilePath, "utf8");
	const body = raw.replace(/^(?:\ufeff)?---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
	const zeeToolCli = path.join(ZEE_SKILL_DIR, "scripts", "zee-tool.mjs");
	const block = `<skill name="${skillName}" location="${skillFilePath}">\nReferences are relative to ${skillBaseDir}.\nZee Core Root: ${ZEE_SKILL_DIR}\nZee Tool CLI: node "${zeeToolCli}"\n\n${body}\n</skill>`;
	const trimmedArgs = String(args || "").trim();
	return trimmedArgs ? `${block}\n\n${trimmedArgs}` : block;
}

function containsWorkerSentinel(text: string): boolean {
	return Boolean(text && WORKER_SENTINELS.some((marker) => text.includes(marker)));
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
		.map((b) => b.text)
		.join("\n");
}

function isSubagentSession(ctx: ExtensionContext, promptText?: string): boolean {
	if (process.env.ZEE_WORKER === "1") return true;
	if (promptText && containsWorkerSentinel(promptText)) return true;
	const branch = ctx.sessionManager?.getBranch?.() || [];
	for (const entry of branch) {
		if (entry.type === "message" && entry.message && entry.message.role === "user") {
			if (containsWorkerSentinel(extractMessageText(entry.message.content))) return true;
			break;
		}
	}
	return false;
}

function isSubagentContext(event: BeforeAgentStartEvent, ctx: ExtensionContext): boolean {
	return isSubagentSession(ctx, event.messageType === "user" ? event.prompt : undefined);
}

export function isWriteAllowedUnderGate(rawPath: string, cwd: string, gateMode: Exclude<GateMode, "none">): boolean {
	return sharedIsWriteAllowedUnderGate(rawPath, cwd, gateMode);
}

let cachedZeeConfig: { key: string; cfg: Record<string, unknown> | null } | null = null;

function readZeeConfigCached(
	configPath = process.env.ZEE_CONFIG_PATH?.trim() || path.join(os.homedir(), ".agents", "zee-config.json"),
): Record<string, unknown> | null {
	const resolved = path.resolve(configPath);
	try {
		const st = fs.statSync(resolved);
		const cacheKey = `${resolved}:${st.ino}:${st.mtimeMs}:${st.size}`;
		if (cachedZeeConfig && cachedZeeConfig.key === cacheKey) return cachedZeeConfig.cfg;
		const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as Record<string, unknown>;
		cachedZeeConfig = { key: cacheKey, cfg: parsed };
		return parsed;
	} catch {
		return null;
	}
}

function isSingleFamilyFromConfig(configPath?: string): boolean {
	const cfg = readZeeConfigCached(configPath);
	const harnesses = cfg?.harnesses as Record<string, Record<string, unknown>> | undefined;
	return Boolean(harnesses?.pi?.singleFamily || cfg?.singleFamily);
}

function collectPiBindingsFromConfig(
	configPath = process.env.ZEE_CONFIG_PATH?.trim() || path.join(os.homedir(), ".agents", "zee-config.json"),
): Array<{ providerInstanceId: string; model: string }> {
	const cfg = readZeeConfigCached(configPath);
	if (!cfg) return [];
	try {
		const out: Array<{ providerInstanceId: string; model: string }> = [];
		const seen = new Set<string>();
		const pushPair = (pRaw: unknown, mRaw: unknown) => {
			if (typeof pRaw !== "string" || typeof mRaw !== "string") return;
			const p = pRaw.trim();
			const m = mRaw.trim();
			if (!p || !m) return;
			const key = `${p}\0${m}`;
			if (!seen.has(key)) { seen.add(key); out.push({ providerInstanceId: p, model: m }); }
		};
		const walk = (node: unknown) => {
			if (!node || typeof node !== "object") return;
			if (Array.isArray(node)) { node.forEach(walk); return; }
			const obj = node as Record<string, unknown>;
			const bindingsObj = obj.bindings && typeof obj.bindings === "object" ? (obj.bindings as Record<string, unknown>) : null;
			const hasNonPiBindingsOnly = Boolean(bindingsObj && Object.keys(bindingsObj).length > 0 && !bindingsObj.pi);
			if (hasNonPiBindingsOnly) return;
			if (bindingsObj?.pi) {
				walk(bindingsObj.pi);
				return;
			}
			if (typeof obj.providerInstanceId === "string" && typeof obj.model === "string") {
				pushPair(obj.providerInstanceId, obj.model);
			}
			for (const [k, val] of Object.entries(obj)) {
				if (k !== "bindings" && val && typeof val === "object") walk(val);
			}
		};
		const harnesses = cfg.harnesses as Record<string, Record<string, unknown>> | undefined;
		if (harnesses?.pi?.slots) walk(harnesses.pi.slots);
		if (cfg.slots) walk(cfg.slots);
		if (cfg.roles) walk(cfg.roles);
		return out;
	} catch {
		return [];
	}
}

export function resolvePiProviderModel(
	rawProvider?: string,
	rawModel?: string,
	configPath?: string,
): { provider?: string; model?: string; normalized: boolean; notice?: string } {
	const provider = rawProvider?.trim() || undefined;
	const model = rawModel?.trim() || undefined;
	if (!provider && !model) return { provider, model, normalized: false };

	const bindings = collectPiBindingsFromConfig(configPath);
	const knownProviders = new Set(bindings.map((b) => b.providerInstanceId.toLowerCase()));

	if (provider && model) {
		const joined = `${provider}/${model}`.toLowerCase();
		const exactJoined = bindings.find((b) => b.model.toLowerCase() === joined);
		if (exactJoined) {
			return {
				provider: exactJoined.providerInstanceId,
				model: exactJoined.model,
				normalized: true,
				notice: `已按 zee-config.json 自动归一 -> ${exactJoined.providerInstanceId}/${exactJoined.model}`,
			};
		}
		if (knownProviders.size > 0 && !knownProviders.has(provider.toLowerCase())) {
			const lowModel = model.toLowerCase();
			const byModel =
				bindings.find((b) => b.model.toLowerCase() === lowModel) ||
				bindings.find((b) => b.model.toLowerCase().endsWith(`/${provider.toLowerCase()}/${lowModel}`)) ||
				bindings.find((b) => b.model.toLowerCase().endsWith(`/${lowModel}`));
			if (byModel) {
				return {
					provider: byModel.providerInstanceId,
					model: byModel.model,
					normalized: true,
					notice: `已按 zee-config.json 自动纠偏 provider -> ${byModel.providerInstanceId}`,
				};
			}
		}
		if (/^(vm|devin|codex|antigravity|claudeagent|remote-[a-z0-9_-]+)$/i.test(provider) && !knownProviders.has(provider.toLowerCase())) {
			const validHint = knownProviders.size > 0 ? `可用 providerInstanceId：${[...knownProviders].join(", ")}` : "请查看 pi --list-models 第一列";
			throw new Error(`参数错误：provider="${provider}" 不是有效的 Pi provider ID（${validHint}）。`);
		}
		return { provider, model, normalized: false };
	}

	if (!provider && model && bindings.length > 0) {
		const low = model.toLowerCase();
		const matches = bindings.filter((b) => b.model.toLowerCase() === low || b.model.toLowerCase().endsWith(`/${low}`));
		const uniquePairs = new Map(matches.map((b) => [`${b.providerInstanceId}\0${b.model}`, b]));
		if (uniquePairs.size === 1) {
			const only = [...uniquePairs.values()][0];
			return {
				provider: only.providerInstanceId,
				model: only.model,
				normalized: true,
				notice: `已按 zee-config.json 自动补全 -> ${only.providerInstanceId}/${only.model}`,
			};
		}
	}
	return { provider, model, normalized: false };
}

export function reserveSubagentBudgetSlot(
	busDir: string,
	delegateId?: string,
): { allowed: boolean; reserved: boolean; deduplicated: boolean; reason: string; metrics?: Record<string, unknown> } | null {
	if (!busDir) return null;
	const statePath = path.join(busDir, "state.json");
	if (!fs.existsSync(statePath)) return null;
	try {
		return withFileLock(statePath, () => {
			if (!fs.existsSync(statePath)) return null;
			const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
			const cleanId = delegateId?.trim() || "";
			const gate = checkBudgetGate(busDir, { state: st, delegateId: cleanId });
			if (gate && gate.allowed === false) {
				return {
					allowed: false,
					reserved: false,
					deduplicated: false,
					reason: gate.reason || "[BUDGET_EXHAUSTED] 运行总线预算已达 100% 硬上限，停止派发新子代理，请立即合流交付。",
					metrics: gate.metrics,
				};
			}
			const countedIds = Array.isArray(st.countedDelegateIds)
				? st.countedDelegateIds.filter((x): x is string => typeof x === "string" && x.length > 0)
				: [];
			const alreadyCounted = Boolean(cleanId && countedIds.includes(cleanId));
			if (alreadyCounted) {
				return { allowed: true, reserved: false, deduplicated: true, reason: gate?.reason || "", metrics: gate?.metrics };
			}
			const dispatched = (Number(st.delegatesDispatched) || 0) + 1;
			st.delegatesDispatched = dispatched;
			if (cleanId) st.countedDelegateIds = [...countedIds, cleanId].slice(-200);
			st.updatedAt = new Date().toISOString();
			atomicWriteJson(statePath, st);
			return {
				allowed: true,
				reserved: true,
				deduplicated: false,
				reason: gate?.reason || "",
				metrics: gate?.metrics ? { ...gate.metrics, delegatesDispatched: dispatched } : undefined,
			};
		});
	} catch {
		return null;
	}
}

export function releaseSubagentBudgetSlot(busDir: string, delegateId?: string): boolean {
	if (!busDir) return false;
	const cleanId = delegateId?.trim() || "";
	if (!cleanId) return false;
	const statePath = path.join(busDir, "state.json");
	if (!fs.existsSync(statePath)) return false;
	try {
		return withFileLock(statePath, () => {
			if (!fs.existsSync(statePath)) return false;
			const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
			const countedIds = Array.isArray(st.countedDelegateIds)
				? st.countedDelegateIds.filter((x): x is string => typeof x === "string" && x.length > 0)
				: [];
			const idx = countedIds.lastIndexOf(cleanId);
			if (idx < 0) return false;
			countedIds.splice(idx, 1);
			st.countedDelegateIds = countedIds;
			st.delegatesDispatched = Math.max(0, (Number(st.delegatesDispatched) || 0) - 1);
			st.updatedAt = new Date().toISOString();
			atomicWriteJson(statePath, st);
			return true;
		});
	} catch {
		return false;
	}
}

export function recordSubagentBudgetAndCutoff(
	busDir: string,
	isAborted: boolean,
	delegateId?: string,
	usageDelta?: { cost?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number; turns?: number },
	opts?: { reserved?: boolean; recordUsageOnDedup?: boolean },
): { dispatched: number; maxDelegates: number; cutoffAt: number; cutoffTriggered: boolean; deduplicated: boolean } | null {
	if (!busDir) return null;
	const statePath = path.join(busDir, "state.json");
	if (!fs.existsSync(statePath)) return null;
	try {
		return withFileLock(statePath, () => {
			if (!fs.existsSync(statePath)) return null;
			const st = JSON.parse(fs.readFileSync(statePath, "utf8")) as Record<string, unknown>;
			const countedIds = Array.isArray(st.countedDelegateIds)
				? st.countedDelegateIds.filter((x): x is string => typeof x === "string" && x.length > 0)
				: [];
			const cleanId = delegateId?.trim() || "";
			const alreadyCounted = Boolean(cleanId && countedIds.includes(cleanId));
			const preReserved = Boolean(opts?.reserved);
			const shouldRecordMetadata = !alreadyCounted || preReserved || Boolean(opts?.recordUsageOnDedup);

			let dispatched = Number(st.delegatesDispatched) || 0;
			if (!alreadyCounted && !preReserved) {
				dispatched += 1;
				st.delegatesDispatched = dispatched;
				if (cleanId) st.countedDelegateIds = [...countedIds, cleanId].slice(-200);
			}
			if (shouldRecordMetadata) {
				if (isAborted) st.abortedDelegates = (Number(st.abortedDelegates) || 0) + 1;
				if (usageDelta) {
					const prevUsage = (st.usage && typeof st.usage === "object" ? st.usage : {}) as Record<string, unknown>;
					const addCost = Number(usageDelta.cost) || 0;
					const addIn = Number(usageDelta.input) || 0;
					const addOut = Number(usageDelta.output) || 0;
					const addCacheRead = Number(usageDelta.cacheRead) || 0;
					const addCacheWrite = Number(usageDelta.cacheWrite) || 0;
					const addTurns = Number(usageDelta.turns) || 0;
					const addTokens = addIn + addOut + addCacheRead + addCacheWrite;
					st.usage = {
						...prevUsage,
						costUsd: Math.round(((Number(prevUsage.costUsd) || 0) + addCost) * 1e6) / 1e6,
						inputTokens: (Number(prevUsage.inputTokens) || 0) + addIn,
						outputTokens: (Number(prevUsage.outputTokens) || 0) + addOut,
						cacheReadTokens: (Number(prevUsage.cacheReadTokens) || 0) + addCacheRead,
						cacheWriteTokens: (Number(prevUsage.cacheWriteTokens) || 0) + addCacheWrite,
						totalTokens: (Number(prevUsage.totalTokens) || 0) + addTokens,
						turns: (Number(prevUsage.turns) || 0) + addTurns,
					};
				}
				st.updatedAt = new Date().toISOString();
				atomicWriteJson(statePath, st);
			}
			const budget = (st.budget && typeof st.budget === "object" ? st.budget : {}) as Record<string, unknown>;
			const maxDelegates = Math.max(
				1,
				Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(String(st.mode || "")),
			);
			const cutoffRatio = Math.min(0.95, Math.max(0.5, Number(budget.cutoffRatio) || 0.7));
			const cutoffAt = Math.max(1, Math.ceil(maxDelegates * cutoffRatio));
			return {
				dispatched,
				maxDelegates,
				cutoffAt,
				cutoffTriggered: dispatched >= cutoffAt,
				deduplicated: alreadyCounted && !preReserved,
			};
		});
	} catch {
		return null;
	}
}

export function persistPartialSalvage(busDir: string, role: string, rescuedText: string): string | undefined {
	if (!busDir || !rescuedText || rescuedText.length < 2048) return undefined;
	try {
		const artDir = path.join(busDir, "artifacts");
		fs.mkdirSync(artDir, { recursive: true });
		const rand = Math.random().toString(36).slice(2, 8);
		const filePath = path.join(artDir, `partial-${sanitizeSlug(role)}-${Date.now()}-${rand}.md`);
		const redacted = redactSensitiveText(rescuedText);
		fs.writeFileSync(filePath, `${redacted}\n`, "utf8");
		return filePath;
	} catch {
		return undefined;
	}
}

function isWorktreeActiveLocked(wtPath: string): boolean {
	const lockPath = `${wtPath}.zee-lock.json`;
	if (!fs.existsSync(lockPath)) return false;
	try {
		const data = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown; createdAt?: string };
		const createdMs = Date.parse(data?.createdAt || "");
		const maxTtlRaw = Number(process.env.ZEE_WORKTREE_LOCK_TTL_MS);
		const maxTtlMs = Number.isFinite(maxTtlRaw) && maxTtlRaw > 0 ? maxTtlRaw : DEFAULT_WORKTREE_LOCK_TTL_MS;
		if (Number.isFinite(createdMs) && Date.now() - createdMs > maxTtlMs) return false;
		const pid = Number(data?.pid);
		if (Number.isInteger(pid) && pid > 0) {
			try { process.kill(pid, 0); return true; }
			catch (e) { return Boolean((e as NodeJS.ErrnoException)?.code === "EPERM"); }
		}
		return false;
	} catch {
		return false;
	}
}

function prepareAtomicWorktree(spec: { repoRoot: string; slug: string; lane: string; baseRef: string; branch?: string }) {
	const absRepo = path.resolve(spec.repoRoot);
	if (!fs.existsSync(absRepo)) throw new Error(`主仓库不存在：${absRepo}`);
	let baseSha = "";
	try {
		baseSha = execFileSync("git", ["-C", absRepo, "rev-parse", "--verify", "--quiet", `${spec.baseRef}^{commit}`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		throw new Error(`无法创建 worktree：基准引用 "${spec.baseRef}" 不存在（0→1 空仓请先执行 init-run --ensure-git 或创建首次提交）。`);
	}
	const wtRoot = path.join(resolveRepoRunDir(getRunsRoot(), absRepo), sanitizeSlug(spec.slug), "worktrees");
	const wtPath = path.join(wtRoot, sanitizeSlug(spec.lane));
	fs.mkdirSync(wtRoot, { recursive: true });

	if (fs.existsSync(wtPath)) {
		if (isWorktreeActiveLocked(wtPath)) {
			throw new Error(`worktree 正被活跃子代理占用，拒绝覆盖：${wtPath}`);
		}
		const unsaved = listUnsavedWorktreeEntries(wtPath);
		if (!unsaved || unsaved.changed.length > 0 || unsaved.ignored.length > 0) {
			throw new Error(`worktree 目录存在未提交改动或被忽略的本地数据，拒绝覆盖：${wtPath}`);
		}
		unmountNodeModulesLink(wtPath);
		try { execFileSync("git", ["-C", absRepo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" }); }
		catch { fs.rmSync(wtPath, { recursive: true, force: true }); }
		if (fs.existsSync(wtPath)) {
			fs.rmSync(wtPath, { recursive: true, force: true });
			try { execFileSync("git", ["-C", absRepo, "worktree", "prune"], { stdio: "ignore" }); } catch {}
		}
	}

	const gitArgs = ["-C", absRepo, "worktree", "add"];
	const rawBranch = spec.branch?.trim();
	const branch = rawBranch ? resolveSafeWorktreeBranch(absRepo, rawBranch).branch : undefined;
	if (branch) {
		let exists = false;
		try { execFileSync("git", ["-C", absRepo, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { stdio: "ignore" }); exists = true; } catch {}
		if (exists) gitArgs.push(wtPath, branch);
		else gitArgs.push("-b", branch, wtPath, spec.baseRef);
	} else {
		gitArgs.push("--detach", wtPath, spec.baseRef);
	}
	execFileSync("git", gitArgs, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	const mountedNodeModules = ensureNodeModulesMount(absRepo, wtPath);
	return { wtPath, branch, mountedNodeModules, baseSha };
}

function writeWorktreeActiveLock(wtPath: string, role: string): string {
	const lockPath = `${wtPath}.zee-lock.json`;
	try { fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, role, createdAt: new Date().toISOString() }) + "\n", "utf8"); } catch {}
	return lockPath;
}

function removeWorktreeActiveLock(lockPath: string | undefined): void {
	if (!lockPath) return;
	try { fs.rmSync(lockPath, { force: true }); } catch {}
}

export function readGitSnapshot(cwd: string): { isGit: boolean; head: string; statusLines: string[] } {
	let statusLines: string[] = [];
	try {
		const statusRaw = execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", "--untracked-files=normal"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		statusLines = statusRaw.split(/\r?\n/).filter((l) => l.trim().length > 0);
	} catch {
		return { isGit: false, head: "", statusLines: [] };
	}
	let head = "";
	try {
		head = execFileSync("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	} catch {}
	return { isGit: true, head, statusLines };
}

function expandUntrackedDirPaths(cwd: string, relDir: string): string[] {
	try {
		const raw = execFileSync("git", ["-C", cwd, "-c", "core.quotepath=false", "status", "--porcelain", "-uall", "--", relDir], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		const out: string[] = [];
		for (const line of raw.split(/\r?\n/)) {
			if (!line.trim()) continue;
			out.push(...parsePorcelainPaths(line));
		}
		return out.length > 0 ? out : [relDir];
	} catch {
		return [relDir];
	}
}

function parsePorcelainPaths(line: string): string[] {
	const body = line.length > 3 ? line.slice(3).trim() : "";
	if (!body) return [];
	const parts = body.includes(" -> ") ? body.split(" -> ") : [body];
	return parts.map((p) => p.replace(/^"|"$/g, "").trim()).filter(Boolean);
}

function inferGateFromZeeArgs(args: string): GateMode {
	const t = args.trim();
	if (/^(?:plan|init)\b/i.test(t) && !/(?:--autopilot|直接实施|全自动|自动驾驶)/i.test(t)) return "plan";
	if (/^(?:review|verify\s+run)\b/i.test(t)) return "review";
	return "none";
}

function isBenignReadOnlySearchCommand(toolName: string, rawArgsObj: unknown): boolean {
	if (toolName !== "bash" && toolName !== "powershell") return false;
	const cmd = rawArgsObj && typeof rawArgsObj === "object" && "command" in rawArgsObj ? String((rawArgsObj as { command?: unknown }).command ?? "").trim() : "";
	return /^(?:rg|grep|egrep|fgrep|diff|findstr|select-string|sls|git\s+(?:diff|grep|status|log))\b/i.test(cmd);
}

const BUILD_OR_TEST_CMD_RE =
	/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|typecheck|lint|check|verify)\b|\bnpx\s+(?:tsc|vitest|jest|playwright|mocha|eslint|biome)\b|\bnode\s+(?:--test\b|--check\b|[^\s]*verify-ctl\.mjs\b|[^\s]*blind-eval\.mjs\b)|\b(?:pytest|cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)|tsc|vitest|jest|mocha|ruff|mypy|gradle\s+(?:test|build)|mvn\s+(?:test|compile|package)|make\s+(?:test|build|check))\b/i;

export function normalizeBuildOrTestCommand(toolName: string, rawArgsObj: unknown): string | null {
	if (toolName !== "bash" && toolName !== "powershell") return null;
	if (isBenignReadOnlySearchCommand(toolName, rawArgsObj)) return null;
	const raw =
		rawArgsObj && typeof rawArgsObj === "object" && "command" in rawArgsObj
			? String((rawArgsObj as { command?: unknown }).command ?? "")
			: "";
	if (!raw.trim()) return null;
	let norm = raw
		.trim()
		.replace(/\s+/g, " ")
		.replace(/^(?:cd\s+[^&;|]+\s*(?:&&|;)\s*)+/i, "")
		.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, "")
		.replace(/\s*(?:2>&1|\|\s*(?:head|tail)\b.*)$/i, "")
		.trim();
	if (!norm || !BUILD_OR_TEST_CMD_RE.test(norm)) return null;
	return norm.toLowerCase();
}

export function extractToolErrorSignature(result: unknown): string {
	if (result === undefined || result === null) return "generic_err";
	let exitCode = "";
	let rawText = "";
	if (typeof result === "string") {
		rawText = result;
	} else if (typeof result === "object") {
		const obj = result as Record<string, unknown>;
		if (obj.exitCode !== undefined && obj.exitCode !== null) exitCode = `exit=${obj.exitCode}`;
		else if (obj.code !== undefined && obj.code !== null && typeof obj.code !== "object") exitCode = `code=${obj.code}`;
		if (typeof obj.stderr === "string" && obj.stderr.trim()) rawText = obj.stderr;
		else if (typeof obj.error === "string" && obj.error.trim()) rawText = obj.error;
		else if (typeof obj.message === "string" && obj.message.trim()) rawText = obj.message;
		else if (obj.content !== undefined) rawText = extractMessageText(obj.content);
		else if (typeof obj.output === "string") rawText = obj.output;
	}
	const cleanLines = stripAnsiAndControl(rawText)
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const chosen =
		cleanLines.find((l) => /\b(?:error|err|fail|failed|exception|assert|syntaxerror|typeerror|referenceerror|enoent|eaddrinuse)\b|✗|✖|FAIL/i.test(l)) ||
		cleanLines[0] ||
		"";
	const normLine = chosen
		.replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
		.replace(/\b[0-9a-f]{7,40}\b/gi, "<hex>")
		.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 120);
	if (!exitCode && !normLine) return "generic_err";
	return [exitCode, normLine].filter(Boolean).join("|");
}

function summarizeStepTarget(toolName: string, rawArgsObj: unknown): string {
	if (!rawArgsObj || typeof rawArgsObj !== "object") return toolName;
	const a = rawArgsObj as Record<string, unknown>;
	if (typeof a.path === "string" && a.path.trim()) return `${toolName}:${a.path.trim()}`;
	if (typeof a.file === "string" && a.file.trim()) return `${toolName}:${a.file.trim()}`;
	if (typeof a.command === "string" && a.command.trim()) {
		const cmd = a.command.trim().replace(/\s+/g, " ").slice(0, 120);
		return `${toolName}:${cmd}`;
	}
	if (typeof a.pattern === "string" && a.pattern.trim()) return `${toolName}:${a.pattern.trim()}`;
	return toolName;
}

export function isAlternatingSixStepCycle(history: string[], requireAtLeastOneError = false): boolean {
	if (history.length < 6) return false;
	const tail = history.slice(-6);
	const [a, b, a2, b2, a3, b3] = tail;
	if (!a || !b || a === b) return false;
	if (a !== a2 || a !== a3 || b !== b2 || b !== b3) return false;
	if (requireAtLeastOneError && !a.endsWith(":ERR") && !b.endsWith(":ERR")) return false;
	return true;
}

function getNightStaleMs(): number {
	const n = Number(process.env.ZEE_NIGHT_STALE_MS);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_NIGHT_STALE_MS;
}

export function findUnfinishedNightRun(cwd: string, sessionId?: string): { slug: string; resumeNext: string | null } | null {
	const runsRoot = getRunsRoot();
	if (!cwd || !fs.existsSync(runsRoot)) return null;
	const maxAgeMs = getNightStaleMs();
	const now = Date.now();
	const cleanSid = typeof sessionId === "string" ? sessionId.trim() : "";
	let latest: { slug: string; resumeNext: string | null; tsMs: number; hasReport: boolean } | null = null;
	try {
		const gitRoot = resolveGitRoot(cwd);
		const keySet = new Set<string>(repoKeyCandidates(cwd));
		if (gitRoot) repoKeyCandidates(gitRoot).forEach((k: string) => keySet.add(k));
		for (const key of keySet) {
			const repoRunDir = path.join(runsRoot, key);
			if (!fs.existsSync(repoRunDir)) continue;
			for (const ent of fs.readdirSync(repoRunDir, { withFileTypes: true })) {
				if (!ent.isDirectory()) continue;
				const runDir = path.join(repoRunDir, ent.name);
				const sp = path.join(runDir, "state.json");
				if (!fs.existsSync(sp)) continue;
				try {
					const st = JSON.parse(fs.readFileSync(sp, "utf8")) as {
						mode?: string;
						status?: string;
						slug?: string;
						conversationId?: string | null;
						resumeNext?: string | null;
						updatedAt?: string;
						createdAt?: string;
					};
					if (st.mode !== "night" || st.status !== "running") continue;
					const stateCid = typeof st.conversationId === "string" ? st.conversationId.trim() : "";
					if (cleanSid && (!stateCid || stateCid !== cleanSid)) continue;
					const tsMs = Date.parse(st.updatedAt || st.createdAt || "") || fs.statSync(sp).mtimeMs;
					if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
					if (!latest || tsMs > latest.tsMs) {
						latest = {
							slug: String(st.slug || ent.name),
							resumeNext: st.resumeNext ?? null,
							tsMs,
							hasReport: fs.existsSync(path.join(runDir, "morning-report.md")),
						};
					}
				} catch {}
			}
		}
	} catch {
		return null;
	}
	return latest && !latest.hasReport ? { slug: latest.slug, resumeNext: latest.resumeNext } : null;
}

function findActiveNightRunForSession(
	cwd: string,
	sessionId: string,
): { st: Record<string, unknown>; runDir: string; slug: string } | null {
	const cleanSid = String(sessionId || "").trim();
	return findLatestActiveRun(cwd, (st) => {
		if (st.mode !== "night" || String(st.status || "").toLowerCase() !== "running") return false;
		const stateCid = typeof st.conversationId === "string" ? st.conversationId.trim() : "";
		if (cleanSid) {
			if (!stateCid || stateCid !== cleanSid) return false;
		} else if (stateCid) {
			return false;
		}
		return true;
	});
}

export interface ActiveUnitProgress {
	slug: string;
	currentUnitId: string | null;
	done: number;
	total: number;
	label: string;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "planned", "in_progress"]);

/** 扫描当前仓库（含 git 根别名）下 24h 内最近更新的活动运行总线 */
function findLatestActiveRun(
	cwd: string,
	accept: (st: Record<string, unknown>) => boolean,
): { st: Record<string, unknown>; runDir: string; slug: string } | null {
	try {
		const runsRoot = getRunsRoot();
		if (!fs.existsSync(runsRoot)) return null;
		const keySet = new Set<string>(repoKeyCandidates(cwd));
		const gitRoot = resolveGitRoot(cwd);
		if (gitRoot) repoKeyCandidates(gitRoot).forEach((k) => keySet.add(k));
		const maxAgeMs = getNightStaleMs();
		const now = Date.now();
		let latest: { tsMs: number; st: Record<string, unknown>; runDir: string; slug: string } | null = null;
		for (const key of keySet) {
			const repoRunDir = path.join(runsRoot, key);
			if (!fs.existsSync(repoRunDir)) continue;
			for (const slug of fs.readdirSync(repoRunDir)) {
				const runDir = path.join(repoRunDir, slug);
				const sp = path.join(runDir, "state.json");
				if (!fs.existsSync(sp)) continue;
				try {
					const st = JSON.parse(fs.readFileSync(sp, "utf8")) as Record<string, unknown>;
					if (!ACTIVE_RUN_STATUSES.has(String(st.status || "").toLowerCase()) || !accept(st)) continue;
					const tsMs = Date.parse(String(st.updatedAt || st.createdAt || "")) || fs.statSync(sp).mtimeMs;
					if (Number.isFinite(tsMs) && now - tsMs > maxAgeMs) continue;
					if (!latest || tsMs > latest.tsMs) latest = { tsMs, st, runDir, slug };
				} catch {}
			}
		}
		return latest ? { st: latest.st, runDir: latest.runDir, slug: latest.slug } : null;
	} catch {
		return null;
	}
}

export function deriveUnitProgressFromHudRun(run: HudRun | null): ActiveUnitProgress | null {
	if (!run || !Array.isArray(run.units) || run.units.length === 0) return null;
	const total = run.units.length;
	const done = run.units.filter((u) => {
		const us = String(u?.status || "").toLowerCase();
		return us === "done" || us === "completed";
	}).length;
	const active =
		run.units.find((u) => String(u?.status || "").toLowerCase() === "in_progress") ||
		run.units.find((u) => String(u?.status || "").toLowerCase() === "pending") ||
		null;
	const currentUnitId = active?.id ? String(active.id) : null;
	const label = currentUnitId ? `${currentUnitId}(${done}/${total})` : `${done}/${total}`;
	return { slug: run.slug, currentUnitId, done, total, label };
}

/** HUD 用：不要求已拆分 units，running 但尚未规划的运行也展示 */
export function readActiveHudRun(cwd: string): HudRun | null {
	const found = findLatestActiveRun(cwd, () => true);
	return found ? buildHudRun(found.st, found.runDir, found.slug) : null;
}

export function readActiveRunUnitProgress(cwd: string): ActiveUnitProgress | null {
	const found = findLatestActiveRun(cwd, (s) => Array.isArray(s.units) && s.units.length > 0);
	if (!found) return null;
	const st = found.st as { slug?: string; units: Array<{ id?: string; status?: string }> };
	const total = st.units.length;
	const done = st.units.filter((u) => {
		const us = String(u?.status || "").toLowerCase();
		return us === "done" || us === "completed";
	}).length;
	const active =
		st.units.find((u) => String(u?.status || "").toLowerCase() === "in_progress") ||
		st.units.find((u) => String(u?.status || "").toLowerCase() === "pending") ||
		null;
	const currentUnitId = active?.id ? String(active.id) : null;
	const label = currentUnitId ? `${currentUnitId}(${done}/${total})` : `${done}/${total}`;
	return { slug: st.slug || found.slug, currentUnitId, done, total, label };
}

export function formatZeeStatusBadge({
	routingMode,
	writeGate,
	activeSubagents = 0,
	unitProgress = null,
	nightWarning = false,
}: {
	routingMode: ZeeMode;
	writeGate: GateMode;
	activeSubagents?: number;
	unitProgress?: ActiveUnitProgress | null;
	nightWarning?: boolean;
}): string | undefined {
	let base: string | undefined;
	if (writeGate !== "none") {
		base = `zee:${writeGate === "plan" ? "plan🔒" : "rev🔒"}`;
	} else if (nightWarning) {
		base = "zee:night⚠";
	} else if (routingMode === "off") {
		return undefined;
	} else {
		base = `zee:${routingMode}`;
	}
	const parts = [base];
	if (activeSubagents > 0) parts.push(`sub:${activeSubagents}`);
	if (unitProgress?.label) parts.push(unitProgress.label);
	return parts.join(" ");
}

function readRecentDecisionLines(busDir: string, limit = 3): string[] {
	const tsvPath = path.join(busDir, "decisions.tsv");
	if (!fs.existsSync(tsvPath)) return [];
	try {
		const raw = fs.readFileSync(tsvPath, "utf8");
		const rows = raw
			.split(/\r?\n/)
			.filter((l) => l.trim() && !l.startsWith("ts\t"))
			.slice(-limit);
		return rows.map((row) => {
			const cols = row.split("\t");
			const unit = cols[1] || "-";
			const phase = cols[2] || "-";
			const dec = (cols[3] || "").slice(0, 72);
			const res = (cols[6] || "").slice(0, 32);
			return `decision: ${unit}·${phase} ${dec}${res ? ` -> ${res}` : ""}`;
		});
	} catch {
		return [];
	}
}

export function buildCompactPickupCapsule(busDir: string, st: Record<string, unknown>, writeGate: GateMode): string {
	const slug = String(st.slug || path.basename(busDir));
	const mode = String(st.mode || "standard");
	const status = String(st.status || "running");
	const units = Array.isArray(st.units) ? (st.units as Array<Record<string, unknown>>) : [];
	const doneCount = units.filter((u) => {
		const s = String(u?.status || "").toLowerCase();
		return s === "done" || s === "completed" || s === "passed";
	}).length;
	const activeIds = units
		.filter((u) => {
			const s = String(u?.status || "").toLowerCase();
			return s === "in_progress" || s === "running";
		})
		.map((u) => String(u.id || ""))
		.filter(Boolean);
	const readyBatch = Array.isArray(st.readyParallelBatch)
		? st.readyParallelBatch.filter((x): x is string => typeof x === "string" && x.length > 0)
		: [];
	const blockedNote = st.allRemainingBlocked === true ? " | BLOCKED:allRemainingBlocked=true" : "";
	const batchNote = readyBatch.length > 0 ? ` | readyBatch=[${readyBatch.join(",")}]` : "";
	const activeNote = activeIds.length > 0 ? ` (active:${activeIds.join(",")})` : "";

	const budget = (st.budget && typeof st.budget === "object" ? st.budget : {}) as Record<string, unknown>;
	const dispatched = Number(st.delegatesDispatched) || 0;
	const maxDelegates = Math.max(1, Number(budget.maxDelegates ?? budget.maxSubagents) || resolveDefaultMaxDelegates(mode));
	const usage = (st.usage && typeof st.usage === "object" ? st.usage : {}) as Record<string, unknown>;
	const costUsd = Number(usage.costUsd) || 0;
	const costNote = costUsd > 0 ? ` | cost=$${costUsd.toFixed(3)}` : "";
	const predNote = typeof st.predicate === "string" && st.predicate.trim() ? ` | predicate=${st.predicate.trim().slice(0, 60)}` : "";
	const resumeNote = typeof st.resumeNext === "string" && st.resumeNext.trim() ? ` | resumeNext=${st.resumeNext.trim()}` : "";

	const lines: string[] = [
		`[zee-compact-pickup] 活跃运行总线上下文胶囊`,
		`busDir: ${busDir} | slug: ${slug} | mode: ${mode} | status: ${status} | writeGate: ${writeGate}`,
		`units: ${doneCount}/${units.length} done${activeNote}${batchNote}${blockedNote}`,
		`budget: delegates=${dispatched}/${maxDelegates}${costNote}${predNote}${resumeNote}`,
		...readRecentDecisionLines(busDir, 3),
	];
	return redactSensitiveText(lines.slice(0, 8).join("\n"));
}

function buildZeeSection(mode: Exclude<ZeeMode, "off">): string {
	const lines = [
		"## zee 个人主厨自动驾驶路由",
		mode === "strict"
			? `- Mode: **STRICT**（非闲聊工程任务须先加载 \`${ZEE_SKILL_DIR}/SKILL.md\` 并全自动交付）`
			: `- Mode: **AUTO**（纯问答直答；创建项目/新增需求/修改设计/Bug修复/性能迭代自动加载 \`${ZEE_SKILL_DIR}/SKILL.md\` 零干扰推进到底）`,
		"- **Skills & Subagents**: 自动唤醒技能（`zee` / `zee-why` / `zee-catchup`）已通过 `<available_skills>` 去重注入，其余显式单刀仅在用户输入 `/zee-*` 命令时激活；并发/隔离派发统一调用 `zee_subagent`（传递 `role`, `provider`, `model`, `thinkingLevel`, `worktree`, `authorFamily`）。",
	];
	return lines.join("\n");
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const envBin = process.env.ZEE_PI_BIN?.trim();
	if (envBin) {
		if (/\.(?:mjs|cjs|js|ts)$/i.test(envBin)) return { command: process.execPath, args: [envBin, ...args] };
		return { command: envBin, args };
	}
	const currentScript = process.argv[1];
	const isBunVirtual = currentScript !== undefined && (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	const looksLikePiScript = currentScript !== undefined && (currentScript.includes("pi-coding-agent") || path.basename(currentScript).replace(/\.[^.]+$/, "") === "pi");
	if (currentScript && !isBunVirtual && looksLikePiScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName) && execName.includes("pi")) return { command: process.execPath, args };
	return { command: "pi", args };
}

function truncateSubagentOutput(output: string): string {
	const initial = truncateHead(output, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!initial.truncated) return output;
	return `${initial.content}\n\n[输出已截断：省略 ${initial.totalBytes - initial.outputBytes} 字节，完整内容请通过总线文件传递]`;
}

const ZeeWorktreeSpecSchema = Type.Object(
	{
		repoRoot: Type.String(),
		slug: Type.String(),
		lane: Type.String(),
		baseRef: Type.String(),
		branch: Type.Optional(Type.String()),
		autoCleanup: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const ZeeSubagentParams = Type.Object(
	{
		task: Type.String({ description: "完整子代理任务提示词（内置角色将自动前置角色契约与项目门禁）" }),
		role: Type.Optional(Type.String({ description: "角色标识（scout / architect / ui / coder / verifier / reviewer / judge）" })),
		provider: Type.Optional(Type.String({ description: "模型提供方 ID（必须与 model 同传，切勿传路径前缀如 vm/devin/codex）" })),
		model: Type.Optional(Type.String({ description: "目标模型 ID 或 provider/model" })),
		authorFamily: Type.Optional(Type.String({ description: "当 role='reviewer'/'judge'/'adversary' 时传入作者家族（省略时自动以父会话模型家族兜底），拦截同家族自审" })),
		thinkingLevel: Type.Optional(
			Type.Union(
				[Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")],
				{ description: "思考强度" },
			),
		),
		tools: Type.Optional(Type.Array(Type.String(), { description: "最小权限工具白名单（按 role 硬兜底裁剪）" })),
		cwd: Type.Optional(Type.String({ description: "可选工作目录" })),
		busDir: Type.Optional(Type.String({ description: "运行总线绝对路径（缺省时自动绑定当前活跃运行总线）" })),
		worktree: Type.Optional(ZeeWorktreeSpecSchema),
		timeoutMs: Type.Optional(
			Type.Number({
				minimum: 5000,
				maximum: MAX_SUBAGENT_TIMEOUT_MS,
				description: "墙钟超时(ms)；推荐省略以使用角色默认值（scout/judge 240s, verifier 300s, reviewer 480s, coder/ui/architect 600s），勿传低于 120000",
			}),
		),
		idleTimeoutMs: Type.Optional(Type.Number({ minimum: 15000, maximum: 600000 })),
		maxRepeatToolErrors: Type.Optional(Type.Number({ minimum: 2, maximum: 10 })),
		commandFailureLimit: Type.Optional(Type.Number({ minimum: 2, maximum: 20, description: "同一构建/测试命令连续相同报错的早停阈值（默认 5）" })),
		delegateId: Type.Optional(Type.String({ description: "可选幂等派发 ID（与 resolve-model --delegate-id 对齐，避免双端重复扣预算）" })),
		includeSkills: Type.Optional(Type.Boolean()),
		bypassCooldown: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const ALLOWED_SUBAGENT_PARAM_KEYS = new Set(Object.keys((ZeeSubagentParams as { properties?: Record<string, unknown> }).properties ?? {}));
const ALLOWED_WORKTREE_PARAM_KEYS = new Set(Object.keys((ZeeWorktreeSpecSchema as { properties?: Record<string, unknown> }).properties ?? {}));

interface SubagentDetails {
	role: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	tools?: string[];
	cwd: string;
	worktreePath?: string;
	branch?: string;
	worktreeCleaned?: boolean;
	worktreePreservedReason?: string;
	mountedNodeModules?: boolean;
	partialArtifactPath?: string;
	budgetCutoffTriggered?: boolean;
	budgetExhausted?: boolean;
	cooldownSwitchedFrom?: string;
	receipt?: unknown;
	status: "running" | "completed" | "failed" | "aborted" | "timeout" | "idle_timeout" | "stagnancy_loop";
	exitCode: number | null;
	stopReason?: string;
	errorMessage?: string;
	roleViolation?: boolean;
	lastActions: string[];
	usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; contextTokens: number };
}

const PLAN_UNLOCK_RE =
	/^(?:(?:解锁|解除锁定|开始写代码|开始实现|开始实施|执行计划|按推荐|按计划|直接实施|直接开始|开始吧|开始干|实施吧|可以开始|好的?[,，。!\s]*(?:开始|实施|改|做|执行|按推荐|按计划))|(?:lgtm|proceed|go ahead|implement|approve|ship it)\b)/i;

export default function zeeExtension(pi: ExtensionAPI) {
	let routingMode: ZeeMode = (() => {
		const raw = String(pi.getFlag("zee-mode") ?? "").trim().toLowerCase();
		return raw === "auto" || raw === "strict" || raw === "off" ? raw : "auto";
	})();
	let writeGate: GateMode = "none";
	let gatePreSnapshot: Set<string> | null = null;
	let gateDirtyWarnedThisRun = false;
	let nightContinuationCount = 0;
	let activeSubagents = 0;
	let inFlightSlots = 0;
	const slotWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; cleanup?: () => void }> = [];
	const getMaxConcurrentSubagents = (): number => {
		const raw = Number(process.env.ZEE_MAX_CONCURRENT_SUBAGENTS);
		return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : DEFAULT_MAX_CONCURRENT_SUBAGENTS;
	};
	const acquireConcurrencySlot = (signal: AbortSignal | undefined, roleLabel: string): Promise<void> => {
		const limit = getMaxConcurrentSubagents();
		if (signal?.aborted) {
			return Promise.reject(new Error(`[zee_subagent:${roleLabel}] 排队等待并发槽位前已被取消。`));
		}
		if (inFlightSlots < limit) {
			inFlightSlots += 1;
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const waiter: { resolve: () => void; reject: (err: Error) => void; cleanup?: () => void } = { resolve, reject };
			if (signal) {
				const onAbort = () => {
					const idx = slotWaiters.indexOf(waiter);
					if (idx >= 0) slotWaiters.splice(idx, 1);
					reject(new Error(`[zee_subagent:${roleLabel}] 排队等待并发槽位时已被取消。`));
				};
				waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
				signal.addEventListener("abort", onAbort, { once: true });
			}
			slotWaiters.push(waiter);
		});
	};
	const releaseConcurrencySlot = () => {
		inFlightSlots = Math.max(0, inFlightSlots - 1);
		const limit = getMaxConcurrentSubagents();
		while (slotWaiters.length > 0 && inFlightSlots < limit) {
			const next = slotWaiters.shift()!;
			next.cleanup?.();
			inFlightSlots += 1;
			next.resolve();
		}
	};

	let hudMode: HudMode = "auto";
	const hud = createZeeHud({
		readRun: (cwd) => readActiveHudRun(cwd),
		getState: () => ({ routingMode, writeGate }),
	});

	const isSilentSession = (ctx: ExtensionContext): boolean => {
		if (process.env.ZEE_WORKER === "1" || !ctx.hasUI) return true;
		const m = (ctx as { mode?: unknown }).mode;
		return m === "print" || m === "json";
	};

	const updateStatusBar = (ctx: ExtensionContext, nightWarning = false, forceRefresh = false) => {
		if (isSilentSession(ctx)) return;
		const run = hud.refreshRun(ctx.cwd, forceRefresh);
		const unitProgress = deriveUnitProgressFromHudRun(run);
		const badge = formatZeeStatusBadge({ routingMode, writeGate, activeSubagents, unitProgress, nightWarning });
		ctx.ui.setStatus("zee-mode", badge);
		hud.attach(ctx as unknown as HudHostContext, { nightWarning, force: false });
	};

	const setHudMode = (next: HudMode, ctx: ExtensionContext, persist = true) => {
		hudMode = next;
		hud.setMode(next);
		if (persist) pi.appendEntry("zee-hud", { mode: next });
		updateStatusBar(ctx);
	};

	const setMode = (next: ZeeMode, ctx: ExtensionContext, persist = true) => {
		routingMode = next;
		if (persist) pi.appendEntry("zee-mode", { mode: next });
		updateStatusBar(ctx);
	};

	const captureGateSnapshot = (cwd: string): Set<string> | null => {
		const snap = readGitSnapshot(cwd);
		return snap.isGit ? new Set(snap.statusLines) : null;
	};

	const setGate = (next: GateMode, ctx: ExtensionContext, persist = true) => {
		const changed = writeGate !== next;
		writeGate = next;
		if (next === "none") gatePreSnapshot = null;
		else if (changed || gatePreSnapshot === null) gatePreSnapshot = captureGateSnapshot(ctx.cwd);
		if (persist) pi.appendEntry("zee-gate", { gate: next });
		updateStatusBar(ctx);
	};

	const restoreState = (ctx: ExtensionContext) => {
		const flagMode = String(pi.getFlag("zee-mode") ?? "").trim().toLowerCase();
		let nextMode: ZeeMode = flagMode === "auto" || flagMode === "strict" || flagMode === "off" ? flagMode : "auto";
		let nextGate: GateMode = "none";
		let foundMode = false;
		let foundGate = false;
		let nextHud: HudMode = "auto";
		let foundHud = false;
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i] as { type?: string; customType?: string; data?: { mode?: unknown; gate?: unknown } };
			if (entry.type !== "custom" || !entry.data) continue;
			if (!foundMode && entry.customType === "zee-mode") {
				const m = String(entry.data.mode ?? "").toLowerCase();
				if (m === "off" || m === "auto" || m === "strict") { nextMode = m; foundMode = true; }
			}
			if (!foundGate && entry.customType === "zee-gate") {
				const g = String(entry.data.gate ?? "").toLowerCase();
				if (g === "none" || g === "plan" || g === "review") { nextGate = g; foundGate = true; }
				else if (g === "init-design") { nextGate = "plan"; foundGate = true; }
			}
			if (!foundHud && entry.customType === "zee-hud") {
				const h = String(entry.data.mode ?? "").toLowerCase();
				if (h === "auto" || h === "on" || h === "off") { nextHud = h; foundHud = true; }
			}
			if (foundMode && foundGate && foundHud) break;
		}
		routingMode = nextMode;
		writeGate = nextGate;
		hudMode = nextHud;
		hud.setMode(nextHud);
		gatePreSnapshot = nextGate !== "none" ? captureGateSnapshot(ctx.cwd) : null;
		gateDirtyWarnedThisRun = false;
		nightContinuationCount = 0;
		updateStatusBar(ctx, false, true);
	};

	const checkAndAdvanceGateDirtySnapshot = (ctx: ExtensionContext): string | null => {
		if (writeGate === "none" || !gatePreSnapshot) return null;
		const postSnap = readGitSnapshot(ctx.cwd);
		if (!postSnap.isGit) return null;
		const newlyDirtyLines = postSnap.statusLines.filter((line) => !gatePreSnapshot!.has(line));
		const unexpectedPaths: string[] = [];
		for (const line of newlyDirtyLines) {
			const trimmed = line.trim();
			if (trimmed === "?? node_modules" || trimmed === "?? node_modules/") continue;
			for (const rel of parsePorcelainPaths(line)) {
				const targets =
					(writeGate === "plan" || writeGate === "review") && line.startsWith("?? ") && rel.endsWith("/") && rel !== "node_modules/"
						? expandUntrackedDirPaths(ctx.cwd, rel.replace(/\/+$/, ""))
						: [rel];
				for (const t of targets) {
					if (!sharedIsWriteAllowedUnderGate(t, ctx.cwd, writeGate)) unexpectedPaths.push(t);
				}
			}
		}
		gatePreSnapshot = new Set(postSnap.statusLines);
		if (unexpectedPaths.length === 0) return null;
		const unique = [...new Set(unexpectedPaths)];
		const preview = unique.slice(0, 5).join(", ") + (unique.length > 5 ? ` (+${unique.length - 5})` : "");
		return `[zee-${writeGate}🔒] 检测到保护锁期间新增非白名单仓库改动（可能由终端命令写入）：${preview}。请确认是否需要回滚。`;
	};

	pi.registerFlag("zee-mode", { type: "string", description: "启动时启用 zee 自动路由模式：auto（默认） | strict | off" });
	pi.on("session_start", (_e, ctx) => restoreState(ctx));
	pi.on("session_tree", (_e, ctx) => restoreState(ctx));
	pi.on("session_compact", (_e, ctx) => {
		if (isSubagentSession(ctx)) return;
		const sid = String(ctx.sessionManager?.getSessionId?.() || "").trim();
		const active = findLatestActiveRun(ctx.cwd, (st) => {
			const stateCid = typeof st.conversationId === "string" ? st.conversationId.trim() : "";
			return !stateCid || !sid || stateCid === sid;
		});
		if (!active) return;
		const capsule = buildCompactPickupCapsule(active.runDir, active.st, writeGate);
		pi.sendMessage?.(
			{
				customType: "zee-compact-pickup",
				content: capsule,
				display: false,
			},
			{ triggerTurn: false, deliverAs: "nextTurn" },
		);
	});
	pi.on("session_shutdown", (_e, ctx) => {
		hud.dispose();
		if (!isSilentSession(ctx)) ctx.ui.setStatus("zee-mode", undefined);
	});

	pi.on("agent_before_settle", async (event: AgentBeforeSettleEvent, ctx) => {
		if (isSubagentSession(ctx) || event.outcome !== "completed") return undefined;

		if (writeGate !== "none") {
			const warningMsg = checkAndAdvanceGateDirtySnapshot(ctx);
			if (warningMsg && !gateDirtyWarnedThisRun) {
				gateDirtyWarnedThisRun = true;
				if (isSilentSession(ctx)) {
					return {
						entries: [
							{
								type: "custom_message",
								customType: "zee-gate-dirty",
								content: warningMsg,
								display: true,
							},
						],
						continue: true,
					};
				}
				ctx.ui.notify(warningMsg, "warning");
			}
			return undefined;
		}

		const sid = String(ctx.sessionManager?.getSessionId?.() || "").trim();
		const nightRun = findActiveNightRunForSession(ctx.cwd, sid);
		if (!nightRun) return undefined;

		const res = evaluateNightContinuation({
			busDir: nightRun.runDir,
			state: nightRun.st,
			cwd: ctx.cwd,
			executionNum: nightContinuationCount,
		});
		if (res?.shouldContinue === true) {
			nightContinuationCount += 1;
			return {
				entries: [
					{
						type: "custom_message",
						customType: "zee-night-continue",
						content: res.reason,
						display: true,
					},
				],
				continue: true,
			};
		}
		return undefined;
	});

	pi.on("agent_settled", (_e, ctx) => {
		if (writeGate !== "none") {
			const warningMsg = checkAndAdvanceGateDirtySnapshot(ctx);
			if (warningMsg && !isSilentSession(ctx)) {
				ctx.ui.notify(warningMsg, "warning");
			}
		}

		if (writeGate === "review") setGate("none", ctx);
		if (isSilentSession(ctx)) return;

		const sid = String(ctx.sessionManager?.getSessionId?.() || "").trim();
		const unfinishedNight = findUnfinishedNightRun(ctx.cwd, sid);
		if (unfinishedNight && writeGate === "none") {
			updateStatusBar(ctx, true, true);
			ctx.ui.notify(
				`[zee-night] 过夜任务 (${unfinishedNight.slug}) 仍处于 running 且尚未输出 morning-report.md${unfinishedNight.resumeNext ? `（resumeNext=${unfinishedNight.resumeNext}）` : ""}，请收尾并生成晨报。`,
				"warning",
			);
		} else {
			updateStatusBar(ctx, false, true);
		}
	});

	pi.on("tool_result", (event, ctx) => {
		const toolName = String((event as { toolName?: unknown } | undefined)?.toolName ?? "").trim().toLowerCase();
		if (toolName === "bash" || toolName === "powershell" || toolName === "zee_subagent") {
			updateStatusBar(ctx, false, true);
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		const promptTrimmed = (event.messageType === "user" ? event.prompt || "" : "").trim();
		if (event.messageType === "user") {
			nightContinuationCount = 0;
			gateDirtyWarnedThisRun = false;
			const skillMatch = promptTrimmed.match(/^<skill\s+name="(zee(?:-[a-z-]+)?)"(?=[\s>])[\s\S]*?\n<\/skill>([\s\S]*)$/i);
			if (skillMatch) {
				const sName = skillMatch[1].toLowerCase();
				const skillArgs = (skillMatch[2] || "").trim();
				let nextGate: GateMode = "none";
				if (sName === "zee-plan") nextGate = "plan";
				else if (sName === "zee-review" || sName === "zee-interrogate" || sName === "zee-why" || sName === "zee-catchup" || sName === "zee-help" || sName === "zee-restate") nextGate = "review";
				else if (sName === "zee-verify") nextGate = /^run\b/i.test(skillArgs) ? "review" : "none";
				else if (sName === "zee") nextGate = inferGateFromZeeArgs(skillArgs);
				if (writeGate !== nextGate) setGate(nextGate, ctx);
			} else if (/^\/(?:skill:)?zee-plan\b/i.test(promptTrimmed) || /^\/(?:skill:)?zee\s+(?:plan|init)\b/i.test(promptTrimmed)) {
				const subMatch = promptTrimmed.match(/^\/(?:skill:)?zee\s+(.+)$/i);
				const nextGate = subMatch ? inferGateFromZeeArgs(subMatch[1]) : "plan";
				setGate(nextGate, ctx);
			} else if (/^\/(?:skill:)?zee-(?:review|interrogate|why|catchup|help|restate)\b/i.test(promptTrimmed) || /^\/(?:skill:)?zee\s+review\b/i.test(promptTrimmed) || /^\/(?:skill:)?zee-verify\s+run\b/i.test(promptTrimmed)) {
				setGate("review", ctx);
			} else if (
				/^\/(?:skill:)?zee(?:-(?:night|retro|verify|setup|reframe|unslop|arena|prove))?\b/i.test(promptTrimmed) ||
				(writeGate === "plan" && PLAN_UNLOCK_RE.test(promptTrimmed))
			) {
				const subMatch = promptTrimmed.match(/^\/(?:skill:)?zee\s+(.+)$/i);
				const nextGate = subMatch ? inferGateFromZeeArgs(subMatch[1]) : "none";
				if (writeGate !== nextGate) setGate(nextGate, ctx);
			}
		}

		const subagentCtx = isSubagentContext(event, ctx);
		if (event?.systemPromptOptions && Array.isArray(event.systemPromptOptions.skills)) {
			const skillsList = event.systemPromptOptions.skills;
			const filtered = skillsList.filter((s) => !s || !BUNDLED_ZEE_SKILL_NAMES.has(String(s.name || "").trim().toLowerCase()));
			if (!subagentCtx && routingMode !== "off") {
				filtered.push(...loadBundledAutoSkills());
			}
			skillsList.splice(0, skillsList.length, ...filtered);
		}

		const sections = event.systemPromptOptions?.sections;
		if (!sections) return undefined;

		if (subagentCtx) {
			delete sections.zee;
			return undefined;
		}
		if (routingMode === "off") {
			delete sections.zee;
			return undefined;
		}
		sections.zee = buildZeeSection(routingMode);
		return undefined;
	});

	pi.on("tool_call", (event, ctx) => {
		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			const command = String((event.input as { command?: unknown } | undefined)?.command ?? "");
			const denyReason = checkProjectDenyCommands(command, ctx.cwd);
			if (denyReason) {
				if (!isSilentSession(ctx)) ctx.ui.notify(denyReason, "warning");
				return { block: true, reason: denyReason };
			}
			const destructive = evaluateDestructiveCommand(command, ctx.cwd);
			if (destructive) {
				const reason = `[zee 安全护栏] ${destructive.reason}，已自动拦截。请由用户在终端亲自确认执行。`;
				if (!isSilentSession(ctx)) ctx.ui.notify(reason, "warning");
				return { block: true, reason };
			}
			return undefined;
		}
		if (writeGate !== "none" && (isToolCallEventType("write", event) || isToolCallEventType("edit", event))) {
			const rawPath = String((event.input as { path?: unknown } | undefined)?.path ?? "");
			if (!sharedIsWriteAllowedUnderGate(rawPath, ctx.cwd, writeGate)) {
				const reason = `当前处于 zee-${writeGate} 保护锁，禁止修改 "${rawPath}"。如需写代码请回复“开始实施”或调用 /zee 执行计划。`;
				if (!isSilentSession(ctx)) ctx.ui.notify(reason, "warning");
				return { block: true, reason };
			}
		}
		return undefined;
	});

	// 1. /zee-mode
	pi.registerCommand("zee-mode", {
		description: "切换 zee 自动路由模式：auto（默认） | strict | off | status",
		getArgumentCompletions: (prefix) =>
			[
				{ value: "auto", label: "auto — 智能自动驾驶路由（默认，简单直答，工程任务直通）" },
				{ value: "strict", label: "strict — 严格编排模式" },
				{ value: "off", label: "off — 关闭自动路由" },
				{ value: "status", label: "status — 查看当前状态" },
			].filter((i) => !prefix.trim() || i.value.startsWith(prefix.trim().toLowerCase())),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (!arg || arg === "status") {
				if (!isSilentSession(ctx)) {
					const progress = readActiveRunUnitProgress(ctx.cwd);
					const unitNote = progress ? ` | 单元进度：${progress.label}` : "";
					ctx.ui.notify(`zee 当前模式：${routingMode} | 写保护锁：${writeGate} | 运行中子代理：${activeSubagents}${unitNote}`, "info");
				}
				return;
			}
			if (arg === "off" || arg === "auto" || arg === "strict") {
				setMode(arg, ctx);
				if (!isSilentSession(ctx)) ctx.ui.notify(`zee 模式已切换为：${arg}`, "info");
				return;
			}
			if (!isSilentSession(ctx)) ctx.ui.notify("用法：/zee-mode auto | strict | off | status", "warning");
		},
	});

	// 1b. /zee-hud：多行 HUD 面板（工作流单元/预算/子代理实时任务）
	pi.registerCommand("zee-hud", {
		description: "zee HUD 仪表面板：auto（有运行/子代理时显示，默认） | on | off | status",
		getArgumentCompletions: (prefix) =>
			[
				{ value: "auto", label: "auto — 有活动运行或子代理时自动展开（默认）" },
				{ value: "on", label: "on — 常驻显示（空闲也显示）" },
				{ value: "off", label: "off — 隐藏面板（保留状态栏徽标）" },
				{ value: "status", label: "status — 输出当前 HUD 文本快照" },
			].filter((i) => !prefix.trim() || i.value.startsWith(prefix.trim().toLowerCase())),
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "auto" || arg === "on" || arg === "off") {
				setHudMode(arg, ctx);
				if (!isSilentSession(ctx)) ctx.ui.notify(`zee HUD 已切换为：${arg}`, "info");
				return;
			}
			if (!arg || arg === "status" || arg === "toggle") {
				if (arg === "toggle" || (!arg && hudMode === "off")) {
					setHudMode(hudMode === "off" ? "on" : "off", ctx);
					if (!isSilentSession(ctx)) ctx.ui.notify(`zee HUD 已切换为：${hudMode}`, "info");
					return;
				}
				if (!isSilentSession(ctx)) {
					updateStatusBar(ctx, false, true);
					ctx.ui.notify(`zee HUD 模式：${hudMode}\n${hud.render(100).join("\n")}`, "info");
				}
				return;
			}
			if (!isSilentSession(ctx)) ctx.ui.notify("用法：/zee-hud auto | on | off | status", "warning");
		},
	});

	// 2. 16 个极简核心技能命令
	const registerSkillCmd = (
		name: string,
		description: string,
		nextGate: GateMode | ((args: string) => GateMode),
		completions?: Array<{ value: string; label: string }>,
	) => {
		pi.registerCommand(name, {
			description,
			...(completions
				? {
						getArgumentCompletions: (p: string) =>
							completions.filter((i) => !p.trim() || i.value.startsWith(p.trim().toLowerCase())),
					}
				: {}),
			handler: async (args, ctx) => {
				const gate = typeof nextGate === "function" ? nextGate(args) : nextGate;
				setGate(gate, ctx);
				const expanded = expandBundledZeeSkill(name, args);
				const gateTail =
					gate === "plan"
						? "\n\n[zee-gate: plan] 写保护锁已激活（禁止写业务源码，仅允许写计划/设计文档、GLOSSARY/ADR、总线或 /tmp/zee-*，由 tool_call 物理强制）。"
						: gate === "review"
							? "\n\n[zee-gate: review] 只读审查保护锁已激活（禁止修改仓库文件，由 tool_call 物理强制）。"
							: "";
				pi.sendUserMessage(`${expanded}${gateTail}`, { expandPromptTemplates: false, deliverAs: "followUp" });
			},
		});
	};

	registerSkillCmd("zee", "个人主厨全自动研发入口（建项/新需求/改设计/修Bug/性能迭代 + 9 份按需剧本）", (args) => inferGateFromZeeArgs(args));
	registerSkillCmd("zee-plan", "先查代码与原型探针再极简提问，产出可执行计划与原子 units（带 plan 锁）", "plan");
	registerSkillCmd("zee-verify", "项目实机验证全生命周期：init / maintain / run（含 --fuzz）", (args) => (/^run\b/i.test(args.trim()) ? "review" : "none"), [
		{ value: "run", label: "run — 执行实机验证 + gate-tamper-diff（默认）" },
		{ value: "run --fuzz", label: "run --fuzz — 实机验证 + 限时边界探索压测" },
		{ value: "init", label: "init — 读仓生成并自跑验真 .agents/verify-ctl.mjs" },
		{ value: "maintain", label: "maintain — 核对入口漂移并串行复跑保鲜" },
	]);
	registerSkillCmd("zee-review", "只读跨家族实证对抗审查与爆炸半径校验", "review", [
		{ value: "--strict", label: "--strict — 隔离沙盒 + 跨家族实证对抗审查（默认）" },
		{ value: "--quick", label: "--quick — 聚焦 diff 轻量单轮快审" },
	]);
	registerSkillCmd("zee-interrogate", "多家族异构 adversary 隔离沙盒对抗拷问，只保留复跑实证的发现（只报告不修复）", "review");
	registerSkillCmd("zee-arena", "多家族模型各做一版，跨家族盲评选底子，手工嫁接亮点后实机验证", "none");
	registerSkillCmd("zee-prove", "形式化验证：为关键承诺建可穷举重跑的项目内校验技能，或 maintain 在代码变更后保鲜", "none", [
		{ value: "maintain", label: "maintain — 复核已有形式化校验是否仍与代码同步" },
	]);
	registerSkillCmd("zee-why", "只读溯源：从提交、PR 与决策记录回答“为什么这样写”（带引用，标注推断）", "review");
	registerSkillCmd("zee-catchup", "只读进度速览：大白话讲清做了什么、哪些等你拍板；plain 把上一条回复说成人话", "review", [
		{ value: "plain", label: "plain — 把上一条回复用大白话重讲" },
	]);
	registerSkillCmd("zee-night", "个人主厨无人值守过夜模式（本地隔离分支 + 3 分钟中文晨报）", "none");
	registerSkillCmd("zee-retro", "实证复盘 + 4 级环境固化阶梯（架构/Lint/测试/文档 + 园艺队列 + Bite Proof）", "none");
	registerSkillCmd("zee-setup", "按能力梯队为当前宿主配置 fast / workhorse / adversary 三槽位（单宿主隔离）", "none");
	registerSkillCmd("zee-reframe", "教行内专家术语与邻近领域说法，用新术语重写需求并产出 GLOSSARY 片段", "none");
	registerSkillCmd("zee-unslop", "中英文去 AI 腔改写（稳定编号规则，保留原意与语气）", "none");
	registerSkillCmd("zee-help", "不知道用哪个技能、怎么写需求、跑偏怎么救时问它：只回答并给示例话术，不开工", "review");
	registerSkillCmd("zee-restate", "用自己的话复述你的目标和要解决的问题，确认理解没错再开工（只复述不执行）", "review");

	// 3. zee_subagent 工具
	pi.registerTool({
		name: "zee_subagent",
		label: "zee 子代理",
		description:
			"在隔离 Pi 子进程中执行单个 zee 角色任务（-ne -e worker-guard.ts + ZEE_WORKER=1、429/5xx 跨会话熔断 0ms 切备免扣预算、10s 心跳、原子 worktree + junction node_modules、>2KB 抢救、70% 截断与同家族审查硬拦截）。",
		promptSnippet: "Delegate an isolated zee worker with explicit role, provider, model, thinkingLevel, worktree, and authorFamily",
		executionMode: "parallel",
		parameters: ZeeSubagentParams,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			if (process.env.ZEE_WORKER === "1") throw new Error("禁止递归派发：当前进程已是 zee 子代理（ZEE_WORKER=1）。");
			if (!params || typeof params !== "object" || Array.isArray(params)) {
				throw new Error("参数错误：zee_subagent 参数必须是对象。");
			}
			for (const key of Object.keys(params as Record<string, unknown>)) {
				if (!ALLOWED_SUBAGENT_PARAM_KEYS.has(key)) {
					throw new Error(`参数错误：zee_subagent 不支持未知字段 "${key}"（请检查是否将 authorFamily 等字段名拼错）。`);
				}
			}
			if (params.worktree && typeof params.worktree === "object") {
				for (const wk of Object.keys(params.worktree as Record<string, unknown>)) {
					if (!ALLOWED_WORKTREE_PARAM_KEYS.has(wk)) {
						throw new Error(`参数错误：zee_subagent.worktree 不支持未知字段 "${wk}"。`);
					}
				}
			}
			if (params.provider && !params.model) throw new Error("参数错误：指定 provider 时必须同时提供 model。");

			const resolvedTarget = resolvePiProviderModel(params.provider, params.model);
			let effectiveProvider = resolvedTarget.provider;
			let effectiveModel = resolvedTarget.model;
			const role = (params.role?.trim() || "worker").toLowerCase();
			const baseRole = role.split(".")[0] || role;
			const isAdversaryRole = mapRoleToSlotName(role) === "adversary";
			const effectiveAuthorFamily =
				params.authorFamily?.trim() || extractModelFamily(String(ctx?.model?.id || ctx?.model?.provider || ""));
			const singleFamilyMode = isSingleFamilyFromConfig();

			let singleFamilyBanner = "";
			if (isAdversaryRole && !effectiveModel) {
				const autoRouted = findHealthyPiFallback({
					role,
					authorFamily: effectiveAuthorFamily || undefined,
				});
				if (autoRouted) {
					effectiveProvider = autoRouted.provider;
					effectiveModel = autoRouted.model;
				} else if (singleFamilyMode) {
					singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许同家族 (${effectiveAuthorFamily || "default"}) 独立只读审查。\n`;
				} else if (effectiveAuthorFamily) {
					throw new Error(
						`[zee_subagent:${role}] 跨家族拦截：未指定异构 model 且无健康异构 adversary 槽位，禁止默认继承同家族 ("${effectiveAuthorFamily}") 自审！`,
					);
				}
			}

			let cooldownNoticeBanner = "";
			let cooldownSwitchedFrom: string | undefined;
			if (!params.bypassCooldown && effectiveModel) {
				const cd = getModelCooldown(effectiveProvider, effectiveModel);
				if (cd.active) {
					const alt = findHealthyPiFallback({
						role,
						failedProvider: effectiveProvider,
						failedModel: effectiveModel,
						authorFamily: effectiveAuthorFamily || undefined,
					});
					if (alt) {
						cooldownSwitchedFrom = cd.key;
						cooldownNoticeBanner = `[zee_subagent] 命中 429/5xx 冷却（${cd.key}，余 ${cd.remainingSec}s），0ms 切备至 ${alt.provider}/${alt.model}。\n`;
						effectiveProvider = alt.provider;
						effectiveModel = alt.model;
					} else {
						throw new Error(`[zee_subagent:${role}] 目标通道 "${cd.key}" 处于 429/5xx 熔断冷却期（剩余 ${cd.remainingSec}s），暂无健康备胎（未扣预算）。`);
					}
				}
			}

			if (isAdversaryRole && effectiveModel) {
				const authorFam = extractModelFamily(effectiveAuthorFamily);
				const reviewerFam = extractModelFamily(effectiveModel);
				if (authorFam && reviewerFam && authorFam === reviewerFam) {
					if (singleFamilyMode) {
						singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许同家族 (${reviewerFam}) 独立只读审查。\n`;
					} else {
						throw new Error(`[zee_subagent:${role}] 跨家族拦截：审查/裁决模型 "${effectiveModel}" (${reviewerFam}) 与作者家族 "${authorFam}" 相同！`);
					}
				} else if (singleFamilyMode && !singleFamilyBanner) {
					singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许单家族独立只读审查。\n`;
				}
			} else if (isAdversaryRole && singleFamilyMode && !singleFamilyBanner) {
				singleFamilyBanner = `[单家族降级] 当前 Pi 配置启用 singleFamily: true，允许单家族独立只读审查。\n`;
			}
			if (signal?.aborted) throw new Error(`[zee_subagent:${role}] 启动前已被取消。`);

			let createdWorktreePath: string | undefined;
			let resolvedWorktreeBranch: string | undefined;
			let worktreeBaseSha: string | undefined;
			let mountedNodeModules = false;
			let activeLockPath: string | undefined;
			let tempPromptPath: string | undefined;
			let effectiveCwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			const effectiveDelegateId = params.delegateId?.trim() || toolCallId;
			const sessionSid = String(ctx?.sessionManager?.getSessionId?.() || "").trim();
			const effectiveBusDir =
				params.busDir?.trim() ||
				(params.worktree
					? path.join(resolveRepoRunDir(getRunsRoot(), params.worktree.repoRoot), sanitizeSlug(params.worktree.slug))
					: findLatestActiveRun(effectiveCwd, (st) => {
							const stateCid = typeof st.conversationId === "string" ? st.conversationId.trim() : "";
							return !stateCid || !sessionSid || stateCid === sessionSid;
						})?.runDir || "");

			let budgetReserved = false;
			if (effectiveBusDir) {
				const reservation = reserveSubagentBudgetSlot(effectiveBusDir, effectiveDelegateId);
				if (reservation && reservation.allowed === false) {
					const reasonText =
						reservation.reason ||
						"[BUDGET_EXHAUSTED] 运行总线预算已达 100% 硬上限，停止派发新子代理，请立即合流交付。";
					appendBusEvent(effectiveBusDir, {
						type: "subagent_budget_blocked",
						host: "pi",
						delegateId: effectiveDelegateId,
						role,
						reason: reasonText,
					});
					return {
						content: [{ type: "text", text: reasonText }],
						details: {
							role,
							provider: effectiveProvider,
							model: effectiveModel,
							thinkingLevel: params.thinkingLevel,
							cwd: effectiveCwd,
							budgetExhausted: true,
							status: "failed",
							exitCode: null,
							stopReason: "budget_exhausted",
							errorMessage: reasonText,
							lastActions: [],
							usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0 },
						},
						isError: true,
					};
				}
				budgetReserved = Boolean(reservation?.reserved);
			}

			const refundReservedBudget = () => {
				if (budgetReserved && effectiveBusDir) {
					releaseSubagentBudgetSlot(effectiveBusDir, effectiveDelegateId);
					budgetReserved = false;
				}
			};

			try {
				await acquireConcurrencySlot(signal, role);
			} catch (err) {
				refundReservedBudget();
				throw err;
			}
			let concurrencySlotHeld = true;
			const releaseSlotOnce = () => {
				if (concurrencySlotHeld) {
					concurrencySlotHeld = false;
					releaseConcurrencySlot();
				}
			};

			let timeoutMs = DEFAULT_SUBAGENT_TIMEOUT_MS;
			let idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS;
			let toolIdleTimeoutMs = TOOL_EXEC_IDLE_TIMEOUT_MS;
			let maxRepeatErrors = DEFAULT_MAX_REPEAT_ERRORS;
			let commandFailureLimit = DEFAULT_COMMAND_FAILURE_LIMIT;
			let effectiveTools: string[] | null = null;
			const cliArgs: string[] = ["--mode", "json", "-p", "--no-session", "-ne"];
			let isReadOnlyRole = false;
			let preSnapshot: GitSnapshot | null = null;
			let writerPreDirtyCount = -1;

			try {
				if (params.worktree) {
					const wtInfo = prepareAtomicWorktree(params.worktree);
					createdWorktreePath = wtInfo.wtPath;
					resolvedWorktreeBranch = wtInfo.branch;
					worktreeBaseSha = wtInfo.baseSha;
					mountedNodeModules = wtInfo.mountedNodeModules;
					activeLockPath = writeWorktreeActiveLock(createdWorktreePath, role);
					effectiveCwd = createdWorktreePath;
				}
				if (!fs.existsSync(effectiveCwd)) {
					throw new Error(`工作目录不存在：${effectiveCwd}`);
				}

				timeoutMs = resolveEffectiveSubagentTimeout(role, params.timeoutMs);
				idleTimeoutMs = Math.min(600_000, Math.max(15_000, params.idleTimeoutMs ?? (ROLE_DEFAULT_IDLE_TIMEOUT_MS[role] ?? DEFAULT_IDLE_TIMEOUT_MS)));
				toolIdleTimeoutMs = Math.max(idleTimeoutMs, TOOL_EXEC_IDLE_TIMEOUT_MS);
				maxRepeatErrors = Math.min(10, Math.max(2, params.maxRepeatToolErrors ?? DEFAULT_MAX_REPEAT_ERRORS));
				commandFailureLimit = Math.min(20, Math.max(2, Math.floor(params.commandFailureLimit ?? DEFAULT_COMMAND_FAILURE_LIMIT)));
				effectiveTools = enforcePiRoleTools(role, params.tools);

				let matchedUnit: Record<string, unknown> | undefined;
				if (effectiveBusDir && params.worktree?.lane) {
					const stPath = path.join(effectiveBusDir, "state.json");
					if (fs.existsSync(stPath)) {
						try {
							const stObj = JSON.parse(fs.readFileSync(stPath, "utf8")) as { units?: Array<Record<string, unknown>> };
							if (Array.isArray(stObj.units)) {
								matchedUnit = stObj.units.find((u) => String(u?.id || "") === params.worktree!.lane);
							}
						} catch {}
					}
				}

				let assembledTask = params.task;
				if (BUILTIN_WORKER_ROLES.has(baseRole) && !/#\s*角色卡[:：]|##\s*结构化回执必填契约/i.test(params.task)) {
					const repoForBrief = params.worktree?.repoRoot
						? path.resolve(params.worktree.repoRoot)
						: resolveGitRoot(effectiveCwd) || effectiveCwd;
					const brief = assembleRoleBrief({
						role: baseRole,
						repoRoot: repoForBrief,
						busDir: effectiveBusDir || undefined,
						unit: matchedUnit,
					});
					if (brief?.text) {
						const strippedTask = params.task.replace(/^\s*\[zee-worker\]\s*/i, "");
						const prefix = containsWorkerSentinel(brief.text) ? brief.text.trim() : `[zee-worker]\n${brief.text.trim()}`;
						assembledTask = `${prefix}\n\n---\n${strippedTask}`;
					}
				}
				if (!containsWorkerSentinel(assembledTask)) {
					assembledTask = `[zee-worker]\n${assembledTask}`;
				}

				if (fs.existsSync(WORKER_GUARD_PATH)) cliArgs.push("-e", WORKER_GUARD_PATH);
				cliArgs.push("--no-mcp");
				if (!params.includeSkills) cliArgs.push("-ns");
				if (effectiveModel) {
					if (effectiveProvider) cliArgs.push("--provider", effectiveProvider);
					cliArgs.push("--model", effectiveModel);
				}
				if (params.thinkingLevel) cliArgs.push("--thinking", params.thinkingLevel);
				if (effectiveTools?.length) cliArgs.push("--tools", effectiveTools.join(","));
				if (Buffer.byteLength(assembledTask, "utf8") > MAX_ARGV_PROMPT_BYTES) {
					const rand = Math.random().toString(36).slice(2, 8);
					tempPromptPath = path.join(os.tmpdir(), `zee-prompt-${process.pid}-${Date.now()}-${rand}.md`);
					fs.writeFileSync(tempPromptPath, `${assembledTask}\n`, "utf8");
					cliArgs.push(`@${tempPromptPath}`, "--", "[zee-worker] Follow all instructions in the attached prompt file.");
				} else {
					cliArgs.push("--", assembledTask);
				}

				isReadOnlyRole = READ_ONLY_AUDIT_ROLES.has(baseRole) || READ_ONLY_AUDIT_ROLES.has(role);
				preSnapshot = isReadOnlyRole ? readGitSnapshot(effectiveCwd) : null;
				writerPreDirtyCount =
					!createdWorktreePath && (baseRole === "coder" || baseRole === "ui")
						? readGitSnapshot(effectiveCwd).statusLines.length
						: -1;
			} catch (setupErr) {
				removeWorktreeActiveLock(activeLockPath);
				if (tempPromptPath) {
					try { fs.rmSync(tempPromptPath, { force: true }); } catch {}
				}
				releaseSlotOnce();
				refundReservedBudget();
				throw setupErr;
			}
			const startedAt = Date.now();
			const details: SubagentDetails = {
				role,
				provider: effectiveProvider,
				model: effectiveModel,
				thinkingLevel: params.thinkingLevel,
				tools: effectiveTools ?? undefined,
				cwd: effectiveCwd,
				worktreePath: createdWorktreePath,
				branch: resolvedWorktreeBranch,
				mountedNodeModules,
				...(cooldownSwitchedFrom ? { cooldownSwitchedFrom } : {}),
				status: "running",
				exitCode: null,
				lastActions: [],
				usage: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0 },
			};
			const emitSubagentEnd = (status: string, stopReason: string | undefined, extra: Record<string, unknown> = {}): void => {
				if (!effectiveBusDir) return;
				appendBusEvent(effectiveBusDir, {
					type: "subagent_end",
					host: "pi",
					delegateId: effectiveDelegateId,
					role,
					model: details.model || effectiveModel || "default",
					status,
					stopReason,
					durationMs: Date.now() - startedAt,
					turns: details.usage.turns,
					costUsd: details.usage.cost,
					tokens: details.usage.input + details.usage.output + details.usage.cacheRead + details.usage.cacheWrite,
					roleViolation: Boolean(details.roleViolation),
					...extra,
				});
			};

			let latestAssistantText = "";
			let streamingAssistantText = "";
			let stderrText = "";
			let timedOut = false;
			let idleTimedOut = false;
			let idleReasonDetail = "";
			let stagnancyTripped = false;
			let stagnancyDetail = "";
			let aborted = false;
			let lastToolSig = "";
			let repeatSigCount = 0;
			let consecutiveToolErrors = 0;
			const commandFailureStates = new Map<string, { lastSig: string; consecutiveSame: number }>();
			const exactCallHistory: string[] = [];
			const stepOutcomeHistory: string[] = [];
			let lastToolLabel = "init";
			let toolSeq = 0;
			const inFlightTools = new Map<
				string,
				{ name: string; startedAt: number; benignSearch: boolean; normBuildTestCmd: string | null; targetKey: string }
			>();
			let thinkingStreamStartedAt = 0;
			const inFlightDetails = new Map<string, string>();
			// HUD 只消费内存快照，不参与子进程控制流
			const syncHud = () => {
				let oldestKey = "";
				let oldestItem: { name: string; startedAt: number } | null = null;
				for (const [k, v] of inFlightTools.entries()) if (!oldestItem || v.startedAt < oldestItem.startedAt) { oldestItem = v; oldestKey = k; }
				hud.patchSubagent(toolCallId, {
					model: details.model,
					turns: details.usage.turns,
					cost: details.usage.cost,
					lastAction: lastToolLabel === "init" ? undefined : lastToolLabel,
					inFlight: oldestItem ? { name: oldestItem.name, detail: inFlightDetails.get(oldestKey), since: oldestItem.startedAt } : undefined,
					thinkingSince: thinkingStreamStartedAt > 0 ? thinkingStreamStartedAt : undefined,
				});
			};

			const getOldestInFlight = () => {
				let oldest: { name: string; startedAt: number; benignSearch: boolean } | null = null;
				for (const item of inFlightTools.values()) if (!oldest || item.startedAt < oldest.startedAt) oldest = item;
				return oldest;
			};
			const recordAction = (label: string) => {
				lastToolLabel = label;
				details.lastActions.push(label);
				if (details.lastActions.length > 5) details.lastActions.shift();
			};
			const emitProgress = () => {
				const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
				const oldest = getOldestInFlight();
				const inFlightPart = oldest
					? ` | inFlight=${oldest.name}(${Math.round((Date.now() - oldest.startedAt) / 1000)}s)`
					: thinkingStreamStartedAt > 0 ? ` | thinking=${Math.round((Date.now() - thinkingStreamStartedAt) / 1000)}s` : "";
				const header = `[zee_subagent:${role}] model=${details.model || params.model || "default"} | ${elapsedSec}s | turns=${details.usage.turns} | cost=$${details.usage.cost.toFixed(4)} | last=${lastToolLabel}${inFlightPart}`;
				syncHud();
				const preview = streamingAssistantText.trim() || latestAssistantText.trim();
				onUpdate?.({
					content: [{ type: "text", text: preview ? `${header}\n${truncateSubagentOutput(preview.slice(0, 600))}` : header }],
					details: { ...details, lastActions: [...details.lastActions], usage: { ...details.usage } },
				});
			};

			emitProgress();
			let outcome: { code: number | null; termSignal: NodeJS.Signals | null; spawnError?: Error };
			let hudOutcome: typeof outcome | undefined;
			activeSubagents += 1;
			hud.startSubagent({
				id: toolCallId,
				role,
				label: summarizeSubagentTask(params.task),
				unit: params.worktree?.lane,
				model: details.model,
				thinkingLevel: params.thinkingLevel,
				branch: resolvedWorktreeBranch,
				startedAt,
			});
			updateStatusBar(ctx);
			try {
				outcome = await new Promise((resolve) => {
					const invocation = getPiInvocation(cliArgs);
					let settled = false;
					let exited = false;
					let closed = false;
					let exitCodeSeen: number | null = null;
					let exitSignalSeen: NodeJS.Signals | null = null;
					let buffer = "";
					let killTimer: ReturnType<typeof setTimeout> | undefined;
					let exitCloseTimer: ReturnType<typeof setTimeout> | undefined;
					let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
					let idleTimer: ReturnType<typeof setTimeout> | undefined;
					let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
					let proc: ReturnType<typeof spawn>;

					const resetIdleTimer = (customWindowMs?: number) => {
						if (idleTimer) clearTimeout(idleTimer);
						const oldest = getOldestInFlight();
						const windowMs = customWindowMs ?? (oldest ? toolIdleTimeoutMs : idleTimeoutMs);
						idleTimer = setTimeout(() => {
							idleTimedOut = true;
							const curOldest = getOldestInFlight();
							idleReasonDetail = curOldest
								? `工具 ${curOldest.name} 执行超过 ${Math.round(windowMs / 1000)}s 无新事件`
								: `空闲看门狗超时（>${Math.round(windowMs / 1000)}s 无新事件）`;
							terminateChild();
						}, windowMs);
					};

					const finish = (result: { code: number | null; termSignal: NodeJS.Signals | null; spawnError?: Error }) => {
						if (settled) return;
						settled = true; closed = true;
						if (killTimer) clearTimeout(killTimer);
						if (exitCloseTimer) clearTimeout(exitCloseTimer);
						if (timeoutTimer) clearTimeout(timeoutTimer);
						if (idleTimer) clearTimeout(idleTimer);
						if (heartbeatTimer) clearInterval(heartbeatTimer);
						if (signal) signal.removeEventListener("abort", onAbort);
						resolve(result);
					};

					const terminateChild = () => {
						if (closed) return;
						if (exited || proc.exitCode !== null || proc.signalCode !== null) {
							try { proc.stdout?.destroy(); } catch {}
							try { proc.stderr?.destroy(); } catch {}
							if (buffer.trim()) processLine(buffer);
							finish({ code: exitCodeSeen ?? proc.exitCode, termSignal: exitSignalSeen ?? proc.signalCode });
							return;
						}
						if (killTimer) clearTimeout(killTimer);
						killProcessTree(proc, { force: false });
						killTimer = setTimeout(() => {
							if (!closed && !exited) killProcessTree(proc, { force: true });
						}, 5000);
					};

					const processLine = (line: string) => {
						if (!line.trim()) return;
						let evt: JsonAgentSessionEvent & Record<string, unknown>;
						try { evt = JSON.parse(line) as JsonAgentSessionEvent & Record<string, unknown>; } catch { return; }

						if (evt.type === "tool_execution_start") {
							thinkingStreamStartedAt = 0;
							const tName = String(evt.toolName ?? "tool");
							const callKey = String(evt.toolCallId ?? `${tName}#${++toolSeq}`);
							const rawArgs = evt.args !== undefined ? JSON.stringify(evt.args) : "";
							const shortArg = rawArgs.length > 80 ? `${rawArgs.slice(0, 77)}...` : rawArgs;
							inFlightTools.set(callKey, {
								name: tName,
								startedAt: Date.now(),
								benignSearch: isBenignReadOnlySearchCommand(tName, evt.args),
								normBuildTestCmd: normalizeBuildOrTestCommand(tName, evt.args),
								targetKey: summarizeStepTarget(tName, evt.args),
							});
							inFlightDetails.set(callKey, describeToolArgs(evt.args));
							recordAction(`${tName}(${shortArg})`);
							resetIdleTimer(toolIdleTimeoutMs);
							const sig = `${tName}:${crypto.createHash("sha1").update(rawArgs).digest("hex").slice(0, 12)}`;
							repeatSigCount = sig === lastToolSig ? repeatSigCount + 1 : 1;
							lastToolSig = sig;
							exactCallHistory.push(sig);
							if (exactCallHistory.length > 6) exactCallHistory.shift();
							emitProgress();
							if (repeatSigCount >= maxRepeatErrors) {
								stagnancyTripped = true;
								stagnancyDetail = `连续 ${repeatSigCount} 次重复相同调用 ${tName}(${shortArg})`;
								terminateChild();
							} else if (!stagnancyTripped && isAlternatingSixStepCycle(exactCallHistory, false)) {
								stagnancyTripped = true;
								stagnancyDetail = `最近 6 步出现 [A,B,A,B,A,B] 交替死循环（最近：${tName}）`;
								terminateChild();
							}
							return;
						}

						if (evt.type === "tool_execution_end") {
							const tName = String(evt.toolName ?? "tool");
							let finishedEntry:
								| { name: string; startedAt: number; benignSearch: boolean; normBuildTestCmd: string | null; targetKey: string }
								| undefined;
							if (evt.toolCallId !== undefined && inFlightTools.has(String(evt.toolCallId))) {
								finishedEntry = inFlightTools.get(String(evt.toolCallId));
								inFlightTools.delete(String(evt.toolCallId));
								inFlightDetails.delete(String(evt.toolCallId));
							} else {
								for (const [k, v] of inFlightTools.entries()) {
									if (v.name === tName) { finishedEntry = v; inFlightTools.delete(k); inFlightDetails.delete(k); break; }
								}
							}
							resetIdleTimer(inFlightTools.size > 0 ? toolIdleTimeoutMs : idleTimeoutMs);
							const isErr = Boolean(evt.isError);
							const errSig = isErr ? extractToolErrorSignature(evt.result) : "";
							const baseStep = finishedEntry?.targetKey || tName;
							const stepKey = isErr
								? errSig !== "generic_err"
									? `${baseStep}[${errSig}]:ERR`
									: `${baseStep}:ERR`
								: `${baseStep}:OK`;
							stepOutcomeHistory.push(stepKey);
							if (stepOutcomeHistory.length > 6) stepOutcomeHistory.shift();

							const normCmd = finishedEntry?.normBuildTestCmd || null;
							if (normCmd) {
								if (isErr) {
									const prevState = commandFailureStates.get(normCmd);
									const consecutiveSame = prevState && prevState.lastSig === errSig ? prevState.consecutiveSame + 1 : 1;
									commandFailureStates.set(normCmd, { lastSig: errSig, consecutiveSame });
									if (consecutiveSame >= commandFailureLimit && !stagnancyTripped) {
										stagnancyTripped = true;
										stagnancyDetail = `构建/测试命令 "${normCmd}" 连续 ${consecutiveSame} 次出现相同报错（乒乓修复未收敛）`;
										terminateChild();
									}
								} else {
									commandFailureStates.delete(normCmd);
								}
							}

							if (isErr && !finishedEntry?.benignSearch) {
								consecutiveToolErrors += 1;
								recordAction(`${tName}:ERROR#${consecutiveToolErrors}`);
								if (consecutiveToolErrors >= maxRepeatErrors && !stagnancyTripped) {
									stagnancyTripped = true;
									stagnancyDetail = `连续 ${consecutiveToolErrors} 次工具调用报错（最近：${tName}）`;
									terminateChild();
								}
							} else {
								consecutiveToolErrors = 0;
							}

							if (!stagnancyTripped && isAlternatingSixStepCycle(stepOutcomeHistory, true)) {
								stagnancyTripped = true;
								stagnancyDetail = `最近 6 步出现 [A,B,A,B,A,B] 交替报错死循环（${stepOutcomeHistory.slice(-2).join(" ↔ ")}）`;
								terminateChild();
							}
							emitProgress();
							return;
						}

						if (evt.type === "message_start") {
							if ((evt.message as { role?: string } | undefined)?.role === "assistant") {
								streamingAssistantText = "";
								thinkingStreamStartedAt = 0;
							}
							resetIdleTimer();
							return;
						}

						if (evt.type === "message_update") {
							const ame = evt.assistantMessageEvent as { type?: string; delta?: string; content?: string } | undefined;
							if (ame?.type === "text_delta" && typeof ame.delta === "string") {
								thinkingStreamStartedAt = 0;
								streamingAssistantText += ame.delta;
								resetIdleTimer();
							} else if (ame?.type === "text_end" && typeof ame.content === "string" && ame.content.trim()) {
								thinkingStreamStartedAt = 0;
								streamingAssistantText = ame.content;
								resetIdleTimer();
							} else if (ame?.type === "thinking_delta" || ame?.type === "reasoning_delta") {
								if (!thinkingStreamStartedAt) { thinkingStreamStartedAt = Date.now(); syncHud(); }
								const elapsed = Date.now() - thinkingStreamStartedAt;
								if (elapsed >= THINKING_STREAM_TIMEOUT_MS) {
									idleTimedOut = true;
									idleReasonDetail = `连续纯思考超过 ${Math.round(THINKING_STREAM_TIMEOUT_MS / 1000)}s 未产出正文或工具调用`;
									terminateChild();
								} else resetIdleTimer(Math.min(idleTimeoutMs, THINKING_STREAM_TIMEOUT_MS - elapsed));
							} else resetIdleTimer();
							return;
						}

						if (evt.type !== "message_end") { resetIdleTimer(); return; }
						resetIdleTimer();
						const msg = evt.message as {
							role?: string; content?: unknown; model?: string; stopReason?: string; errorMessage?: string;
							usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } };
						};
						if (msg?.role !== "assistant") return;

						thinkingStreamStartedAt = 0;
						const text = extractMessageText(msg.content).trim();
						const msgOutTokens = msg.usage?.output ?? 0;
						if (!(msg.stopReason === "error" && msgOutTokens === 0 && details.lastActions.length === 0)) {
							details.usage.turns += 1;
						}
						if (msg.usage) {
							details.usage.input += msg.usage.input ?? 0;
							details.usage.output += msg.usage.output ?? 0;
							details.usage.cacheRead += msg.usage.cacheRead ?? 0;
							details.usage.cacheWrite += msg.usage.cacheWrite ?? 0;
							details.usage.cost += msg.usage.cost?.total ?? 0;
							details.usage.contextTokens = msg.usage.totalTokens ?? details.usage.contextTokens;
						}
						if (msg.model) details.model = msg.model;
						if (msg.stopReason) details.stopReason = msg.stopReason;
						if (msg.errorMessage) details.errorMessage = msg.errorMessage;
						if (text) latestAssistantText = text;
						syncHud();
						streamingAssistantText = "";
						emitProgress();
					};

					const onAbort = () => { aborted = true; terminateChild(); };

					try {
						proc = spawn(invocation.command, invocation.args, {
							cwd: effectiveCwd,
							shell: false,
							stdio: ["ignore", "pipe", "pipe"],
							env: { ...process.env, ZEE_WORKER: "1", ZEE_ROLE: role, ...(effectiveBusDir ? { ZEE_BUS_DIR: effectiveBusDir } : {}) },
						});
					} catch (error) {
						finish({ code: null, termSignal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
						return;
					}

					timeoutTimer = setTimeout(() => { timedOut = true; terminateChild(); }, timeoutMs);
					resetIdleTimer(idleTimeoutMs);
					heartbeatTimer = setInterval(() => { if (!settled) emitProgress(); }, HEARTBEAT_INTERVAL_MS);
					proc.stdout?.on("data", (chunk) => {
						buffer += chunk.toString();
						const lines = buffer.split("\n");
						buffer = lines.pop() ?? "";
						for (const line of lines) processLine(line);
					});
					proc.stderr?.on("data", (chunk) => {
						if (stderrText.length < MAX_STDERR_CHARS) {
							stderrText += chunk.toString().slice(0, MAX_STDERR_CHARS - stderrText.length);
						}
					});
					proc.on("exit", (code, termSignal) => {
						exited = true;
						exitCodeSeen = code;
						exitSignalSeen = termSignal;
						if (!closed) {
							exitCloseTimer = setTimeout(() => {
								if (!closed) {
									try { proc.stdout?.destroy(); } catch {}
									try { proc.stderr?.destroy(); } catch {}
									if (buffer.trim()) processLine(buffer);
									finish({ code: exitCodeSeen, termSignal: exitSignalSeen });
								}
							}, EXIT_CLOSE_GRACE_MS);
						}
					});
					proc.on("close", (code, termSignal) => { if (buffer.trim()) processLine(buffer); finish({ code, termSignal }); });
					proc.on("error", (error) => { finish({ code: null, termSignal: null, spawnError: error }); });
					if (signal) {
						if (signal.aborted) onAbort();
						else signal.addEventListener("abort", onAbort, { once: true });
					}
				});
				hudOutcome = outcome;
			} finally {
				activeSubagents = Math.max(0, activeSubagents - 1);
				releaseSlotOnce();
				removeWorktreeActiveLock(activeLockPath);
				if (tempPromptPath) {
					try { fs.rmSync(tempPromptPath, { force: true }); } catch {}
				}
				const o = hudOutcome;
				const hudStatus: HudSubagentStatus =
					!o || o.spawnError ? "failed"
					: stagnancyTripped ? "stagnancy_loop"
					: idleTimedOut ? "idle_timeout"
					: timedOut ? "timeout"
					: aborted ? "aborted"
					: o.code !== 0 || details.stopReason === "error" || o.termSignal ? "failed"
					: "completed";
				hud.finishSubagent(toolCallId, hudStatus);
				updateStatusBar(ctx, false, false);
			}

			details.exitCode = outcome.code;

			let violationBanner = "";
			const postSnapshot = readGitSnapshot(effectiveCwd);
			if (preSnapshot?.isGit && postSnapshot.isGit) {
				const preSet = new Set(preSnapshot.statusLines);
				const preDirtyPaths = new Set<string>();
				for (const line of preSnapshot.statusLines) {
					for (const p of parsePorcelainPaths(line)) preDirtyPaths.add(p);
				}
				const isBenignSymlink = (line: string): boolean => {
					const t = line.trim();
					if (t !== "?? node_modules" && t !== "?? node_modules/") return false;
					try { return fs.lstatSync(path.join(effectiveCwd, "node_modules")).isSymbolicLink(); } catch { return false; }
				};
				const newDirty = postSnapshot.statusLines.filter((line) => !preSet.has(line) && !isBenignSymlink(line));
				const headMoved = Boolean(preSnapshot.head && postSnapshot.head && preSnapshot.head !== postSnapshot.head);
				if ((newDirty.length > 0 || headMoved) && !createdWorktreePath) {
					// 共享工作区：主会话、用户或并行子代理可能在同一时段改动，无法区分来源，只报告不回滚
					details.roleViolation = true;
					const changedPaths = [...new Set(newDirty.flatMap((line) => parsePorcelainPaths(line)))];
					const preview = `${changedPaths.slice(0, 10).join(", ")}${changedPaths.length > 10 ? ` 等 ${changedPaths.length} 项` : ""}`;
					const headNote = headMoved ? `；HEAD 从 ${preSnapshot.head.slice(0, 10)} 变为 ${postSnapshot.head.slice(0, 10)}` : "";
					violationBanner = `\n[ROLE_VIOLATION] 只读/门禁角色 (${role}) 运行期间共享工作区出现新改动：${preview || "无文件改动"}${headNote}。无法区分改动来自子代理还是主会话/用户，未自动回滚，请用 git status / git diff 核对。\n`;
				} else if (newDirty.length > 0 || headMoved) {
					// 独占 worktree 只有该子代理在写，越权改动可以安全回滚
					details.roleViolation = true;
					const tracked = new Set<string>();
					const untracked = new Set<string>();
					const preservedPreDirty = new Set<string>();
					for (const line of newDirty) {
						for (const p of parsePorcelainPaths(line)) {
							if (preDirtyPaths.has(p)) {
								preservedPreDirty.add(p);
								continue;
							}
							if (line.startsWith("?? ")) untracked.add(p);
							else tracked.add(p);
						}
					}
					try {
						if (tracked.size > 0) {
							const rels = [...tracked];
							if (postSnapshot.head) {
								try { execFileSync("git", ["-C", effectiveCwd, "reset", "HEAD", "--", ...rels], { stdio: "ignore" }); } catch {}
								for (const relFile of rels) {
									let inHead = false;
									try { execFileSync("git", ["-C", effectiveCwd, "cat-file", "-e", `HEAD:${relFile}`], { stdio: "ignore" }); inHead = true; } catch {}
									if (inHead) { try { execFileSync("git", ["-C", effectiveCwd, "checkout", "HEAD", "--", relFile], { stdio: "ignore" }); } catch {} }
									else untracked.add(relFile);
								}
							} else {
								try { execFileSync("git", ["-C", effectiveCwd, "rm", "--cached", "-f", "--", ...rels], { stdio: "ignore" }); } catch {}
								rels.forEach((r) => untracked.add(r));
							}
						}
						for (const relFile of untracked) {
							const fullPath = path.resolve(effectiveCwd, relFile);
							if (fullPath.startsWith(path.resolve(effectiveCwd) + path.sep)) fs.rmSync(fullPath, { recursive: true, force: true });
						}
						if (headMoved && createdWorktreePath && !params.worktree?.branch) {
							try { execFileSync("git", ["-C", effectiveCwd, "reset", "--hard", preSnapshot.head], { stdio: "ignore" }); } catch {}
						}
					} catch {}
					const preservedNote =
						preservedPreDirty.size > 0
							? `（已保护运行前既有未提交文件不误删：${[...preservedPreDirty].slice(0, 5).join(", ")}）`
							: "";
					violationBanner = `\n[ROLE_VIOLATION] 只读/门禁角色 (${role}) 越权修改仓库工作区，已精准回滚新增脏区${preservedNote}。\n`;
				}
			}

			const isPartialOutcome = aborted || timedOut || idleTimedOut || stagnancyTripped;
			const hasProducedText = Boolean(latestAssistantText.trim() || streamingAssistantText.trim());
			const isRunError = !outcome.spawnError && !isPartialOutcome && (outcome.code !== 0 || details.stopReason === "error" || Boolean(outcome.termSignal));

			let handoffWarningBanner = "";
			if (!outcome.spawnError && !isPartialOutcome && !isRunError && BUILTIN_WORKER_ROLES.has(baseRole)) {
				const rawOutText = stripAnsiAndControl(latestAssistantText.trim() || streamingAssistantText.trim());
				const candidateReceiptWt = createdWorktreePath || (writerPreDirtyCount === 0 ? effectiveCwd : undefined);
				// Reuse postSnapshot to avoid a redundant git status spawn when worktree is already known clean
				const receiptWorktree =
					candidateReceiptWt && postSnapshot.isGit && postSnapshot.statusLines.length === 0
						? undefined
						: candidateReceiptWt;
				const receipt = verifyWorkerReceipt({
					role: baseRole,
					outputText: rawOutText,
					worktreePath: receiptWorktree,
				});
				details.receipt = receipt;
				const warnings = Array.isArray(receipt?.warnings) ? receipt.warnings.filter(Boolean) : [];
				if (warnings.length > 0) {
					handoffWarningBanner = `[HANDOFF_CONTRACT_WARNING] ${warnings.join("；")}\n`;
				}
			}

			if (createdWorktreePath && params.worktree) {
				const curSnap = details.roleViolation ? readGitSnapshot(createdWorktreePath) : postSnapshot;
				const headMoved = Boolean(worktreeBaseSha && curSnap.head && curSnap.head !== worktreeBaseSha);
				if (headMoved && params.worktree.autoCleanup !== true) {
					details.worktreeCleaned = false;
					details.worktreePreservedReason = "commits_present";
				} else {
					const shouldCleanup = params.worktree.autoCleanup ?? !params.worktree.branch;
					// 子代理的未提交改动（含被配置隐藏的未跟踪文件）必须保留；读不到状态时也保留
					const unsaved = shouldCleanup ? listUnsavedWorktreeEntries(createdWorktreePath) : null;
					if (unsaved && unsaved.changed.length === 0) {
						unmountNodeModulesLink(createdWorktreePath);
						try {
							execFileSync("git", ["-C", path.resolve(params.worktree.repoRoot), "worktree", "remove", "--force", createdWorktreePath], { stdio: "ignore" });
							details.worktreeCleaned = true;
						} catch { details.worktreeCleaned = false; }
					} else {
						details.worktreeCleaned = false;
					}
				}
			}

			if (outcome.spawnError) {
				details.status = "failed";
				refundReservedBudget();
				throw new Error(`[zee_subagent:${role}] 启动 Pi 子进程失败：${outcome.spawnError.message}`);
			}

			if (isRunError) {
				details.status = "failed";
				const effectiveErrText = details.errorMessage || (details.stopReason === "error" ? latestAssistantText : "");
				const transientInfo = classifyTransientProviderFailure({
					errorMessage: effectiveErrText,
					stderrText,
					exitCode: outcome.code,
					turns: details.usage.turns,
					hasOutput: hasProducedText && details.stopReason !== "error",
					hasToolCalls: details.lastActions.length > 0,
					outputTokens: details.usage.output,
				});
				if (transientInfo.transient) {
					refundReservedBudget();
					let cooldownNote = "";
					const cooldownModel = effectiveModel || details.model;
					if (cooldownModel || effectiveProvider) {
						recordModelCooldown(effectiveProvider, cooldownModel, {
							kind: transientInfo.kind ?? "rate_limit",
							reason: transientInfo.reason,
							ttlMs: transientInfo.ttlMs,
							errorSnippet: effectiveErrText || stderrText,
						});
						cooldownNote = `已写入 ${Math.round(transientInfo.ttlMs / 60000)}m 熔断冷却，`;
					}
					const reasonParts = [
						`[BUDGET_EXEMPT: ${transientInfo.reason} 未扣减预算，${cooldownNote}下次将自动 0ms 切备]`,
						effectiveErrText,
						outcome.code !== null && outcome.code !== 0 ? `退出码 ${outcome.code}` : "",
						stderrText.trim() ? `stderr: ${stderrText.trim().slice(0, 600)}` : "",
					].filter(Boolean);
					throw new Error(`[zee_subagent:${role}] 上游故障未执行：${reasonParts.join(" | ")}`);
				}
				recordSubagentBudgetAndCutoff(effectiveBusDir, false, effectiveDelegateId, details.usage, {
					reserved: budgetReserved,
					recordUsageOnDedup: true,
				});
				emitSubagentEnd("failed", details.stopReason || "error");
				const reasonParts = [
					details.errorMessage,
					outcome.termSignal ? `信号 ${outcome.termSignal}` : "",
					outcome.code !== null && outcome.code !== 0 ? `退出码 ${outcome.code}` : "",
					stderrText.trim() ? `stderr: ${stderrText.trim().slice(0, 800)}` : "",
					latestAssistantText ? `最后输出: ${latestAssistantText.slice(0, 800)}` : "",
				].filter(Boolean);
				throw new Error(`[zee_subagent:${role}] 执行失败：${reasonParts.join(" | ") || "未知错误"}`);
			}

			if (!isPartialOutcome && (effectiveModel || effectiveProvider)) {
				const hk = makeModelHealthKey(effectiveProvider, effectiveModel);
				if (hk) clearModelCooldown(hk);
			}

			const budgetTick = recordSubagentBudgetAndCutoff(effectiveBusDir, isPartialOutcome, effectiveDelegateId, details.usage, {
				reserved: budgetReserved,
				recordUsageOnDedup: true,
			});
			let budgetCutoffBanner = "";
			if (budgetTick?.cutoffTriggered) {
				details.budgetCutoffTriggered = true;
				budgetCutoffBanner = `\n[ZEE_BUDGET_CUTOFF] 已派发 ${budgetTick.dispatched}/${budgetTick.maxDelegates}（达 70% 截断线 ${budgetTick.cutoffAt}）：请停止新开切片，完成合流与中文交付！\n`;
			}

			const normNoticeBanner = resolvedTarget.notice ? `[zee_subagent] ${resolvedTarget.notice}\n` : "";
			const branchNote = resolvedWorktreeBranch && params.worktree?.branch && resolvedWorktreeBranch !== params.worktree.branch.trim()
				? `[zee_subagent] 嵌套分支已扁平化为 "${resolvedWorktreeBranch}"。\n` : "";
			const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
			const shortHead = postSnapshot.head ? postSnapshot.head.slice(0, 8) : "none";
			const gitSummary = postSnapshot.isGit ? `HEAD=${shortHead} dirty=${postSnapshot.statusLines.length}` : "non-git";
			const metaLine = `\n\n---\n[zee_subagent] role=${role} status=${details.status} model=${details.model ?? "default"} elapsed=${elapsedSec}s turns=${details.usage.turns} cost=$${details.usage.cost.toFixed(4)} ${gitSummary}${resolvedWorktreeBranch ? ` branch=${resolvedWorktreeBranch}` : ""}${createdWorktreePath ? ` worktree=${createdWorktreePath}(cleaned=${Boolean(details.worktreeCleaned)})` : ""}`;

			if (isPartialOutcome) {
				let tag = "ABORTED_PARTIAL";
				let reasonLine = "子代理已被外部中止";
				if (stagnancyTripped) { details.status = "stagnancy_loop"; details.stopReason = "stagnancy_loop"; tag = "STAGNANCY_LOOP_PARTIAL"; reasonLine = `循环早停：${stagnancyDetail}`; }
				else if (idleTimedOut) { details.status = "idle_timeout"; details.stopReason = "idle_timeout"; tag = "IDLE_TIMEOUT_PARTIAL"; reasonLine = idleReasonDetail; }
				else if (timedOut) { details.status = "timeout"; details.stopReason = "timeout"; tag = "TIMEOUT_PARTIAL"; reasonLine = `墙钟超时（>${Math.round(timeoutMs / 1000)}s）`; }
				else { details.status = "aborted"; details.stopReason = "aborted"; }

				const streamTrimmed = stripAnsiAndControl(streamingAssistantText).trim();
				const rescuedText = streamTrimmed || stripAnsiAndControl(latestAssistantText).trim();
				const partialArtifactPath = persistPartialSalvage(effectiveBusDir, role, rescuedText);
				if (partialArtifactPath) details.partialArtifactPath = partialArtifactPath;

				emitSubagentEnd(details.status, details.stopReason);

				const cleanStderr = stripAnsiAndControl(stderrText).trim();
				const partialParts = [
					cooldownNoticeBanner.trim(), singleFamilyBanner.trim(), normNoticeBanner.trim(), branchNote.trim(),
					`[STATUS: ${tag}] ${reasonLine}`,
					`[进度] elapsed=${elapsedSec}s | turns=${details.usage.turns} | cost=$${details.usage.cost.toFixed(4)} | ${gitSummary}`,
					partialArtifactPath ? `[已落盘完整抢救稿] ${partialArtifactPath}` : "",
					violationBanner.trim(), budgetCutoffBanner.trim(),
					rescuedText ? `${streamTrimmed ? "[已抢救的部分输出（流式未结正文）]" : "[已抢救的部分输出]"}\n${truncateSubagentOutput(rescuedText)}` : "[已抢救的部分输出] （无正文）",
					cleanStderr ? `[stderr 摘要]\n${cleanStderr.slice(0, 400)}` : "",
				].filter(Boolean);
				return { content: [{ type: "text", text: `${partialParts.join("\n\n")}${metaLine.replace("status=running", `status=${details.status}`)}` }], details };
			}

			details.status = "completed";
			emitSubagentEnd("completed", details.stopReason || "completed", {
				receiptOk: Boolean((details.receipt as { ok?: boolean } | undefined)?.ok ?? true),
			});
			const body = truncateSubagentOutput(stripAnsiAndControl(latestAssistantText.trim() || streamingAssistantText.trim()) || "(子代理未返回文本输出)");
			return {
				content: [{ type: "text", text: `${cooldownNoticeBanner}${singleFamilyBanner}${normNoticeBanner}${branchNote}${handoffWarningBanner}${violationBanner}${budgetCutoffBanner}${body}${metaLine.replace("status=running", "status=completed")}` }],
				details,
			};
		},
	});
}
