import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const controller = fileURLToPath(new URL("../.agents/verify-ctl.mjs", import.meta.url));

// 在小仓库跑真正的控制器和线程，避免全量验收递归调用自己。
function runController({ log = false, fail = false, silentExit = false, main = false, brokenAux = false, noTests = false } = {}) {
  const dir = fastMkdtemp("zee-ctl-");
  const put = (file, source) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), source);
  };
  try {
    put(".agents/verify-ctl.mjs", fs.readFileSync(controller));
    put("tests/eval/blind-eval.mjs", brokenAux ? 'throw new Error("aux failure");' : "export function runSelfCheck() {}");
    put("scripts/install.mjs", "export async function runInstall() { return { code: 0 }; }");
    put("skills/zee/scripts/zee-tool.mjs", [
      'export async function run([cmd]) {',
      '  if (cmd === "doctor") await new Promise(resolve => setTimeout(resolve, 65));',
      '  const data = { busDir: ".", sandboxDir: "", requiresCountersign: false, capsule: { decisions: [1], openFindings: [1] } };',
      '  return { code: 0, stdout: JSON.stringify(data) };',
      '}',
    ].join("\n"));
    if (!noTests) put(main ? "tests/zee-tool.test.mjs" : "tests/probe.test.mjs", [
      'import { isMainThread, parentPort, workerData } from "node:worker_threads";',
      main ? 'if (isMainThread || workerData.zeeFlatShard === 0) process.chdir(process.cwd());' : "",
      log ? 'if (isMainThread || !workerData.zeeFlatShard) console.log("[dry-run] probe");' : "",
      silentExit ? "process.exit(0);" : "",
      'const send = isMainThread ? globalThis.__zeeFlatMain.resolve : (v) => parentPort.postMessage(v);',
      'send(' + JSON.stringify(fail ? ["intentional failure"] : []) + ');',
    ].join("\n"));
    const r = spawnSync(process.execPath, [".agents/verify-ctl.mjs", "run", "--json"], {
      cwd: dir, windowsHide: true, encoding: "utf8", timeout: 15000,
      env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir },
    });
    if (r.error) throw r.error;
    return { code: r.status, doc: JSON.parse(r.stdout), stderr: r.stderr };
  } finally { fastRmDir(dir); }
}

for (const fail of [false, true]) {
  test("verify-ctl --json 只输出一个 JSON，保留线程日志和退出码 " + (fail ? "FAIL" : "PASS"), () => {
    const r = runController({ log: true, fail });
    assert.equal(r.code, fail ? 1 : 0);
    assert.equal(r.doc.ok, !fail);
    assert.equal(r.doc.checks.length, 6);
    assert.match(r.stderr, /\[dry-run\] probe/);
    const unit = r.doc.checks.find((x) => x.name === "unit-tests");
    assert.equal(unit.ok, !fail);
    if (fail) assert.deepEqual(unit.errors, ["intentional failure"]);
  });
}

test("verify-ctl --json 的首个测试分片输出也不污染报告", () => {
  const r = runController({ log: true, main: true });
  assert.equal(r.code, 0);
  assert.equal(r.doc.ok, true);
  assert.match(r.stderr, /\[dry-run\] probe/);
});

test("verify-ctl 的耗时包含异步执行时间", () => {
  const r = runController();
  assert.equal(r.code, 0);
  const doctor = r.doc.checks.find((x) => x.name === "zee-doctor");
  assert.ok(doctor.durationMs >= 45, JSON.stringify(doctor));
});

test("verify-ctl 线程提前退出且没有回执时不能报告全绿", () => {
  const r = runController({ silentExit: true });
  assert.equal(r.code, 1);
  assert.equal(r.doc.ok, false);
  assert.equal(r.doc.checks.find((x) => x.name === "unit-tests").ok, false);
});

test("verify-ctl 辅助线程异常时保留结构化失败，不产生空检查项", () => {
  const r = runController({ brokenAux: true });
  assert.equal(r.code, 1);
  assert.equal(r.doc.ok, false);
  assert.ok(r.doc.checks.every((x) => x?.name && typeof x.ok === "boolean"));
  assert.match(JSON.stringify(r.doc.checks), /aux failure/);
});

test("verify-ctl 未发现任何测试文件时不能宣称单测通过", () => {
  const r = runController({ noTests: true });
  assert.equal(r.code, 1);
  assert.equal(r.doc.ok, false);
  assert.equal(r.doc.checks.find((x) => x.name === "unit-tests").ok, false);
});
