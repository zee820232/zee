/**
 * zee Worker Guard Extension (v5.4.0)
 *
 * 供 zee_subagent 启动的 Pi 子进程通过 `-ne -e worker-guard.ts` 挂载：
 * 1. 对所有角色执行项目 denyCommands（token 边界匹配）与跨平台破坏性命令拦截
 * 2. 对所有 ZEE_WORKER=1 子代理（含 coder/ui，除非 ZEE_ALLOW_GATE_BOOTSTRAP=1）物理封锁受保护门禁与 riskPaths 修改（覆盖 write/edit 及 bash/powershell 写入）
 * 3. 对只读/门禁角色（scout / architect / judge / verifier / reviewer）拦截 write/edit 写入仓库源码
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import {
	checkProjectDenyCommands,
	evaluateDestructiveCommand,
	getAllNestedCommands,
	isProtectedGateOrRiskPath,
	isReadOnlyRoleWriteAllowed,
	isWithinDir,
	splitShellSegments,
	tokenizeShell,
} from "./lib-bridge.ts";

const WRITE_LOCKED_ROLES = new Set(["scout", "architect", "judge", "verifier", "reviewer"]);
const READ_ONLY_PROGS = new Set([
	"cat", "bat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack",
	"find", "fd", "ls", "dir", "tree", "stat", "file", "wc", "diff", "cmp", "sha256sum", "shasum",
	"md5", "md5sum", "jq", "yq", "cut", "sort", "uniq", "tr", "awk", "echo", "printf", "readlink",
	"realpath", "pwd", "which", "type", "test", "[", "true", "false",
]);
const DIRECT_MUTATE_PROGS = new Set([
	"tee", "rm", "unlink", "truncate", "touch", "chmod", "chown", "chgrp", "shred",
]);
const TWO_ARG_DEST_PROGS = new Set(["cp", "mv", "ln", "install"]);
const PS_MUTATE_PROGS = new Set([
	"set-content", "add-content", "out-file", "sc", "ac", "remove-item", "ri", "move-item", "mi", "copy-item", "cpi", "clear-content", "clc",
]);
const INLINE_WRITE_RE =
	/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|rmSync|unlinkSync|unlink|renameSync|rename|truncateSync|truncate|write_text|write_bytes|os\.remove|os\.unlink|shutil\.(?:copy|move|rmtree)|Path\([^)]+\)\.unlink)\b|\bopen\s*\([^)]*['"][^'"]*[wax+][^'"]*['"]/i;

function exeBasename(token: string): string {
	return path.posix.basename(String(token || "").replace(/\\/g, "/")).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function stripLeadingEnv(tokens: string[]): string[] {
	let idx = 0;
	while (idx < tokens.length) {
		const t = tokens[idx];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { idx += 1; continue; }
		if (t === "env" || t === "sudo" || t === "command") {
			idx += 1;
			while (idx < tokens.length && (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) idx += 1;
			continue;
		}
		break;
	}
	return tokens.slice(idx);
}

function normalizeCandidateTokenPath(raw: string): string {
	const cleaned = String(raw || "").trim().replace(/^["']|["']$/g, "");
	if (!cleaned || cleaned === "-" || cleaned === "/dev/null" || cleaned === "nul" || cleaned.startsWith("&")) return "";
	return cleaned;
}

function extractShellRedirectTargets(segment: string): string[] {
	const targets: string[] = [];
	let quote: string | null = null;
	let escaping = false;
	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i];
		if (escaping) { escaping = false; continue; }
		if (quote === "'") { if (ch === "'") quote = null; continue; }
		if (quote === '"') {
			if (ch === "\\") escaping = true;
			else if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\") { escaping = true; continue; }
		if (ch === "'" || ch === '"') { quote = ch; continue; }
		if (ch === ">") {
			// Skip 2>&1 / >&2 fd duplications
			let k = i + 1;
			if (segment[k] === ">" || segment[k] === "|") k += 1;
			if (segment[k] === "&") {
				const afterAmp = segment[k + 1];
				if (afterAmp !== undefined && /[0-9-]/.test(afterAmp)) {
					i = k + 1;
					continue;
				}
				k += 1;
			}
			while (k < segment.length && (segment[k] === " " || segment[k] === "\t")) k += 1;
			let tok = "";
			let tq: string | null = null;
			while (k < segment.length) {
				const c = segment[k];
				if (tq) {
					if (c === "\\" && tq === '"' && k + 1 < segment.length) { tok += segment[k + 1]; k += 2; continue; }
					if (c === tq) { tq = null; k += 1; continue; }
					tok += c;
					k += 1;
					continue;
				}
				if (c === "'" || c === '"') { tq = c; k += 1; continue; }
				if (/[\s;|&<>()]/.test(c)) break;
				if (c === "\\" && k + 1 < segment.length) { tok += segment[k + 1]; k += 2; continue; }
				tok += c;
				k += 1;
			}
			const clean = normalizeCandidateTokenPath(tok);
			if (clean) targets.push(clean);
			i = Math.max(i, k - 1);
		}
	}
	return targets;
}

function collectCandidateWriteTargetsFromSegment(segment: string, cwd?: string): string[] {
	const targets: string[] = [...extractShellRedirectTargets(segment)];
	const tokens = stripLeadingEnv(tokenizeShell(segment));
	if (tokens.length < 2) return targets;

	const verb = exeBasename(tokens[0]);
	if (READ_ONLY_PROGS.has(verb)) return targets;

	// Clean out standalone redirection tokens (e.g., >foo, 2>&1) when inspecting command args
	const cleanArgs: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const t = tokens[i];
		if (/^(?:\d|&)?>>?\|?$/.test(t)) { i += 1; continue; }
		if (/^(?:\d|&)?>>?\|?.+/.test(t) || /^\d*<&/.test(t)) continue;
		cleanArgs.push(t);
	}

	if (DIRECT_MUTATE_PROGS.has(verb)) {
		let endOfOpts = false;
		for (const a of cleanArgs) {
			if (a === "--") { endOfOpts = true; continue; }
			if (!endOfOpts && a.startsWith("-")) continue;
			const p = normalizeCandidateTokenPath(a);
			if (p) targets.push(p);
		}
		return targets;
	}

	if (TWO_ARG_DEST_PROGS.has(verb)) {
		const positionals: string[] = [];
		let targetDir = "";
		let endOfOpts = false;
		for (let i = 0; i < cleanArgs.length; i++) {
			const a = cleanArgs[i];
			if (a === "--") { endOfOpts = true; continue; }
			if (!endOfOpts && (a === "-t" || a === "--target-directory") && i + 1 < cleanArgs.length) {
				targetDir = normalizeCandidateTokenPath(cleanArgs[i + 1]);
				i += 1;
				continue;
			}
			if (!endOfOpts && a.startsWith("--target-directory=")) {
				targetDir = normalizeCandidateTokenPath(a.slice("--target-directory=".length));
				continue;
			}
			if (!endOfOpts && a.startsWith("-")) continue;
			const p = normalizeCandidateTokenPath(a);
			if (p) positionals.push(p);
		}
		if (targetDir) {
			targets.push(targetDir);
			for (const src of positionals) targets.push(path.join(targetDir, path.basename(src)));
		} else if (positionals.length >= 2) {
			const dst = positionals[positionals.length - 1];
			targets.push(dst);
			for (const src of positionals.slice(0, -1)) {
				const base = path.basename(src);
				if (base && base !== "." && base !== "..") targets.push(path.join(dst, base));
				// For mv, removing the source also modifies/deletes the source path
				if (verb === "mv") targets.push(src);
			}
		}
		return targets;
	}

	if (verb === "dd") {
		for (const a of cleanArgs) {
			if (/^of=/i.test(a)) {
				const p = normalizeCandidateTokenPath(a.slice(3));
				if (p) targets.push(p);
			}
		}
		return targets;
	}

	if (verb === "sed" || verb === "perl" || verb === "ruby") {
		let inPlace = false;
		let scriptConsumed = false;
		let endOfOpts = false;
		const files: string[] = [];
		for (let i = 0; i < cleanArgs.length; i++) {
			const a = cleanArgs[i];
			if (a === "--") { endOfOpts = true; continue; }
			if (!endOfOpts && a.startsWith("-")) {
				if (a === "-i" || a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place=")) {
					inPlace = true;
					// BSD sed `-i ''` or `-i .bak` consumes next arg if `-i` had no attached suffix.
					// Never blindly drop dot-prefixed paths like `.agents/verify-ctl.mjs` or dotfiles.
					if (verb === "sed" && a === "-i" && i + 1 < cleanArgs.length) {
						const next = cleanArgs[i + 1];
						if (next === "") {
							i += 1;
						} else if (
							!scriptConsumed &&
							next.startsWith(".") &&
							!next.includes("/") &&
							!next.includes("\\") &&
							i + 3 < cleanArgs.length
						) {
							const p = normalizeCandidateTokenPath(next);
							if (p) files.push(p);
							i += 1;
						}
					}
					continue;
				}
				if ((a === "-e" || a === "-f") && i + 1 < cleanArgs.length) {
					scriptConsumed = true;
					i += 1;
					continue;
				}
				if (verb !== "sed" && (a === "-p" || a === "-n" || /^-[a-z]*i/i.test(a))) {
					if (/i/i.test(a)) inPlace = true;
					if (/e/i.test(a) && i + 1 < cleanArgs.length) { scriptConsumed = true; i += 1; }
					continue;
				}
				continue;
			}
			if (!scriptConsumed) {
				scriptConsumed = true;
				continue;
			}
			const p = normalizeCandidateTokenPath(a);
			if (p) files.push(p);
		}
		if (inPlace) targets.push(...files);
		return targets;
	}

	if (verb === "git") {
		let subIdx = 0;
		while (subIdx < cleanArgs.length && cleanArgs[subIdx].startsWith("-")) {
			const opt = cleanArgs[subIdx];
			if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(opt) && subIdx + 1 < cleanArgs.length) subIdx += 2;
			else subIdx += 1;
		}
		const sub = (cleanArgs[subIdx] || "").toLowerCase();
		if (["rm", "mv", "restore", "checkout"].includes(sub)) {
			const rest = cleanArgs.slice(subIdx + 1);
			const ddIdx = rest.indexOf("--");
			let pathArgs: string[] = [];
			if (ddIdx >= 0) {
				pathArgs = rest.slice(ddIdx + 1);
			} else if (sub === "rm" || sub === "mv") {
				pathArgs = rest.filter((a) => !a.startsWith("-"));
			} else if (sub === "restore") {
				for (let i = 0; i < rest.length; i++) {
					const a = rest[i];
					if (["-s", "--source", "--conflict", "--pathspec-from-file"].includes(a) && i + 1 < rest.length) {
						i += 1;
						continue;
					}
					if (a.startsWith("-")) continue;
					pathArgs.push(a);
				}
			} else if (sub === "checkout") {
				let creatingBranch = false;
				const positionals: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const a = rest[i];
					if (a === "-b" || a === "-B" || a === "--orphan") {
						creatingBranch = true;
						i += 1;
						continue;
					}
					if (["-U", "--unified", "--conflict", "--inter-hunk-context", "--pathspec-from-file"].includes(a) && i + 1 < rest.length) {
						i += 1;
						continue;
					}
					if (a.startsWith("-")) continue;
					positionals.push(a);
				}
				if (!creatingBranch) {
					if (positionals.length >= 2) {
						pathArgs = positionals.slice(1);
					} else if (positionals.length === 1) {
						const only = normalizeCandidateTokenPath(positionals[0]);
						const looksLikeFilePath =
							Boolean(only) &&
							(only.startsWith(".") ||
								/\.[a-z0-9]{1,8}$/i.test(only) ||
								Boolean(cwd && fs.existsSync(path.resolve(cwd, only))));
						if (looksLikeFilePath) pathArgs = [only];
					}
				}
			}
			for (const a of pathArgs) {
				const p = normalizeCandidateTokenPath(a);
				if (p) targets.push(p);
			}
		}
		return targets;
	}

	if (PS_MUTATE_PROGS.has(verb)) {
		for (let i = 0; i < cleanArgs.length; i++) {
			const a = cleanArgs[i];
			const low = a.toLowerCase();
			if (["-path", "-literalpath", "-filepath", "-destination"].includes(low) && i + 1 < cleanArgs.length) {
				const p = normalizeCandidateTokenPath(cleanArgs[i + 1]);
				if (p) targets.push(p);
				i += 1;
				continue;
			}
			if (!a.startsWith("-")) {
				const p = normalizeCandidateTokenPath(a);
				if (p) targets.push(p);
			}
		}
		return targets;
	}

	if (["node", "bun", "deno", "python", "python3", "py"].includes(verb)) {
		let inlineCode = "";
		for (let i = 0; i < cleanArgs.length; i++) {
			const a = cleanArgs[i];
			if ((a === "-e" || a === "--eval" || a === "-c") && i + 1 < cleanArgs.length) {
				inlineCode += `\n${cleanArgs[i + 1]}`;
				i += 1;
			}
		}
		if (inlineCode && INLINE_WRITE_RE.test(inlineCode)) {
			for (const m of inlineCode.matchAll(/["'`]([^"'`\r\n]{2,200})["'`]/g)) {
				const p = normalizeCandidateTokenPath(m[1]);
				if (p) targets.push(p);
			}
		}
		return targets;
	}

	return targets;
}

export function detectProtectedPathBashWrite(
	command: string,
	cwd: string,
): { protected: true; ruleId: string; relPath: string } | null {
	const trimmed = String(command || "").trim();
	if (!trimmed) return null;
	// getAllNestedCommands 会展开喂给 shell 的 heredoc 正文，其余 heredoc 正文按数据丢弃
	const allCmds = getAllNestedCommands(trimmed, 5);
	for (const cmd of allCmds) {
		for (const seg of splitShellSegments(cmd)) {
			const candidates = collectCandidateWriteTargetsFromSegment(seg, cwd);
			for (const rawTarget of candidates) {
				const hit = isProtectedGateOrRiskPath(rawTarget, cwd);
				if (hit?.protected) return hit;
			}
		}
	}
	return null;
}

function resolveExtraBusDir(cwd: string): string[] {
	const raw = String(process.env.ZEE_BUS_DIR || "").trim();
	if (!raw || !path.isAbsolute(raw)) return [];
	if (isWithinDir(raw, cwd || process.cwd())) return [];
	return [raw];
}

export default function zeeWorkerGuard(pi: ExtensionAPI) {
	pi.on("tool_call", (event, ctx) => {
		const role = String(process.env.ZEE_ROLE || "").trim().toLowerCase();
		const extraAllowedDirs = resolveExtraBusDir(ctx.cwd);

		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			const command = String((event.input as { command?: unknown } | undefined)?.command ?? "");
			const denyReason = checkProjectDenyCommands(command, ctx.cwd);
			if (denyReason) {
				return { block: true, reason: `[zee-worker:${role || "worker"}] ${denyReason}` };
			}
			const destructive = evaluateDestructiveCommand(command, ctx.cwd);
			if (destructive) {
				return {
					block: true,
					reason: `[zee-worker:${role || "worker"} 安全护栏] ${destructive.reason}，子代理严禁自动执行。`,
				};
			}
			if (process.env.ZEE_WORKER === "1" && process.env.ZEE_ALLOW_GATE_BOOTSTRAP !== "1") {
				const protectedBashHit = detectProtectedPathBashWrite(command, ctx.cwd);
				if (protectedBashHit?.protected) {
					return {
						block: true,
						reason: `[zee-worker:${role || "worker"} 门禁保护] 禁止子代理通过终端命令修改受保护门禁或高危路径 "${protectedBashHit.relPath}" (${protectedBashHit.ruleId})。`,
					};
				}
			}
			return undefined;
		}

		if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			const rawPath = String((event.input as { path?: unknown } | undefined)?.path ?? "");
			if (process.env.ZEE_WORKER === "1" && process.env.ZEE_ALLOW_GATE_BOOTSTRAP !== "1") {
				const protectedHit = isProtectedGateOrRiskPath(rawPath, ctx.cwd);
				if (protectedHit?.protected) {
					return {
						block: true,
						reason: `[zee-worker:${role || "worker"} 门禁保护] 禁止子代理修改受保护门禁或高危路径 "${protectedHit.relPath || rawPath}" (${protectedHit.ruleId})。`,
					};
				}
			}

			if (WRITE_LOCKED_ROLES.has(role)) {
				if (isToolCallEventType("edit", event)) {
					return {
						block: true,
						reason: `[zee-worker:${role}] 只读/门禁角色禁止使用 edit 工具修改 "${rawPath}"。`,
					};
				}
				if (!isReadOnlyRoleWriteAllowed(rawPath, ctx.cwd, extraAllowedDirs)) {
					return {
						block: true,
						reason: `[zee-worker:${role}] 只读/门禁角色禁止写入仓库路径 "${rawPath}"（仅允许写入 ~/.local/state/zee/runs/ 或 /tmp/zee-*）。`,
					};
				}
			}
		}

		return undefined;
	});
}
