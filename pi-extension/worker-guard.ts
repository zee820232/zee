import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import { afterWrite, createWorkerFeedback, writerRole, analyzeShellCommand, checkProjectDenyCommands, evaluateDestructiveCommand, exeBasename, extractShellRedirectTargets, isProtectedGateOrRiskPath, isReadOnlyRoleWriteAllowed, isWithinDir, normalizeCandidateTokenPath, normalizeShellPath, riskPathsMayReachInside, stripLeadingEnvAssignments } from "./lib-bridge.ts";

const WRITE_LOCKED_ROLES = new Set(["scout", "architect", "judge", "verifier", "reviewer"]);
const READ_ONLY_PROGS = new Set(["cat", "bat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "ls", "dir", "tree", "stat", "file", "wc", "diff", "cmp", "sha256sum", "shasum", "md5", "md5sum", "jq", "yq", "cut", "uniq", "tr", "awk", "echo", "printf", "readlink", "realpath", "pwd", "which", "type", "test", "[", "true", "false"]);
const DIRECT_MUTATE_PROGS = new Set(["tee", "rm", "unlink", "truncate", "touch", "chmod", "chown", "chgrp", "shred"]);
const TWO_ARG_DEST_PROGS = new Set(["cp", "mv", "ln", "install"]);
const FIND_VALUE_PREDS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname", "-type", "-xtype", "-maxdepth", "-mindepth", "-newer", "-anewer", "-cnewer", "-perm", "-size", "-user", "-group", "-uid", "-gid", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-links", "-inum", "-samefile", "-printf", "-fstype", "-regextype", "-used"]);
const FIND_NAME_PREDS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename"]);
const FIND_EXEC_ACTS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_OUT_ACTS = new Set(["-fprint", "-fprint0", "-fls", "-fprintf"]);
const FIND_SKIP_DIRS = new Set([".git", "node_modules"]);
const FIND_PLACEHOLDER = "__zee_find_match__";
const SORT_VAL_SHORT = new Set(["o", "k", "t", "S", "T"]);
const POSIX_CLS: Record<string, string> = { alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", lower: "a-z", upper: "A-Z", space: "\\s", blank: " \\t", punct: "!-\\/:-@\\[-`{-~", xdigit: "0-9A-Fa-f", print: " -~", graph: "!-~", cntrl: "\\x00-\\x1f\\x7f", word: "\\w" };
const PS_MUTATE = new Set(["set-content", "add-content", "out-file", "sc", "ac", "remove-item", "ri", "move-item", "mi", "copy-item", "cpi", "clear-content", "clc", "new-item", "ni", "rename-item", "rni", "tee-object", "export-csv", "epcsv", "export-clixml"]);
const PS_SINGLE_PATH = new Set(["set-content", "sc", "add-content", "ac", "out-file", "clear-content", "clc", "new-item", "ni", "tee-object", "export-csv", "epcsv", "export-clixml"]);
const PS_PATH_PARAMS = new Set(["-path", "-literalpath", "-lp", "-pspath", "-filepath", "-destination"]);
const PS_VAL_PARAMS = new Set(["-value", "-itemtype", "-type", "-encoding", "-filter", "-include", "-exclude", "-inputobject", "-width", "-delimiter", "-stream", "-credential", "-variable", "-erroraction", "-ea", "-warningaction", "-wa", "-outvariable", "-ov", "-errorvariable", "-ev"]);
const INLINE_WRITE_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|rmSync|unlinkSync|unlink|renameSync|rename|truncateSync|truncate|write_text|write_bytes|os\.remove|os\.unlink|shutil\.(?:copy|move|rmtree)|Path\([^)]+\)\.unlink)\b|\bopen\s*\([^)]*['"][^'"]*[wax+][^'"]*['"]/i;

function findBracketToRe(glob: string, start: number): { re: string; end: number } | null | undefined {
	let [i, neg, body, first] = [start + 1, false, "", true];
	if (glob[i] === "!" || glob[i] === "^") { neg = true; i++; }
	while (i < glob.length) {
		const c = glob[i];
		if (c === "]" && !first) return { re: `[${neg ? "^" : ""}${body}]`, end: i };
		first = false;
		if (c === "[" && (glob[i + 1] === ":" || glob[i + 1] === "=" || glob[i + 1] === ".")) {
			const kind = glob[i + 1];
			const close = glob.indexOf(`${kind}]`, i + 2);
			const cls = close >= 0 && kind === ":" ? POSIX_CLS[glob.slice(i + 2, close)] : "";
			if (!cls) return null;
			body += cls; i = close + 2; continue;
		}
		body += c === "\\" || c === "]" || c === "[" || c === "^" ? `\\${c}` : c;
		i++;
	}
	return undefined;
}

function findGlobToRe(glob: string, matchSlash: boolean, ignoreCase: boolean): RegExp | null {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") re += matchSlash ? ".*" : "[^/]*";
		else if (c === "?") re += matchSlash ? "." : "[^/]";
		else if (c === "[") {
			const b = findBracketToRe(glob, i);
			if (b === null) return null;
			if (b === undefined) re += "\\["; else { re += b.re; i = b.end; }
		} else if (c === "\\" && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
		else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	}
	try { return new RegExp(`^${re}$`, ignoreCase ? "i" : ""); } catch { return null; }
}

function listFindMatches(startAbs: string, displayStart: string, filters: { re: RegExp; onPath: boolean }[], maxDepth: number, cwd: string): string[] {
	const [out, q] = [[] as string[], [{ abs: startAbs, rel: displayStart, depth: 0 }]];
	for (let qi = 0, seen = 0; qi < q.length; qi++) {
		const cur = q[qi];
		let ents: fs.Dirent[] = [];
		try { ents = fs.readdirSync(cur.abs, { withFileTypes: true }); } catch { continue; }
		for (const ent of ents) {
			if (++seen > 20000) return [...out, path.join(startAbs, ".agents")];
			const [abs, rel] = [path.join(cur.abs, ent.name), `${cur.rel.replace(/\/+$/, "")}/${ent.name}`];
			if (!filters.length || filters.some((f) => f.re.test(f.onPath ? rel : ent.name))) out.push(abs);
			if (ent.isDirectory() && cur.depth + 1 < maxDepth && (!FIND_SKIP_DIRS.has(ent.name) || riskPathsMayReachInside(abs, cwd))) q.push({ abs, rel, depth: cur.depth + 1 });
		}
	}
	return out;
}

const expandEnv = (raw: string) => {
	const m = raw.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/);
	const name = m?.[1] || m?.[2];
	return !m || !name || name === "PWD" || name === "HOME" || !process.env[name] ? raw : process.env[name]! + raw.slice(m[0].length);
};
const resolveCand = (raw: string, cwd: string) => normalizeShellPath(expandEnv(raw), cwd);

function collectFindTargets(args: string[], cwd?: string): string[] {
	const [targets, starts, filters, execDirCmds] = [[] as string[], [] as string[], [] as { re: RegExp; onPath: boolean }[], [] as string[]];
	let [i, unreliable, maxDepth, mutates] = [0, false, Number.POSITIVE_INFINITY, false];
	while (i < args.length && /^-(?:[HLP]+|O\d*|D)$/.test(args[i])) i += args[i] === "-D" ? 2 : 1;
	while (i < args.length && !args[i].startsWith("-") && args[i] !== "(" && args[i] !== "!") { const p = normalizeCandidateTokenPath(args[i++]); if (p) starts.push(p); }
	if (!starts.length) starts.push(".");
	const baseCwd = cwd || process.cwd();

	for (; i < args.length; i++) {
		const a = args[i];
		if (a === "-delete") { mutates = true; continue; }
		if (a === "!" || a === "-not" || a === "-o" || a === "-or" || a === "-regex" || a === "-iregex") unreliable = true;
		if (FIND_OUT_ACTS.has(a)) { const out = normalizeCandidateTokenPath(args[i + 1] || ""); if (out) targets.push(out); i += a === "-fprintf" ? 2 : 1; }
		else if (FIND_EXEC_ACTS.has(a)) {
			let j = i + 1;
			const exToks: string[] = [];
			while (j < args.length && args[j] !== ";" && args[j] !== "+") exToks.push(args[j++]);
			const ev = exeBasename(stripLeadingEnvAssignments(exToks)[0] || "");
			if (ev && !READ_ONLY_PROGS.has(ev)) mutates = true;
			const exCmd = exToks.map((t) => (t === "{}" ? FIND_PLACEHOLDER : `'${t.replace(/'/g, "'\\''")}'`)).join(" ");
			if (a === "-execdir" || a === "-okdir") { if (ev && !READ_ONLY_PROGS.has(ev)) execDirCmds.push(exCmd); }
			else for (const t of collectBashWriteTargets(exCmd, baseCwd)) if (!t.abs.includes(FIND_PLACEHOLDER)) targets.push(t.abs);
			i = j;
		} else if (a === "-maxdepth") { const n = Number(args[++i]); if (Number.isInteger(n) && n >= 0) maxDepth = n; }
		else if (FIND_VALUE_PREDS.has(a)) {
			const val = args[++i] || "";
			if (FIND_NAME_PREDS.has(a) && val) {
				const onPath = a !== "-name" && a !== "-iname";
				const re = findGlobToRe(val, onPath, a.startsWith("-i"));
				if (re) filters.push({ re, onPath }); else unreliable = true;
			}
		}
	}
	if (!mutates && !execDirCmds.length) return targets;
	const matches: string[] = [];
	for (const s of starts) {
		const sa = resolveCand(s, baseCwd);
		if (!filters.length || unreliable) matches.push(sa);
		if (maxDepth > 0) matches.push(...listFindMatches(sa, s, unreliable ? [] : filters, maxDepth, baseCwd));
	}
	if (mutates) targets.push(...matches);
	if (execDirCmds.length) {
		const dirs = [...new Set(matches.map((m) => path.dirname(m)))];
		if (dirs.length > 2000) return [...targets, ...starts.map((s) => path.join(resolveCand(s, baseCwd), ".agents"))];
		for (const d of dirs) for (const cmd of execDirCmds) for (const t of collectBashWriteTargets(cmd, d)) if (!t.abs.includes(FIND_PLACEHOLDER)) targets.push(t.abs);
	}
	return targets;
}

function collectSortTargets(args: string[]): string[] {
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") break;
		let out = a === "--output" && i + 1 < args.length ? args[++i] : a.startsWith("--output=") ? a.slice(9) : "";
		if (!out && /^-[^-]/.test(a)) {
			for (let j = 1; j < a.length; j++) if (SORT_VAL_SHORT.has(a[j])) { const v = a.slice(j + 1) || (i + 1 < args.length ? args[++i] : ""); if (a[j] === "o") out = v; break; }
		}
		const p = normalizeCandidateTokenPath(out);
		if (p) targets.push(p);
	}
	return targets;
}

function collectStageTargets(rawSeg: string, tokens: string[], verb: string, cwd?: string): string[] {
	const targets = [...extractShellRedirectTargets(rawSeg)];
	if (tokens.length < 2 || READ_ONLY_PROGS.has(verb)) return targets;
	const args: string[] = [];
	for (let i = 1; i < tokens.length; i++) {
		const t = tokens[i];
		if (/^(?:\d|&)?>>?\|?$/.test(t)) i++;
		else if (!/^(?:\d|&)?>>?\|?.+/.test(t) && !/^\d*<&/.test(t)) args.push(t);
	}
	if (DIRECT_MUTATE_PROGS.has(verb)) {
		let end = false;
		for (const a of args) if (a === "--") end = true; else if (end || !a.startsWith("-")) { const p = normalizeCandidateTokenPath(a); if (p) targets.push(p); }
		return targets;
	}
	if (TWO_ARG_DEST_PROGS.has(verb)) {
		const pos: string[] = [];
		let [tDir, end] = ["", false];
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			if (a === "--") end = true;
			else if (!end && (a === "-t" || a === "--target-directory") && i + 1 < args.length) tDir = normalizeCandidateTokenPath(args[++i]);
			else if (!end && a.startsWith("--target-directory=")) tDir = normalizeCandidateTokenPath(a.slice(19));
			else if (end || !a.startsWith("-")) { const p = normalizeCandidateTokenPath(a); if (p) pos.push(p); }
		}
		if (tDir) { targets.push(tDir); for (const s of pos) { targets.push(path.join(tDir, path.basename(s))); if (verb === "mv") targets.push(s); } }
		else if (pos.length >= 2) {
			const dst = pos[pos.length - 1];
			targets.push(dst);
			for (const s of pos.slice(0, -1)) { const b = path.basename(s); if (b && b !== "." && b !== "..") targets.push(path.join(dst, b)); if (verb === "mv") targets.push(s); }
		}
		return targets;
	}
	if (verb === "find") return [...targets, ...collectFindTargets(args, cwd)];
	if (verb === "sort") return [...targets, ...collectSortTargets(args)];
	if (verb === "dd") { for (const a of args) if (/^of=/i.test(a)) { const p = normalizeCandidateTokenPath(a.slice(3)); if (p) targets.push(p); } return targets; }

	if (verb === "sed" || verb === "perl" || verb === "ruby") {
		let [inPlace, consumed, end] = [false, false, false];
		const files: string[] = [];
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			if (a === "--") { end = true; continue; }
			if (!end && a.startsWith("-")) {
				if (a.startsWith("-i") || a === "--in-place" || a.startsWith("--in-place=")) {
					inPlace = true;
					if (verb === "sed" && a === "-i" && i + 1 < args.length) {
						const nx = args[i + 1];
						if (nx === "") i++;
						else if (!consumed && nx.startsWith(".") && !/[\\/]/.test(nx) && i + 3 < args.length) { const p = normalizeCandidateTokenPath(nx); if (p) files.push(p); i++; }
					}
				} else if ((a === "-e" || a === "-f") && i + 1 < args.length) { consumed = true; i++; }
				else if (verb !== "sed" && /^-[a-z]*[ipn]/i.test(a)) { if (/i/i.test(a)) inPlace = true; if (/e/i.test(a) && i + 1 < args.length) { consumed = true; i++; } }
			} else if (!consumed) consumed = true;
			else { const p = normalizeCandidateTokenPath(a); if (p) files.push(p); }
		}
		if (inPlace) targets.push(...files);
		return targets;
	}
	if (verb === "git") {
		let [idx, gitDir] = [0, ""];
		while (idx < args.length && args[idx].startsWith("-")) {
			const o = args[idx];
			if (o === "-C" && idx + 1 < args.length) { const d = normalizeCandidateTokenPath(args[idx + 1]); if (d) gitDir = gitDir && !path.isAbsolute(d) ? path.join(gitDir, d) : d; idx += 2; }
			else idx += ["-c", "--git-dir", "--work-tree", "--namespace"].includes(o) && idx + 1 < args.length ? 2 : 1;
		}
		const sub = (args[idx] || "").toLowerCase();
		if (["rm", "mv", "restore", "checkout"].includes(sub)) {
			const rest = args.slice(idx + 1);
			const dd = rest.indexOf("--");
			let pArgs: string[] = [];
			if (dd >= 0) pArgs = rest.slice(dd + 1);
			else if (sub === "rm" || sub === "mv") pArgs = rest.filter((a) => !a.startsWith("-"));
			else if (sub === "restore") { for (let i = 0; i < rest.length; i++) if (["-s", "--source", "--conflict", "--pathspec-from-file"].includes(rest[i])) i++; else if (!rest[i].startsWith("-")) pArgs.push(rest[i]); }
			else {
				let branchNew = false;
				const pos: string[] = [];
				for (let i = 0; i < rest.length; i++) {
					const a = rest[i];
					if (a === "-b" || a === "-B" || a === "--orphan") { branchNew = true; i++; }
					else if (["-U", "--unified", "--conflict", "--inter-hunk-context", "--pathspec-from-file"].includes(a)) i++;
					else if (!a.startsWith("-")) pos.push(a);
				}
				if (!branchNew) {
					const only = pos.length === 1 ? normalizeCandidateTokenPath(pos[0]) : "";
					pArgs = pos.length >= 2 ? pos.slice(1) : only && (only.startsWith(".") || /\.[a-z0-9]{1,8}$/i.test(only) || Boolean(cwd && fs.existsSync(path.resolve(cwd, only)))) ? [only] : [];
				}
			}
			for (const a of pArgs) { const p = normalizeCandidateTokenPath(a); if (p) targets.push(gitDir && !path.isAbsolute(p) ? path.join(gitDir, p) : p); }
		}
		return targets;
	}
	if (PS_MUTATE.has(verb)) {
		const [paths, names, pos] = [[] as string[], [] as string[], [] as string[]];
		for (let i = 0; i < args.length; i++) {
			const a = args[i];
			if (!a.startsWith("-")) { const p = normalizeCandidateTokenPath(a); if (p) pos.push(p); continue; }
			const col = a.indexOf(":");
			const param = (col > 0 ? a.slice(0, col) : a).toLowerCase();
			const isName = param === "-name" || param === "-newname";
			if (!PS_PATH_PARAMS.has(param) && !isName && !PS_VAL_PARAMS.has(param)) continue;
			const p = normalizeCandidateTokenPath(col > 0 ? a.slice(col + 1) : i + 1 < args.length ? args[++i] : "");
			if (p) { if (PS_PATH_PARAMS.has(param)) paths.push(p); else if (isName) names.push(p); }
		}
		const isRen = verb === "rename-item" || verb === "rni";
		if (isRen) { if (!paths.length && pos.length) paths.push(pos.shift()!); if (!names.length && pos.length) names.push(pos.shift()!); }
		else if (PS_SINGLE_PATH.has(verb)) { if (!paths.length && pos.length) paths.push(pos[0]); }
		else paths.push(...pos);
		targets.push(...paths, ...names.map((n) => path.join(isRen ? path.dirname(paths[0] || ".") : paths[0] || ".", n)));
		return targets;
	}
	if (["node", "bun", "deno", "python", "python3", "py"].includes(verb)) {
		let code = "";
		for (let i = 0; i < args.length; i++) if ((args[i] === "-e" || args[i] === "--eval" || args[i] === "-c") && i + 1 < args.length) code += `\n${args[++i]}`;
		if (code && INLINE_WRITE_RE.test(code)) {
			for (const m of code.matchAll(/["'`]([^"'`\r\n]{2,200})["'`]/g)) {
				const p = normalizeCandidateTokenPath(m[1]);
				if (p && (/[\\/.]/.test(p) || Boolean(cwd && fs.existsSync(path.resolve(cwd, p))))) targets.push(p);
			}
		}
	}
	return targets;
}

function collectBashWriteTargets(command: string, cwd: string): { raw: string; abs: string }[] {
	const trimmed = String(command || "").trim();
	if (!trimmed) return [];
	const [results, seen, baseCwd] = [[] as { raw: string; abs: string }[], new Set<string>(), cwd || process.cwd()];
	const visited = new Set<string>([baseCwd]);
	analyzeShellCommand(trimmed).pipelines.forEach((cmdPipes, idx) => {
		for (const startDir of idx === 0 ? [baseCwd] : [...visited]) {
			let vcwd = startDir;
			for (const pipe of cmdPipes) for (const st of pipe.stages) {
				if (st.cd) { if (st.cd.dir) vcwd = resolveCand(st.cd.dir, vcwd); visited.add(vcwd); continue; }
				for (const raw of collectStageTargets(st.raw, st.tokens, st.verb, vcwd)) { const abs = resolveCand(raw, vcwd); if (!seen.has(abs)) { seen.add(abs); results.push({ raw, abs }); } }
			}
		}
	});
	return results;
}

export function detectProtectedPathBashWrite(command: string, cwd: string, opts?: { failClosedOnInvalidConfig?: boolean }, preTargets?: { raw: string; abs: string }[]): { protected: true; ruleId: string; relPath: string; configError?: string } | null {
	const checkOpts = { failClosedOnInvalidConfig: opts?.failClosedOnInvalidConfig ?? true };
	for (const t of preTargets ?? collectBashWriteTargets(command, cwd)) { const hit = isProtectedGateOrRiskPath(t.abs, cwd, checkOpts); if (hit?.protected) return hit; }
	return null;
}

export default function zeeWorkerGuard(pi: ExtensionAPI) {
	const feedback = createWorkerFeedback();
	pi.on("session_start", feedback.reset);
	pi.on("session_tree", feedback.reset);
	pi.on("session_compact", feedback.reset);
	pi.on("session_shutdown", feedback.reset);
	pi.on("tool_result", (event, ctx) => {
		if (process.env.ZEE_WORKER !== "1" || (event.toolName !== "read" && !writerRole(process.env.ZEE_ROLE))) return;
		if (event.toolName !== "edit" && event.toolName !== "write" && event.toolName !== "read") return;
		const hint = feedback.result(event, ctx);
		const raw = (event.input as { path?: unknown } | undefined)?.path;
		if (event.isError || typeof raw !== "string") return;
		const note = event.toolName === "read" ? hint : [afterWrite(ctx.cwd || process.cwd(), raw), hint].filter(Boolean).join("\n");
		if (!note) return;
		// 不用提示替换原文。保留用户明确请求的回读，以及原有结构化结果。
		return {
			content: [...event.content, { type: "text" as const, text: note }],
			...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
		};
	});

	pi.on("tool_call", (event, ctx) => {
		const [role, busRaw] = [String(process.env.ZEE_ROLE || "").trim().toLowerCase(), String(process.env.ZEE_BUS_DIR || "").trim()];
		const [rLabel, extraDirs] = [role || "worker", busRaw && path.isAbsolute(busRaw) && !isWithinDir(busRaw, ctx.cwd || process.cwd()) ? [busRaw] : []];
		const enforceGate = process.env.ZEE_WORKER === "1" && process.env.ZEE_ALLOW_GATE_BOOTSTRAP !== "1";

		if (isToolCallEventType("bash", event) || isToolCallEventType("powershell", event)) {
			const command = String((event.input as { command?: unknown } | undefined)?.command ?? "");
			const deny = checkProjectDenyCommands(command, ctx.cwd, { failClosedOnInvalidConfig: true });
			if (deny) return { block: true, reason: `[zee-worker:${rLabel}] ${deny}` };
			const dest = evaluateDestructiveCommand(command, ctx.cwd);
			if (dest) return { block: true, reason: `[zee-worker:${rLabel} 安全护栏] ${dest.reason}，子代理严禁自动执行。` };
			const writeTargets = enforceGate || WRITE_LOCKED_ROLES.has(role) ? collectBashWriteTargets(command, ctx.cwd) : [];
			if (enforceGate) {
				const hit = detectProtectedPathBashWrite(command, ctx.cwd, { failClosedOnInvalidConfig: true }, writeTargets);
				if (hit?.protected) return { block: true, reason: `[zee-worker:${rLabel} 门禁保护] 禁止子代理通过终端命令修改受保护门禁或高危路径 "${hit.relPath}" (${hit.ruleId})${hit.configError ? `（${hit.configError}）` : ""}。` };
			}
			if (WRITE_LOCKED_ROLES.has(role)) {
				const denied = writeTargets.find((t) => !isReadOnlyRoleWriteAllowed(t.abs, ctx.cwd, extraDirs));
				if (denied) return { block: true, reason: `[zee-worker:${role}] 只读/门禁角色禁止通过终端命令写入 "${denied.raw}"（仅允许写入 ~/.local/state/zee/runs/ 或 /tmp/zee-*）。` };
			}
		} else if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			const rawPath = String((event.input as { path?: unknown } | undefined)?.path ?? "");
			if (enforceGate) {
				const hit = isProtectedGateOrRiskPath(rawPath, ctx.cwd, { failClosedOnInvalidConfig: true });
				if (hit?.protected) return { block: true, reason: `[zee-worker:${rLabel} 门禁保护] 禁止子代理修改受保护门禁或高危路径 "${hit.relPath || rawPath}" (${hit.ruleId})${hit.configError ? `（${hit.configError}）` : ""}。` };
			}
			if (WRITE_LOCKED_ROLES.has(role)) {
				if (isToolCallEventType("edit", event)) return { block: true, reason: `[zee-worker:${role}] 只读/门禁角色禁止使用 edit 工具修改 "${rawPath}"。` };
				if (!isReadOnlyRoleWriteAllowed(rawPath, ctx.cwd, extraDirs)) return { block: true, reason: `[zee-worker:${role}] 只读/门禁角色禁止写入仓库路径 "${rawPath}"（仅允许写入 ~/.local/state/zee/runs/ 或 /tmp/zee-*）。` };
			}
			if (process.env.ZEE_WORKER === "1" && writerRole(role)) feedback.beforeWrite(event, ctx);
		}
		return undefined;
	});
}
