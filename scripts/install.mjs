#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [GITHUB_HTTPS, PI_GIT_SOURCE] = ["https://github.com/zee820232/zee", "git:github.com/zee820232/zee"];
export const SKILL_NAMES = ["zee", "zee-plan", "zee-help", "zee-restate", "zee-why", "zee-catchup", "zee-verify", "zee-review", "zee-interrogate", "zee-arena", "zee-prove", "zee-night", "zee-retro", "zee-automate", "zee-reframe", "zee-unslop", "zee-setup"];

const getHome = () => process.env.HOME || process.env.USERPROFILE || os.homedir();
let [logOut, logErr] = [(s) => console.log(s), (s) => console.error(s)];

export const isEphemeralSource = (forceRemote, repoRoot = REPO_ROOT) =>
  Boolean(forceRemote || repoRoot.includes(`${path.sep}_npx${path.sep}`) || repoRoot.includes(`${path.sep}node_modules${path.sep}`) || (!fs.existsSync(path.join(repoRoot, "skills", "zee", "SKILL.md")) && !fs.existsSync(path.join(repoRoot, ".git"))));

const winBinCache = new Map();
export function resolveWindowsBinary(bin) {
  if (path.isAbsolute(bin) && fs.existsSync(bin)) return bin;
  const pathEnv = String(process.env.PATH || process.env.Path || "");
  const cacheKey = `${pathEnv}\0${bin}`;
  if (winBinCache.has(cacheKey)) return winBinCache.get(cacheKey);
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  let fallback = null;
  for (const ext of /\.[a-z0-9]+$/i.test(bin) ? [""] : [".exe", ".com", ".cmd", ".bat", ""]) for (const dir of dirs) {
    const full = path.join(dir, `${bin}${ext}`);
    try { if (fs.statSync(full).isFile()) { if (/\.(?:exe|com)$/i.test(full)) { winBinCache.set(cacheKey, full); return full; } fallback ??= full; } } catch {}
  }
  winBinCache.set(cacheKey, fallback);
  return fallback;
}

function hasBinary(bin) {
  if (process.platform === "win32") return Boolean(resolveWindowsBinary(bin));
  if (path.isAbsolute(bin)) return fs.existsSync(bin);
  return String(process.env.PATH || "").split(path.delimiter).filter(Boolean).some((dir) => { try { const full = path.join(dir, bin); fs.accessSync(full, fs.constants.X_OK); return fs.statSync(full).isFile(); } catch { return false; } });
}

export function buildWinCmdInvocation(resolvedBin, args) {
  const extraEnv = { ZEE_CMD_BIN: String(resolvedBin) };
  const tokens = args.map((a, i) => { const k = `ZEE_CMD_ARG_${i}`; extraEnv[k] = String(a ?? ""); return `"!${k}!"`; });
  return { comspec: process.env.ComSpec || "cmd.exe", cmdArgs: ["/d", "/v:on", "/s", "/c", `"${['"!ZEE_CMD_BIN!"', ...tokens].join(" ")}"`], extraEnv };
}

const [SKILL_SET, realCache] = [new Set(SKILL_NAMES), new Map()];
const fastReal = (p) => { if (realCache.has(p)) return realCache.get(p); const r = fs.realpathSync(p); realCache.set(p, r); return r; };
const listZeeEntries = (rootDir) => { try { return fs.readdirSync(rootDir, { withFileTypes: true }).filter((e) => SKILL_SET.has(e.name)); } catch { return []; } };
export const findDuplicateSkillDirs = (rootDir, repoRoot = REPO_ROOT) => listZeeEntries(rootDir).map((e) => path.join(rootDir, e.name)).filter((cand) => {
  try { return fastReal(cand) !== fastReal(path.join(repoRoot, "skills", path.basename(cand))); } catch { return true; }
});

export const findDanglingZeeSymlinks = (rootDir) => listZeeEntries(rootDir).filter((e) => e.isSymbolicLink()).map((e) => path.join(rootDir, e.name)).filter((cand) => !fs.existsSync(cand));

export function cleanDanglingZeeSymlinks(roots, dryRun = false) {
  const dangling = roots.flatMap(findDanglingZeeSymlinks);
  for (const d of dangling) if (dryRun) logOut(`[dry-run] 将清理失效软链: ${d}`); else fs.rmSync(d, { recursive: true, force: true });
  return dangling;
}

export const getCrossHostSkillRoots = (homeDir = getHome()) => [".agents", ".claude", ".codex"].map((d) => path.join(homeDir, d, "skills"));

export function cleanDups(roots, dryRun, repoRoot = REPO_ROOT) {
  const dups = roots.flatMap((r) => findDuplicateSkillDirs(r, repoRoot));
  for (const d of dups) if (dryRun) logOut(`[dry-run] 将删除旧副本: ${d}`); else fs.rmSync(d, { recursive: true, force: true });
  return dups;
}

export function runCrossPlatformCmd(cmd, args, dryRun = false) {
  const display = [cmd, ...args].map((a) => (/\s/.test(String(a)) ? `"${a}"` : String(a))).join(" ");
  if (dryRun) { logOut(`[dry-run] 将执行: ${display}`); return; }
  logOut(`▶ 执行: ${display}`);
  if (process.platform !== "win32" || path.isAbsolute(cmd)) { execFileSync(cmd, args, { stdio: "inherit", shell: false }); return; }
  const resolved = resolveWindowsBinary(cmd);
  if (!resolved) throw new Error(`未找到可执行命令：${cmd}`);
  if (/\.(?:exe|com)$/i.test(resolved)) { execFileSync(resolved, args, { stdio: "inherit", shell: false }); return; }
  const { comspec, cmdArgs, extraEnv } = buildWinCmdInvocation(resolved, args);
  const res = spawnSync(comspec, cmdArgs, { stdio: "inherit", windowsVerbatimArguments: true, env: { ...process.env, ...extraEnv } });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`命令退出码 ${res.status}：${display}`);
}

function warnSharedSkills(dryRun, cleanShared, home) {
  const sharedRoot = path.join(home, ".agents", "skills");
  const dangling = new Set(cleanDanglingZeeSymlinks(getCrossHostSkillRoots(home), dryRun));
  const dups = findDuplicateSkillDirs(sharedRoot).filter((d) => !dangling.has(d));
  if (!dups.length) return;
  if (cleanShared) dups.forEach((d) => (dryRun ? logOut(`[dry-run] 将删除旧副本: ${d}`) : fs.rmSync(d, { recursive: true, force: true })));
  else logOut(`ℹ 保留跨宿主共享目录 ${sharedRoot} 中的 ${dups.length} 项技能（供 Codex/Claude Code/T3 共存；如需清理请附加 --clean-shared-skills）。`);
}

const TARGET_META = {
  pi: {
    banner: "\n=== 安装目标：Pi 个人主厨自动驾驶扩展包（17 技能 + /zee-mode 默认 auto + /zee-hud + 写保护锁 + zee_subagent） ===",
    bin: "pi", miss: `未检测到 pi 命令。请手动执行：pi install ${PI_GIT_SOURCE}`, dupSub: [".pi", "agent", "skills"],
    done: "✅ Pi 安装完成！装完即默认开启 auto 自动驾驶（随时可 /zee-mode off）。",
    exec: (dry, remote) => runCrossPlatformCmd("pi", ["install", remote ? PI_GIT_SOURCE : REPO_ROOT], dry),
  },
  agy: {
    banner: "\n=== 安装目标：Google Antigravity (agy) 插件（含 rules/AGENTS.md 自动唤醒 + Stop 守夜） ===",
    bin: "agy", miss: `未检测到 agy 命令。请手动执行：agy plugin install ${GITHUB_HTTPS}`, dupSub: [".gemini", "config", "skills"],
    done: "✅ Google Antigravity 安装完成！直接用自然语言提工程需求即可自动驾驶，或显式调用 /zee*。",
    exec: (dry, remote) => { if (!remote) runCrossPlatformCmd("agy", ["plugin", "validate", "--strict", REPO_ROOT], dry); runCrossPlatformCmd("agy", ["plugin", "install", remote ? GITHUB_HTTPS : REPO_ROOT], dry); },
  },
  skills: {
    banner: "\n=== 安装目标：通用 Agent Skills（Claude Code / Codex / T3 Code / Cursor） ===",
    bin: "npx", miss: `未检测到 npx 命令。请安装 Node.js 后执行：npx --yes skills add ${GITHUB_HTTPS} -g -s * -y`,
    done: "✅ 通用 Agent Skills 全局安装完成！零配置单兵开箱可用。",
    exec: (dry, remote) => runCrossPlatformCmd("npx", ["--yes", "skills", "add", remote ? GITHUB_HTTPS : REPO_ROOT, "-g", "-s", "*", "-y"], dry),
  },
};

function installTarget(kind, dryRun, useRemote, cleanShared) {
  const [home, spec] = [getHome(), TARGET_META[kind]];
  logOut(spec.banner);
  if (!hasBinary(spec.bin)) { logErr(spec.miss); return false; }
  if (spec.dupSub) { cleanDups([path.join(home, ...spec.dupSub)], dryRun); warnSharedSkills(dryRun, cleanShared, home); }
  else cleanDanglingZeeSymlinks(getCrossHostSkillRoots(home), dryRun);
  spec.exec(dryRun, useRemote);
  logOut(spec.done);
  return true;
}

const HELP_TEXT = `zee v5.4.0 个人主厨自动驾驶工作流安装器\n\n用法：\n  node scripts/install.mjs --target <auto|pi|agy|skills|both|all> [--dry-run] [--remote] [--doctor] [--clean-shared-skills]`;
const TARGET_LISTS = { pi: ["pi"], agy: ["agy"], skills: ["skills"], both: ["pi", "agy"], all: ["pi", "agy", "skills"] };

export async function runInstall(argv = process.argv.slice(2), io = {}) {
  realCache.clear();
  const [stdout, stderr, prevOut, prevErr] = [[], [], logOut, logErr];
  if (io.capture) { logOut = (s) => stdout.push(String(s)); logErr = (s) => stderr.push(String(s)); }
  const savedEnv = io.env ? { ...process.env } : null;
  if (io.env) Object.assign(process.env, io.env);
  const done = (code) => ({ code, stdout: stdout.join("\n"), stderr: stderr.join("\n") });
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { target: { type: "string", short: "t" }, "dry-run": { type: "boolean", default: false }, remote: { type: "boolean", default: false }, doctor: { type: "boolean", default: false }, "clean-shared-skills": { type: "boolean", default: false }, help: { type: "boolean", short: "h", default: false } } });
    } catch (err) { logErr(`参数错误：${err.message}`); logOut(HELP_TEXT); return done(1); }
    const v = parsed.values;
    if (v.help) { logOut(HELP_TEXT); return done(0); }
    const [dry, clean, remote] = [Boolean(v["dry-run"]), Boolean(v["clean-shared-skills"]), isEphemeralSource(Boolean(v.remote))];
    let target = String(v.target || "").trim().toLowerCase();
    const runDoc = () => runCrossPlatformCmd(process.execPath, [path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs"), "doctor"], dry);

    if (v.doctor && !target) { runDoc(); return done(0); }
    if (!target) {
      if (!process.stdin.isTTY || io.capture) { logErr("非交互环境下必须指定 --target <auto|pi|agy|skills|both|all>（推荐使用 --target auto）"); return done(1); }
      logOut("1) 自动全装 (auto，推荐)  2) Pi  3) Antigravity (agy)  4) 通用 Skills  5) Pi + AGY  6) 全部 (all)  0) 取消\n");
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ch = (await rl.question("请选择 [1/2/3/4/5/6/0]: ")).trim();
      rl.close();
      target = ({ "1": "auto", "2": "pi", "3": "agy", "4": "skills", "5": "both", "6": "all", "0": "cancel" })[ch] || "";
      if (target === "cancel") return done(0);
    }
    let code = 0;
    if (target === "auto") {
      const det = ["pi", "agy", "skills"].filter((k) => hasBinary(TARGET_META[k].bin));
      if (!det.length) { logErr("未检测到 pi、agy 或 npx。"); code = 1; }
      else { logOut(`🔍 自动探测到可用目标：${det.join(", ")}`); for (const k of det) if (!installTarget(k, dry, remote, clean)) code = 1; }
    } else if (TARGET_LISTS[target]) {
      for (const k of TARGET_LISTS[target]) if (!installTarget(k, dry, remote, clean)) code = 1;
    } else { logErr(`未知安装目标 "${target}"，可选：auto | pi | agy | skills | both | all`); code = 1; }
    if (v.doctor && code === 0) runDoc();
    return done(code);
  } finally {
    logOut = prevOut; logErr = prevErr;
    if (savedEnv) { for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]; Object.assign(process.env, savedEnv); }
  }
}

const canon = (p) => { try { const r = (fs.realpathSync.native || fs.realpathSync)(p); return process.platform === "win32" ? r.toLowerCase() : r; } catch { const a = path.resolve(p); return process.platform === "win32" ? a.toLowerCase() : a; } };
if (process.argv[1] && canon(process.argv[1]) === canon(fileURLToPath(import.meta.url))) {
  runInstall().then(({ code }) => { if (code) process.exit(code); }).catch((e) => { console.error("安装失败：", e.message || e); process.exit(1); });
}
