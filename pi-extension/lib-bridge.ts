/**
 * zee Pi Extension 共享 .mjs 运行时桥接层
 *
 * 原因：Pi 热重载（/reload）仅关闭了 jiti 的 moduleCache（可重读 .ts），
 * 但静态 `import ... from "*.mjs"` 会被 jiti 交给 Node.js 原生 ESM 加载并永久缓存。
 * 当用户在运行中的 Pi 会话里升级 zee 后执行 /reload，新版 .ts 会拿到旧版 .mjs 缓存并因新增导出缺失崩溃。
 * 本模块在 jiti 环境下改用同步 `jitiRequire(".../*.mjs")`（走 jiti 转译与按次清空的 parentCache），
 * 彻底绕开 Node 原生 ESM 缓存；同时对新增导出函数提供向下兼容兜底。
 */

import * as os from "node:os";
import * as path from "node:path";

type GuardCoreModule = typeof import("../skills/zee/scripts/lib/guard-core.mjs");
type ProviderHealthModule = typeof import("../skills/zee/scripts/lib/provider-health.mjs");
type FsAtomicModule = typeof import("../skills/zee/scripts/lib/fs-atomic.mjs");
type RepoUtilsModule = typeof import("../skills/zee/scripts/lib/repo-utils.mjs");
type RunStoreModule = typeof import("../skills/zee/scripts/lib/run-store.mjs");
type ShellParseModule = typeof import("../skills/zee/scripts/lib/shell-parse.mjs");
type ZeeConfigModule = typeof import("../skills/zee/scripts/lib/zee-config.mjs");
type HudRenderModule = typeof import("../skills/zee/scripts/lib/hud-render.mjs");

type JitiRequireFn = ((id: string) => unknown) & {
	evalModule?: unknown;
};

declare const require: JitiRequireFn | undefined;

const jitiRequire: JitiRequireFn | null =
	typeof require === "function" && typeof require.evalModule === "function" ? require : null;

export const loadedViaJitiRequire: boolean = Boolean(jitiRequire);

export function resolveCompatGuardCore(mod: Partial<GuardCoreModule>): {
	getRunsRoot: () => string;
	resolveDefaultMaxDelegates: (mode?: string) => number;
} {
	const modRecord = (mod && typeof mod === "object" ? mod : {}) as Record<string, unknown>;
	const getRunsRoot =
		typeof modRecord.getRunsRoot === "function"
			? (modRecord.getRunsRoot as () => string)
			: (): string => {
					const envRoot = process.env.ZEE_RUNS_ROOT?.trim();
					if (envRoot) return path.resolve(envRoot);
					if (typeof modRecord.RUNS_ROOT === "string" && modRecord.RUNS_ROOT) return modRecord.RUNS_ROOT;
					return path.join(os.homedir(), ".local", "state", "zee", "runs");
				};
	const resolveDefaultMaxDelegates =
		typeof modRecord.resolveDefaultMaxDelegates === "function"
			? (modRecord.resolveDefaultMaxDelegates as (mode?: string) => number)
			: (mode?: string): number => (String(mode || "").toLowerCase() === "night" ? 12 : 40);
	return { getRunsRoot, resolveDefaultMaxDelegates };
}

const guardCoreMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/guard-core.mjs")
	: await import("../skills/zee/scripts/lib/guard-core.mjs")) as GuardCoreModule;

const providerHealthMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/provider-health.mjs")
	: await import("../skills/zee/scripts/lib/provider-health.mjs")) as ProviderHealthModule;

const fsAtomicMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/fs-atomic.mjs")
	: await import("../skills/zee/scripts/lib/fs-atomic.mjs")) as FsAtomicModule;

const repoUtilsMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/repo-utils.mjs")
	: await import("../skills/zee/scripts/lib/repo-utils.mjs")) as RepoUtilsModule;

const runStoreMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/run-store.mjs")
	: await import("../skills/zee/scripts/lib/run-store.mjs")) as RunStoreModule;
const shellParseMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/shell-parse.mjs")
	: await import("../skills/zee/scripts/lib/shell-parse.mjs")) as ShellParseModule;
const zeeConfigMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/zee-config.mjs")
	: await import("../skills/zee/scripts/lib/zee-config.mjs")) as ZeeConfigModule;
const hudRenderMod = (jitiRequire
	? jitiRequire("../skills/zee/scripts/lib/hud-render.mjs")
	: await import("../skills/zee/scripts/lib/hud-render.mjs")) as HudRenderModule;

const compatGuardCore = resolveCompatGuardCore(guardCoreMod);

export const {
	assembleRoleBrief,
	checkBudgetGate,
	checkProjectDenyCommands,
	enforcePiRoleTools,
	evaluateDestructiveCommand,
	evaluateNightContinuation,
	extractModelFamily,
	getInvalidProjectConfigWarning,
	isProtectedGateOrRiskPath,
	isReadOnlyRoleWriteAllowed,
	isWithinDir,
	isWriteAllowedUnderGate,
	normalizeCutoffRatio,
	riskPathsMayReachInside,
	verifyWorkerReceipt,
} = guardCoreMod;

export const {
	exeBasename,
	extractShellRedirectTargets,
	getAllNestedCommands,
	normalizeCandidateTokenPath,
	normalizeShellPath,
	parseCdCommand,
	splitShellSegments,
	stripHeredocBodies,
	stripLeadingEnvAssignments,
	tokenizeShell,
} = shellParseMod;

export const { getRunsRoot, resolveDefaultMaxDelegates } = compatGuardCore;

export const {
	classifyTransientProviderFailure,
	clearModelCooldown,
	findHealthyPiFallback,
	getModelCooldown,
	makeModelHealthKey,
	mapRoleToSlotName,
	recordModelCooldown,
} = providerHealthMod;

export const { atomicWriteJson, withFileLock } = fsAtomicMod;

export const {
	appendBusEvent,
	ensureNodeModulesMount,
	isWorktreeActiveLocked,
	killProcessTree,
	listUnsavedWorktreeEntries,
	redactSensitiveText,
	repoKeyCandidates,
	resolveGitRoot,
	resolveRepoRunDir,
	resolveSafeWorktreeBranch,
	sanitizeSlug,
	stripAnsiAndControl,
	unmountNodeModulesLink,
} = repoUtilsMod;

export const {
	ACTIVE_RUN_STATUSES,
	addDelegateUsage,
	countDelegateDispatch,
	getNightStaleMs,
	isDelegateCounted,
	isRunningNightRun,
	isRunStale,
	listRunEntries,
	matchesRunConversation,
	pickLatestRun,
	readRunState,
	releaseDelegateDispatch,
	runStatus,
	withRunStateLock,
} = runStoreMod;

export const { readZeeConfigCached } = zeeConfigMod;

// HUD 宽度与单元状态只在 hud-render.mjs 实现一次；CLI 快照与 Pi HUD 共用
export const textWidth: (text: string) => number = hudRenderMod.cliTextWidth;
export const clipText: (text: string, max: number) => string = hudRenderMod.cliClipText;
export const deriveDelegateBudget: (st: Record<string, unknown>) => { maxDelegates: number; cutoffAt: number } =
	hudRenderMod.deriveDelegateBudget;
export const progressFilledCells: (done: number, total: number, cells: number) => number = hudRenderMod.progressFilledCells;
export const unitStatusKind = hudRenderMod.unitStatusKind as (status: unknown) => "done" | "active" | "failed" | "skipped" | "pending";
