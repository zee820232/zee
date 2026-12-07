import * as os from "node:os";
import * as path from "node:path";

type GuardCoreMod = typeof import("../skills/zee/scripts/lib/guard-core.mjs");
type JitiRequireFn = ((id: string) => unknown) & { evalModule?: unknown };
declare const require: JitiRequireFn | undefined;

const jitiRequire: JitiRequireFn | null = typeof require === "function" && typeof require.evalModule === "function" ? require : null;
export const loadedViaJitiRequire = Boolean(jitiRequire);
const loadLib = async <T>(rel: string): Promise<T> => (jitiRequire ? jitiRequire(rel) : await import(rel)) as T;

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
const providerHealthMod = await loadLib<typeof import("../skills/zee/scripts/lib/provider-health.mjs")>("../skills/zee/scripts/lib/provider-health.mjs");
const fsAtomicMod = await loadLib<typeof import("../skills/zee/scripts/lib/fs-atomic.mjs")>("../skills/zee/scripts/lib/fs-atomic.mjs");
const repoUtilsMod = await loadLib<typeof import("../skills/zee/scripts/lib/repo-utils.mjs")>("../skills/zee/scripts/lib/repo-utils.mjs");
const runStoreMod = await loadLib<typeof import("../skills/zee/scripts/lib/run-store.mjs")>("../skills/zee/scripts/lib/run-store.mjs");
const shellParseMod = await loadLib<typeof import("../skills/zee/scripts/lib/shell-parse.mjs")>("../skills/zee/scripts/lib/shell-parse.mjs");
const zeeConfigMod = await loadLib<typeof import("../skills/zee/scripts/lib/zee-config.mjs")>("../skills/zee/scripts/lib/zee-config.mjs");
const hudRenderMod = await loadLib<typeof import("../skills/zee/scripts/lib/hud-render.mjs")>("../skills/zee/scripts/lib/hud-render.mjs");

export const { getRunsRoot, resolveDefaultMaxDelegates } = resolveCompatGuardCore(guardCoreMod);
export const { assembleRoleBrief, checkBudgetGate, checkProjectDenyCommands, enforcePiRoleTools, evaluateDestructiveCommand, evaluateNightContinuation, extractModelFamily, getInvalidProjectConfigWarning, isProtectedGateOrRiskPath, isReadOnlyRoleWriteAllowed, isWithinDir, isWriteAllowedUnderGate, normalizeCutoffRatio, riskPathsMayReachInside, verifyWorkerReceipt } = guardCoreMod;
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
