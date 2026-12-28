#!/usr/bin/env node
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const origEmit = process.emitWarning;
process.emitWarning = (w, ...r) => (r[0] === "ExperimentalWarning" || w?.name === "ExperimentalWarning" ? undefined : origEmit.call(process, w, ...r));
try { module.enableCompileCache?.(path.join(os.tmpdir(), "zee-v8-compile-cache")); } catch {}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const [ZEE_TOOL, TMP_PREFIX] = [path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs"), "zee-verifyctl-"];

function collectSourceFiles(dirs, exts) {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== ".git" && ent.name !== "node_modules") walk(full);
      else if (ent.isFile() && exts.some((ext) => ent.name.endsWith(ext))) out.push(full);
    }
  };
  for (const d of dirs) walk(path.join(REPO_ROOT, d));
  return out.sort();
}

function runSyntaxChecks() {
  const [files, failures, started] = [collectSourceFiles(["scripts", "skills", "pi-extension", ".agents"], [".mjs", ".ts"]), [], Date.now()];
  for (const file of files) {
    try {
      const code = fs.readFileSync(file, "utf8").replace(/^#![^\r\n]*/, "");
      if (module.stripTypeScriptTypes(code, { mode: "strip" }) !== code && file.endsWith(".mjs")) failures.push(`${path.relative(REPO_ROOT, file)}: .mjs 文件不允许包含 TypeScript 类型语法`);
    } catch (e) { failures.push(`${path.relative(REPO_ROOT, file)}: ${e.message}`); }
  }
  return { name: "syntax-typecheck", ok: !failures.length, checkedFiles: files.length, durationMs: Date.now() - started, ...(failures.length ? { errors: failures } : {}) };
}

if (!isMainThread) {
  if (workerData?.aux) {
    const syntaxCheck = runSyntaxChecks();
    const [{ runSelfCheck }, { run: runZeeTool }, { runInstall }] = await Promise.all([import("../tests/eval/blind-eval.mjs"), import("../skills/zee/scripts/zee-tool.mjs"), import("../scripts/install.mjs")]);
    const [evalRes, docRes, instRes, smokeRes] = await Promise.all([
      runStep("eval-calibration", () => { runSelfCheck({ quiet: true }); }),
      runStep("zee-doctor", async () => { const r = await runZeeTool(["doctor", "--repo", REPO_ROOT]); if (r.code !== 0) throw new Error(r.stderr || r.stdout); }),
      runStep("install-dry-run", async () => { const r = await runInstall(["--target", "skills", "--dry-run"], { capture: true }); if (r.code !== 0) throw new Error(r.stderr || r.stdout); }),
      runEndToEndBusSmoke(runZeeTool),
    ]);
    parentPort.postMessage([syntaxCheck, evalRes, docRes, instRes, smokeRes]);
    process.exit(0);
  }
  await import(workerData.zeeFlatFile);
  await new Promise(() => {});
}

async function runStep(name, fn) {
  const started = Date.now();
  try {
    const result = await fn();
    return { name, ok: true, exitCode: 0, ...result, durationMs: Date.now() - started };
  }
  catch (e) { return { name, ok: false, exitCode: 1, durationMs: Date.now() - started, stderr: String(e?.message || e).slice(0, 600) }; }
}

async function runEndToEndBusSmoke(runZeeTool) {
  const [started, tmpRepo, runsDir] = [Date.now(), fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX)), fs.mkdtempSync(path.join(os.tmpdir(), TMP_PREFIX))];
  const smokeEnv = { ...process.env, ZEE_RUNS_ROOT: runsDir };
  let sandboxDir = "";
  try {
    const step = async (args) => {
      const r = await runZeeTool(args, { env: smokeEnv });
      if (r.code !== 0) throw new Error(`${args[0]} failed (${r.code}): ${r.stderr || r.stdout}`);
      return JSON.parse(r.stdout);
    };
    const { busDir } = await step(["init-run", tmpRepo, "verify-smoke", "--ensure-git"]);
    await step(["update-state", busDir, "--status", "running", "--unit-upsert", JSON.stringify({ id: "U1", status: "done" })]);
    await step(["log-decision", busDir, "--unit", "U1", "--phase", "verify", "--decision", "smoke-ok", "--why", "e2e", "--result", "pass"]);
    await step(["finding", "add", "--repo", tmpRepo, "--pattern", "smoke-pat", "--summary", "sample"]);
    const rec = await step(["recall", "--repo", tmpRepo, "--topic", "smoke"]);
    if (!rec.capsule?.decisions?.length || !rec.capsule?.openFindings?.length) throw new Error("recall 未命中刚写入的决策或园艺项");
    await step(["finding", "resolve", "--repo", tmpRepo, "--pattern", "smoke-pat", "--note", "cleaned"]);
    sandboxDir = (await step(["sandbox-export", "--repo", tmpRepo, "--working-tree", "--prefix", "verify"])).sandboxDir;
    if ((await step(["gate-tamper-diff", "--repo", tmpRepo, "--working-tree"])).requiresCountersign !== false) throw new Error("干净冒烟仓库不应触发 requiresCountersign");
    await step(["sandbox-clean", sandboxDir]);
    sandboxDir = "";
    return { name: "e2e-bus-smoke", ok: true, durationMs: Date.now() - started };
  } catch (err) { return { name: "e2e-bus-smoke", ok: false, durationMs: Date.now() - started, error: err.message }; }
  finally {
    if (sandboxDir && fs.existsSync(sandboxDir)) fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(runsDir, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

const [, , sub = "run", ...rest] = process.argv;
const asJson = rest.includes("--json");
if (sub === "doctor") {
  const checks = [
    { name: "node-runtime", ok: Number(process.versions.node.split(".")[0]) >= 20, version: process.version },
    { name: "zee-tool-exists", ok: fs.existsSync(ZEE_TOOL) },
    { name: "feature-map-exists", ok: fs.existsSync(path.join(REPO_ROOT, ".agents", "verify-features", "README.md")) },
    runSyntaxChecks(),
  ];
  const ok = checks.every((c) => c.ok);
  console.log(asJson ? JSON.stringify({ ok, mode: "doctor", repoRoot: REPO_ROOT, checks, cleanupPid: null }, null, 2) : `verify-ctl doctor: ${ok ? "PASS" : "FAIL"} (${checks.filter((c) => c.ok).length}/${checks.length})`);
  process.exit(ok ? 0 : 1);
}
if (sub === "cleanup") {
  let removed = 0;
  for (const n of fs.readdirSync(os.tmpdir())) if (n.startsWith(TMP_PREFIX)) { try { fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true }); removed++; } catch {} }
  console.log(asJson ? JSON.stringify({ ok: true, mode: "cleanup", removedTempDirs: removed, evidencePreserved: true }, null, 2) : `verify-ctl cleanup: removed ${removed} temp dirs (evidence preserved)`);
  process.exit(0);
}
if (sub !== "run" && sub !== "launch") { console.error("用法：node .agents/verify-ctl.mjs <doctor|run|cleanup> [--json]"); process.exit(1); }

const auxNames = ["syntax-typecheck", "eval-calibration", "zee-doctor", "install-dry-run", "e2e-bus-smoke"];
const spawnWorker = (workerData, label) => new Promise((resolve) => {
  const w = new Worker(new URL(import.meta.url), { workerData, stdout: asJson });
  if (asJson) w.stdout.on("data", (chunk) => process.stderr.write(chunk));
  let done = false;
  const finish = (val) => { if (!done) { done = true; w.unref(); resolve(val); } };
  const fail = (error) => finish(workerData.aux
    ? auxNames.map((name) => ({ name, ok: false, error }))
    : [`${label}: ${error}`]);
  w.on("message", (value) => {
    if (!Array.isArray(value) || (workerData.aux && !auxNames.every((name, i) => value[i]?.name === name && typeof value[i].ok === "boolean"))) {
      fail("invalid check result");
    } else finish(value);
  });
  w.on("error", (e) => fail(e.message));
  w.on("exit", (code) => { if (!done) fail(`exited ${code} without a result`); });
});
const unitStart = Date.now();
const allTests = collectSourceFiles(["tests"], [".test.mjs"]);
const shardsFor = (f) => (f.endsWith("zee-tool.test.mjs") ? 6 : f.endsWith("pi-extension.test.mjs") ? 5 : f.endsWith("guard-core.test.mjs") ? 2 : 1);
const auxPromise = spawnWorker({ aux: true }, "aux");
let mainShardPromise = Promise.resolve([]);
const workerPromises = allTests.flatMap((testFile) => {
  const [k, label, zeeFlatFile] = [shardsFor(testFile), path.basename(testFile), pathToFileURL(testFile).href];
  if (testFile.endsWith("zee-tool.test.mjs")) {
    // 首片要用 process.chdir()，只能在主线程运行。JSON 模式仅在测试期间重定向诊断日志。
    const write = process.stdout.write;
    if (asJson) process.stdout.write = process.stderr.write.bind(process.stderr);
    mainShardPromise = new Promise((resolve) => {
      globalThis.__zeeFlatMain = { file: zeeFlatFile, total: k, resolve };
      import(zeeFlatFile).catch((err) => resolve([`${label}: ${err.message}`]));
    }).finally(() => {
      if (asJson) process.stdout.write = write;
      delete globalThis.__zeeFlatMain;
    });
    return Array.from({ length: k - 1 }, (_, i) => spawnWorker({ testFile, zeeFlatFile, zeeFlatShard: i + 1, zeeFlatTotal: k }, `${label}#${i + 1}`));
  }
  return Array.from({ length: k }, (_, s) => spawnWorker({ testFile, zeeFlatFile, zeeFlatShard: s, zeeFlatTotal: k }, `${label}#${s}`));
});
const [mainFails, workerResults, [syntaxCheck, evalRes, docRes, instRes, smokeRes]] = await Promise.all([mainShardPromise, Promise.all(workerPromises), auxPromise]);
const failures = allTests.length ? [...mainFails, ...workerResults.flat()] : ["未发现任何 .test.mjs 测试文件"];
const unitRes = { name: "unit-tests", ok: !failures.length, exitCode: failures.length ? 1 : 0, durationMs: Date.now() - unitStart, ...(failures.length ? { errors: failures } : {}) };
const checks = [syntaxCheck, evalRes, unitRes, docRes, instRes, smokeRes];
const ok = checks.every((c) => c.ok);
if (asJson) process.stdout.write(JSON.stringify({ ok, mode: "run", repoRoot: REPO_ROOT, checks, cleanupPid: null }, null, 2) + "\n", () => process.exit(ok ? 0 : 1));
else for (const c of checks) { console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name} (${c.durationMs ?? 0}ms)`); if (!c.ok && (c.stderr || c.error || c.errors)) console.error(c.stderr || c.error || c.errors.join("\n")); }
if (!asJson) process.exit(ok ? 0 : 1);
