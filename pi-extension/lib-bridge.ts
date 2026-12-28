import * as os from "node:os";
import * as path from "node:path";

type GuardCoreMod = typeof import("../skills/zee/scripts/lib/guard-core.mjs");
type JitiRequireFn = ((id: string) => unknown) & { evalModule?: unknown };
declare const require: JitiRequireFn | undefined;

const jitiRequire: JitiRequireFn | null = typeof require === "function" && typeof require.evalModule === "function" ? require : null;
export const loadedViaJitiRequire = Boolean(jitiRequire);
const loadLib = async <T>(rel: string): Promise<T> => (jitiRequire ? jitiRequire(rel) : await import(rel)) as T;

// 复用 CLI 的写锁、尝试编号与就绪队列计算。遇到晚到结果，保留当前单元。
export async function recordBlockedUnit(busDir: string, unit: Record<string, unknown> | undefined, reason: string, resultId: string) {
	if (!busDir || !unit?.updatedAt || !unit.id) return "manual";
	try {
		// CLI 含顶层 await，Pi 的 Jiti 同步 require 无法解析它。延迟到确需回写时异步加载。
		const { run } = await import("../skills/zee/scripts/zee-tool.mjs");
		const patch = { id: unit.id, attempt: unit.attempt, expectedUpdatedAt: unit.updatedAt, status: "blocked", blockedReason: reason, resultId };
		const result = await run(["update-state", busDir, "--unit-upsert", JSON.stringify(patch)]);
		if (result.code !== 0) return "manual";
		return JSON.parse(result.stdout).ignoredResults?.length ? "stale" : "recorded";
	} catch { return "manual"; }
}

export function resolveCompatGuardCore(mod: Partial<GuardCoreMod>) {
	const rec = (mod && typeof mod === "object" ? mod : {}) as Record<string, unknown>;
	const getRunsRoot = typeof rec.getRunsRoot === "function"
		? (rec.getRunsRoot as () => string)
		: () => process.env.ZEE_RUNS_ROOT?.trim() ? path.resolve(process.env.ZEE_RUNS_ROOT.trim()) : (typeof rec.RUNS_ROOT === "string" && rec.RUNS_ROOT ? rec.RUNS_ROOT : path.join(os.homedir(), ".local", "state", "zee", "runs"));
	const resolveDefaultMaxDelegates = typeof rec.resolveDefaultMaxDelegates === "function"
		? (rec.resolveDefaultMaxDelegates as (mode?: string) => number)
		: (mode?: string) => (String(mode || "").toLowerCase() === "night" ? 12 : 40);
	return { getRunsRoot, resolveDefaultMaxDelegates };
}

const guardCoreMod = await loadLib<GuardCoreMod>("../skills/zee/scripts/lib/guard-core.mjs");
export const { createExecutionTrace, unitDispatchBlock } = await loadLib<typeof import("../skills/zee/scripts/lib/execution.mjs")>("../skills/zee/scripts/lib/execution.mjs");
export const { afterWrite, writerRole } = await loadLib<typeof import("../skills/zee/scripts/lib/quick-check.mjs")>("../skills/zee/scripts/lib/quick-check.mjs");
export const { createWorkerFeedback } = await loadLib<typeof import("../skills/zee/scripts/lib/project-changes.mjs")>("../skills/zee/scripts/lib/project-changes.mjs");
const providerHealthMod = await loadLib<typeof import("../skills/zee/scripts/lib/provider-health.mjs")>("../skills/zee/scripts/lib/provider-health.mjs");
const fsAtomicMod = await loadLib<typeof import("../skills/zee/scripts/lib/fs-atomic.mjs")>("../skills/zee/scripts/lib/fs-atomic.mjs");
const repoUtilsMod = await loadLib<typeof import("../skills/zee/scripts/lib/repo-utils.mjs")>("../skills/zee/scripts/lib/repo-utils.mjs");
const runStoreMod = await loadLib<typeof import("../skills/zee/scripts/lib/run-store.mjs")>("../skills/zee/scripts/lib/run-store.mjs");
const shellParseMod = await loadLib<typeof import("../skills/zee/scripts/lib/shell-parse.mjs")>("../skills/zee/scripts/lib/shell-parse.mjs");
const zeeConfigMod = await loadLib<typeof import("../skills/zee/scripts/lib/zee-config.mjs")>("../skills/zee/scripts/lib/zee-config.mjs");
const hudRenderMod = await loadLib<typeof import("../skills/zee/scripts/lib/hud-render.mjs")>("../skills/zee/scripts/lib/hud-render.mjs");

export const { getRunsRoot, resolveDefaultMaxDelegates } = resolveCompatGuardCore(guardCoreMod);
export const { assembleRoleBrief, refreshUnitBrief, checkBudgetGate, checkProjectDenyCommands, enforcePiRoleTools, evaluateDestructiveCommand, evaluateNightContinuation, extractModelFamily, getInvalidProjectConfigWarning, isProtectedGateOrRiskPath, isReadOnlyRoleWriteAllowed, isWithinDir, isWriteAllowedUnderGate, normalizeCutoffRatio, riskPathsMayReachInside, isScoutRole, verifyWorkerReceipt } = guardCoreMod;
export const { analyzeShellCommand, exeBasename, extractShellRedirectTargets, getAllNestedCommands, normalizeCandidateTokenPath, normalizeShellPath, parseCdCommand, splitShellSegments, stripHeredocBodies, stripLeadingEnvAssignments, tokenizeShell } = shellParseMod;
export const { classifyTransientProviderFailure, clearModelCooldown, findHealthyPiFallback, getModelCooldown, makeModelHealthKey, mapRoleToSlotName, recordModelCooldown } = providerHealthMod;
export const { atomicWriteJson, withFileLock } = fsAtomicMod;
export const { appendBusEvent, createOrReuseWorktree, ensureNodeModulesMount, fastGitStatus, fastResolveRef, isWorktreeActiveLocked, killProcessTree, listUnsavedWorktreeEntries, locateGitDirs, readRepoGitSnapshot, redactSensitiveText, removeWorktreeFast, repoKeyCandidates, resolveGitRoot, resolveRepoRunDir, resolveSafeWorktreeBranch, rollbackWorktreePaths, sanitizeSlug, stripAnsiAndControl, unmountNodeModulesLink } = repoUtilsMod;
export const { ACTIVE_RUN_STATUSES, addDelegateUsage, countDelegateDispatch, getNightStaleMs, isDelegateCounted, isRunningNightRun, isRunStale, listRunEntries, matchesRunConversation, pickLatestRun, readRunState, releaseDelegateDispatch, runStatus, withRunStateLock } = runStoreMod;
export const { readZeeConfigCached } = zeeConfigMod;

export const textWidth: (text: string) => number = hudRenderMod.cliTextWidth;
export const clipText: (text: string, max: number) => string = hudRenderMod.cliClipText;
export const deriveDelegateBudget: (st: Record<string, unknown>) => { maxDelegates: number; cutoffAt: number } = hudRenderMod.deriveDelegateBudget;
export const progressFilledCells: (done: number, total: number, cells: number) => number = hudRenderMod.progressFilledCells;
export const unitStatusKind = hudRenderMod.unitStatusKind as (status: unknown) => "done" | "active" | "failed" | "skipped" | "pending";
