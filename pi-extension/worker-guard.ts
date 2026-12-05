/**
 * zee Worker Guard Extension (v5.4.0)
 *
 * 供 zee_subagent 启动的 Pi 子进程通过 `-ne -e worker-guard.ts` 挂载：
 * 1. 对所有角色执行项目 denyCommands（token 边界匹配）与跨平台破坏性命令拦截
 * 2. 对所有 ZEE_WORKER=1 子代理（含 coder/ui，除非 ZEE_ALLOW_GATE_BOOTSTRAP=1）物理封锁受保护门禁与 riskPaths 修改（覆盖 write/edit 及 bash/powershell 写入）
 * 3. 对只读/门禁角色（scout / architect / judge / verifier / reviewer）拦截 write/edit 与终端命令写入仓库源码
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type ExtensionAPI, isToolCallEventType } from "@earendil-works/pi-coding-agent";
import {
	checkProjectDenyCommands,
	evaluateDestructiveCommand,
	exeBasename,
	extractShellRedirectTargets,
	getAllNestedCommands,
	isProtectedGateOrRiskPath,
	isReadOnlyRoleWriteAllowed,
	isWithinDir,
	normalizeCandidateTokenPath,
	normalizeShellPath,
	parseCdCommand,
	riskPathsMayReachInside,
	splitShellSegments,
	stripLeadingEnvAssignments,
	tokenizeShell,
} from "./lib-bridge.ts";

const WRITE_LOCKED_ROLES = new Set(["scout", "architect", "judge", "verifier", "reviewer"]);
const READ_ONLY_PROGS = new Set([
	"cat", "bat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "ag", "ack",
	"fd", "ls", "dir", "tree", "stat", "file", "wc", "diff", "cmp", "sha256sum", "shasum",
	"md5", "md5sum", "jq", "yq", "cut", "uniq", "tr", "awk", "echo", "printf", "readlink",
	"realpath", "pwd", "which", "type", "test", "[", "true", "false",
]);
const DIRECT_MUTATE_PROGS = new Set([
	"tee", "rm", "unlink", "truncate", "touch", "chmod", "chown", "chgrp", "shred",
]);
const TWO_ARG_DEST_PROGS = new Set(["cp", "mv", "ln", "install"]);
// find 表达式里带一个参数的谓词（参数不是起始路径）
const FIND_VALUE_PREDICATES = new Set([
	"-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname",
	"-type", "-xtype", "-maxdepth", "-mindepth", "-newer", "-anewer", "-cnewer", "-perm", "-size", "-user", "-group",
	"-uid", "-gid", "-mtime", "-mmin", "-atime", "-amin", "-ctime", "-cmin", "-links", "-inum", "-samefile",
	"-printf", "-fstype", "-regextype", "-used",
]);
const FIND_LITERAL_NAME_PREDICATES = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename"]);
const FIND_EXEC_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_FILE_OUTPUT_ACTIONS = new Set(["-fprint", "-fprint0", "-fls", "-fprintf"]);

const FIND_WALK_LIMIT = 20000;
// 不进入这些目录：.git 不是工作区文件，node_modules 体量大且不放门禁文件
const FIND_SKIP_DIRS = new Set([".git", "node_modules"]);
const FIND_MATCH_PLACEHOLDER = "__zee_find_match__";
// -execdir 涉及的目录数超过这个值时不再逐个解析，按含 .agents 处理（门禁拦截）
const FIND_EXECDIR_LIMIT = 2000;
const SORT_VALUE_SHORT_OPTS = new Set(["o", "k", "t", "S", "T"]);

// POSIX 字符类在 JS 正则方括号里的写法
const FIND_POSIX_CLASSES: Record<string, string> = {
	alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", lower: "a-z", upper: "A-Z", space: "\\s", blank: " \\t",
	punct: "!-\\/:-@\\[-`{-~", xdigit: "0-9A-Fa-f", print: " -~", graph: "!-~", cntrl: "\\x00-\\x1f\\x7f", word: "\\w",
};

/** glob 方括号表达式 → JS 正则方括号；遇到无法确定含义的写法（未知字符类、[=x=]、[.x.]）返回 null */
function findBracketToRegExp(glob: string, start: number): { re: string; end: number } | null | undefined {
	let i = start + 1;
	let negate = false;
	if (glob[i] === "!" || glob[i] === "^") {
		negate = true;
		i += 1;
	}
	let body = "";
	let first = true;
	while (i < glob.length) {
		const c = glob[i];
		if (c === "]" && !first) return { re: `[${negate ? "^" : ""}${body}]`, end: i };
		first = false;
		if (c === "[" && (glob[i + 1] === ":" || glob[i + 1] === "=" || glob[i + 1] === ".")) {
			const kind = glob[i + 1];
			const close = glob.indexOf(`${kind}]`, i + 2);
			if (close < 0) return null;
			if (kind !== ":") return null;
			const cls = FIND_POSIX_CLASSES[glob.slice(i + 2, close)];
			if (!cls) return null;
			body += cls;
			i = close + 2;
			continue;
		}
		body += c === "\\" || c === "]" || c === "[" || c === "^" ? `\\${c}` : c;
		i += 1;
	}
	// 没有闭合的 ]：按字面量 [ 处理
	return undefined;
}

/** find 的 -name/-path 通配符 → 正则；返回 null 表示无法可靠翻译（调用方按"不过滤"处理，宁可多拦） */
function findGlobToRegExp(glob: string, matchSlash: boolean, ignoreCase: boolean): RegExp | null {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") re += matchSlash ? ".*" : "[^/]*";
		else if (c === "?") re += matchSlash ? "." : "[^/]";
		else if (c === "[") {
			const bracket = findBracketToRegExp(glob, i);
			if (bracket === null) return null;
			if (bracket === undefined) re += "\\[";
			else {
				re += bracket.re;
				i = bracket.end;
			}
		} else if (c === "\\" && i + 1 < glob.length) re += glob[++i].replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
		else re += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	}
	try {
		return new RegExp(`^${re}$`, ignoreCase ? "i" : "");
	} catch {
		return null;
	}
}

/**
 * find 会删改的磁盘条目：按起始目录遍历，按 -name/-iname/-path/-ipath 过滤（多个条件按"任一命中"放宽，
 * 遇到 -regex、!、-not、-o 时不过滤），条目过多时退化为整个起始目录下的 .agents 目录（按门禁保护拦截）
 */
function listFindMatches(
	startAbs: string,
	displayStart: string,
	filters: { re: RegExp; onPath: boolean }[],
	maxDepth: number,
	cwd: string,
): string[] {
	const out: string[] = [];
	let seenCount = 0;
	const queue: { abs: string; rel: string; depth: number }[] = [{ abs: startAbs, rel: displayStart, depth: 0 }];
	while (queue.length > 0) {
		const cur = queue.shift() as { abs: string; rel: string; depth: number };
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(cur.abs, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			seenCount += 1;
			if (seenCount > FIND_WALK_LIMIT) return [...out, path.join(startAbs, ".agents")];
			const abs = path.join(cur.abs, ent.name);
			const rel = `${cur.rel.replace(/\/+$/, "")}/${ent.name}`;
			const hit = filters.length === 0 || filters.some((f) => f.re.test(f.onPath ? rel : ent.name));
			if (hit) out.push(abs);
			if (!ent.isDirectory() || cur.depth + 1 >= maxDepth) continue;
			// node_modules、.git 只在 riskPaths 可能指向其内部时才进入，避免每次 find 都遍历依赖目录
			if (FIND_SKIP_DIRS.has(ent.name) && !riskPathsMayReachInside(abs, cwd)) continue;
			queue.push({ abs, rel, depth: cur.depth + 1 });
		}
	}
	return out;
}

/** find 会写入或删除的路径：-delete / -exec 写命令删改的命中条目、-exec 命令自身的写入目标、-fprint 等的输出文件 */
function collectFindWriteTargets(args: string[], cwd?: string): string[] {
	const targets: string[] = [];
	const starts: string[] = [];
	let i = 0;
	// 起始路径之前的全局选项：-H、-L、-P、-O<级别>、-D <调试项>
	while (i < args.length && /^-(?:[HLP]+|O\d*|D)$/.test(args[i])) i += args[i] === "-D" ? 2 : 1;
	while (i < args.length && !args[i].startsWith("-") && args[i] !== "(" && args[i] !== "!") {
		const p = normalizeCandidateTokenPath(args[i]);
		if (p) starts.push(p);
		i += 1;
	}
	if (starts.length === 0) starts.push(".");
	const baseCwd = cwd || process.cwd();
	const filters: { re: RegExp; onPath: boolean }[] = [];
	let filterUnreliable = false;
	let maxDepth = Number.POSITIVE_INFINITY;
	let mutates = false;
	// -execdir/-okdir 的命令在每个命中条目所在目录执行，相对路径要按这些目录解析
	const execDirCommands: string[] = [];
	for (; i < args.length; i++) {
		const a = args[i];
		if (a === "-delete") { mutates = true; continue; }
		if (a === "!" || a === "-not" || a === "-o" || a === "-or" || a === "-regex" || a === "-iregex") filterUnreliable = true;
		if (FIND_FILE_OUTPUT_ACTIONS.has(a)) {
			const out = normalizeCandidateTokenPath(args[i + 1] || "");
			if (out) targets.push(out);
			i += a === "-fprintf" ? 2 : 1;
			continue;
		}
		if (FIND_EXEC_ACTIONS.has(a)) {
			let j = i + 1;
			const execTokens: string[] = [];
			while (j < args.length && args[j] !== ";" && args[j] !== "+") execTokens.push(args[j++]);
			const execVerb = exeBasename(stripLeadingEnvAssignments(execTokens)[0] || "");
			// 只读命令（grep、cat 等）不算删改命中项；其余命令（rm、mv、sh -c 等）一律按会删改处理
			if (execVerb && !READ_ONLY_PROGS.has(execVerb)) mutates = true;
			// -exec 命令自身的写入目标（如 -exec cp src/a.ts .agents/zee.project.json）：{} 换成占位路径后按普通命令解析
			const execCommand = execTokens
				.map((t) => (t === "{}" ? FIND_MATCH_PLACEHOLDER : `'${t.replace(/'/g, "'\\''")}'`))
				.join(" ");
			// 只读命令（grep 等）在命中目录里执行也不会写文件，不需要按目录展开
			if (a === "-execdir" || a === "-okdir") {
				if (execVerb && !READ_ONLY_PROGS.has(execVerb)) execDirCommands.push(execCommand);
			}
			else {
				for (const t of collectBashWriteTargets(execCommand, baseCwd)) {
					if (!t.abs.includes(FIND_MATCH_PLACEHOLDER)) targets.push(t.abs);
				}
			}
			i = j;
			continue;
		}
		if (a === "-maxdepth") {
			const n = Number(args[i + 1]);
			if (Number.isInteger(n) && n >= 0) maxDepth = n;
			i += 1;
			continue;
		}
		if (FIND_VALUE_PREDICATES.has(a)) {
			const value = args[i + 1] || "";
			if (FIND_LITERAL_NAME_PREDICATES.has(a) && value) {
				const onPath = !(a === "-name" || a === "-iname");
				const re = findGlobToRegExp(value, onPath, a.startsWith("-i"));
				if (re) filters.push({ re, onPath });
				else filterUnreliable = true;
			}
			i += 1;
		}
	}
	if (!mutates && execDirCommands.length === 0) return targets;
	const matches: string[] = [];
	for (const start of starts) {
		const startAbs = resolveCandidatePath(start, baseCwd);
		matches.push(startAbs);
		if (maxDepth === 0) continue;
		matches.push(...listFindMatches(startAbs, start, filterUnreliable ? [] : filters, maxDepth, baseCwd));
	}
	if (mutates) targets.push(...matches);
	if (execDirCommands.length > 0) {
		const dirs = [...new Set(matches.map((m) => path.dirname(m)))];
		if (dirs.length > FIND_EXECDIR_LIMIT) return [...targets, ...starts.map((s) => path.join(resolveCandidatePath(s, baseCwd), ".agents"))];
		for (const dir of dirs) {
			for (const execCommand of execDirCommands) {
				for (const t of collectBashWriteTargets(execCommand, dir)) {
					if (!t.abs.includes(FIND_MATCH_PLACEHOLDER)) targets.push(t.abs);
				}
			}
		}
	}
	return targets;
}

/** sort -o FILE / -oFILE / --output=FILE / --output FILE 的输出文件 */
function collectSortWriteTargets(args: string[]): string[] {
	const targets: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--") break;
		let out = "";
		if (a === "--output" && i + 1 < args.length) out = args[++i];
		else if (a.startsWith("--output=")) out = a.slice("--output=".length);
		else if (/^-[^-]/.test(a)) {
			// 短选项可以合写（-so FILE、-rofile）；-k、-t、-S、-T 带参数，参数之后的字符不再是选项
			for (let j = 1; j < a.length; j++) {
				const c = a[j];
				if (!SORT_VALUE_SHORT_OPTS.has(c)) continue;
				let value = a.slice(j + 1);
				if (!value && i + 1 < args.length) value = args[++i];
				if (c === "o") out = value;
				break;
			}
		}
		const p = normalizeCandidateTokenPath(out);
		if (p) targets.push(p);
	}
	return targets;
}
const PS_MUTATE_PROGS = new Set([
	"set-content", "add-content", "out-file", "sc", "ac", "remove-item", "ri", "move-item", "mi", "copy-item", "cpi", "clear-content", "clc",
	"new-item", "ni", "rename-item", "rni", "tee-object", "export-csv", "epcsv", "export-clixml",
]);
// 第一个位置参数是路径、第二个位置参数是 -Value / -Encoding 等的 cmdlet
const PS_SINGLE_PATH_PROGS = new Set([
	"set-content", "sc", "add-content", "ac", "out-file", "clear-content", "clc", "new-item", "ni",
	"tee-object", "export-csv", "epcsv", "export-clixml",
]);
const PS_PATH_PARAMS = new Set(["-path", "-literalpath", "-lp", "-pspath", "-filepath", "-destination"]);
const PS_VALUE_PARAMS = new Set([
	"-value", "-itemtype", "-type", "-encoding", "-filter", "-include", "-exclude", "-inputobject", "-width",
	"-delimiter", "-stream", "-credential", "-variable", "-erroraction", "-ea", "-warningaction", "-wa",
	"-outvariable", "-ov", "-errorvariable", "-ev",
]);
const INLINE_WRITE_RE =
	/\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|rmSync|unlinkSync|unlink|renameSync|rename|truncateSync|truncate|write_text|write_bytes|os\.remove|os\.unlink|shutil\.(?:copy|move|rmtree)|Path\([^)]+\)\.unlink)\b|\bopen\s*\([^)]*['"][^'"]*[wax+][^'"]*['"]/i;

function collectCandidateWriteTargetsFromSegment(segment: string, cwd?: string): string[] {
	const targets: string[] = [...extractShellRedirectTargets(segment)];
	// 与删除检测共用同一套前缀剥离：VAR=、env、sudo、command、exec、nohup、time、nice、timeout
	const tokens = stripLeadingEnvAssignments(tokenizeShell(segment));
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
			for (const src of positionals) {
				targets.push(path.join(targetDir, path.basename(src)));
				// mv -t 同样会移走源路径
				if (verb === "mv") targets.push(src);
			}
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

	if (verb === "find") {
		targets.push(...collectFindWriteTargets(cleanArgs, cwd));
		return targets;
	}

	if (verb === "sort") {
		targets.push(...collectSortWriteTargets(cleanArgs));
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
		let gitDir = "";
		while (subIdx < cleanArgs.length && cleanArgs[subIdx].startsWith("-")) {
			const opt = cleanArgs[subIdx];
			if (opt === "-C" && subIdx + 1 < cleanArgs.length) {
				// 多个 -C 依次叠加；路径参数相对最终目录解析
				const dir = normalizeCandidateTokenPath(cleanArgs[subIdx + 1]);
				if (dir) gitDir = gitDir && !path.isAbsolute(dir) ? path.join(gitDir, dir) : dir;
				subIdx += 2;
			} else if (["-c", "--git-dir", "--work-tree", "--namespace"].includes(opt) && subIdx + 1 < cleanArgs.length) subIdx += 2;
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
				if (p) targets.push(gitDir && !path.isAbsolute(p) ? path.join(gitDir, p) : p);
			}
		}
		return targets;
	}

	if (PS_MUTATE_PROGS.has(verb)) {
		const paths: string[] = [];
		const names: string[] = [];
		const positionals: string[] = [];
		for (let i = 0; i < cleanArgs.length; i++) {
			const a = cleanArgs[i];
			if (!a.startsWith("-")) {
				const p = normalizeCandidateTokenPath(a);
				if (p) positionals.push(p);
				continue;
			}
			// PowerShell 参数可写成 -Path:value
			const colon = a.indexOf(":");
			const param = (colon > 0 ? a.slice(0, colon) : a).toLowerCase();
			const isName = param === "-name" || param === "-newname";
			if (!PS_PATH_PARAMS.has(param) && !isName && !PS_VALUE_PARAMS.has(param)) continue;
			let value = colon > 0 ? a.slice(colon + 1) : "";
			if (colon <= 0 && i + 1 < cleanArgs.length) {
				value = cleanArgs[i + 1];
				i += 1;
			}
			const p = normalizeCandidateTokenPath(value);
			if (!p) continue;
			if (PS_PATH_PARAMS.has(param)) paths.push(p);
			else if (isName) names.push(p);
		}
		const isRename = verb === "rename-item" || verb === "rni";
		if (isRename) {
			const rest = [...positionals];
			if (paths.length === 0 && rest.length > 0) paths.push(rest.shift() || "");
			if (names.length === 0 && rest.length > 0) names.push(rest.shift() || "");
		} else if (PS_SINGLE_PATH_PROGS.has(verb)) {
			if (paths.length === 0 && positionals.length > 0) paths.push(positionals[0]);
		} else {
			paths.push(...positionals);
		}
		targets.push(...paths);
		for (const name of names) {
			// New-Item -Name 建在 -Path 目录下；Rename-Item -NewName 与原路径同目录
			targets.push(path.join(isRename ? path.dirname(paths[0] || ".") : paths[0] || ".", name));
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
				// 只取像路径的字符串（含分隔符或点、或磁盘上已存在），避免把模块名、编码名当成写入目标
				if (p && (/[\\/.]/.test(p) || Boolean(cwd && fs.existsSync(path.resolve(cwd, p))))) targets.push(p);
			}
		}
		return targets;
	}

	return targets;
}

function expandLeadingEnvVar(raw: string): string {
	const m = raw.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/);
	if (!m) return raw;
	const name = m[1] || m[2];
	// $PWD / $HOME 交给 normalizeShellPath 按虚拟工作目录处理
	if (name === "PWD" || name === "HOME") return raw;
	const value = process.env[name];
	return value ? value + raw.slice(m[0].length) : raw;
}

function resolveCandidatePath(raw: string, cwd: string): string {
	return normalizeShellPath(expandLeadingEnvVar(raw), cwd);
}

/** 终端命令会写入的路径；相对路径按 cd / pushd / Set-Location 之后的目录解析为绝对路径 */
function collectBashWriteTargets(command: string, cwd: string): { raw: string; abs: string }[] {
	const trimmed = String(command || "").trim();
	if (!trimmed) return [];
	const results: { raw: string; abs: string }[] = [];
	const seen = new Set<string>();
	const baseCwd = cwd || process.cwd();
	// 外层命令里 cd 到过的全部目录。嵌套命令（bash -c、$(...)、eval、heredoc）可能在其中任一目录执行，
	// 所以嵌套命令的相对路径按每个候选目录各解析一遍（宁可多拦，不可漏拦）
	const visitedDirs = new Set<string>([baseCwd]);
	// getAllNestedCommands 会展开喂给 shell 的 heredoc 正文，其余 heredoc 正文按数据丢弃；第一项是最外层命令
	getAllNestedCommands(trimmed, 5).forEach((cmd, idx) => {
		const startDirs = idx === 0 ? [baseCwd] : [...visitedDirs];
		for (const startDir of startDirs) {
			let virtualCwd = startDir;
			for (const seg of splitShellSegments(cmd)) {
				const cd = parseCdCommand(stripLeadingEnvAssignments(tokenizeShell(seg)));
				if (cd) {
					if (cd.dir) virtualCwd = resolveCandidatePath(cd.dir, virtualCwd);
					visitedDirs.add(virtualCwd);
					continue;
				}
				for (const raw of collectCandidateWriteTargetsFromSegment(seg, virtualCwd)) {
					const abs = resolveCandidatePath(raw, virtualCwd);
					if (seen.has(abs)) continue;
					seen.add(abs);
					results.push({ raw, abs });
				}
			}
		}
	});
	return results;
}

export function detectProtectedPathBashWrite(
	command: string,
	cwd: string,
	opts?: { failClosedOnInvalidConfig?: boolean },
): { protected: true; ruleId: string; relPath: string; configError?: string } | null {
	const checkOpts = { failClosedOnInvalidConfig: opts?.failClosedOnInvalidConfig ?? true };
	for (const target of collectBashWriteTargets(command, cwd)) {
		const hit = isProtectedGateOrRiskPath(target.abs, cwd, checkOpts);
		if (hit?.protected) return hit;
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
			const denyReason = checkProjectDenyCommands(command, ctx.cwd, { failClosedOnInvalidConfig: true });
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
				const protectedBashHit = detectProtectedPathBashWrite(command, ctx.cwd, { failClosedOnInvalidConfig: true });
				if (protectedBashHit?.protected) {
					const extra = protectedBashHit.configError ? `（${protectedBashHit.configError}）` : "";
					return {
						block: true,
						reason: `[zee-worker:${role || "worker"} 门禁保护] 禁止子代理通过终端命令修改受保护门禁或高危路径 "${protectedBashHit.relPath}" (${protectedBashHit.ruleId})${extra}。`,
					};
				}
			}
			if (WRITE_LOCKED_ROLES.has(role)) {
				// 只读/门禁角色的终端写入与 write 工具同一规则
				const denied = collectBashWriteTargets(command, ctx.cwd).find(
					(t) => !isReadOnlyRoleWriteAllowed(t.abs, ctx.cwd, extraAllowedDirs),
				);
				if (denied) {
					return {
						block: true,
						reason: `[zee-worker:${role}] 只读/门禁角色禁止通过终端命令写入 "${denied.raw}"（仅允许写入 ~/.local/state/zee/runs/ 或 /tmp/zee-*）。`,
					};
				}
			}
			return undefined;
		}

		if (isToolCallEventType("write", event) || isToolCallEventType("edit", event)) {
			const rawPath = String((event.input as { path?: unknown } | undefined)?.path ?? "");
			if (process.env.ZEE_WORKER === "1" && process.env.ZEE_ALLOW_GATE_BOOTSTRAP !== "1") {
				const protectedHit = isProtectedGateOrRiskPath(rawPath, ctx.cwd, { failClosedOnInvalidConfig: true });
				if (protectedHit?.protected) {
					const extra = protectedHit.configError ? `（${protectedHit.configError}）` : "";
					return {
						block: true,
						reason: `[zee-worker:${role || "worker"} 门禁保护] 禁止子代理修改受保护门禁或高危路径 "${protectedHit.relPath || rawPath}" (${protectedHit.ruleId})${extra}。`,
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
