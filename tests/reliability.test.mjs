import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { atomicWriteJson } from "../skills/zee/scripts/lib/fs-atomic.mjs";
import { assembleRoleBrief, evaluateNightContinuation, verifyWorkerReceipt } from "../skills/zee/scripts/lib/guard-core.mjs";
import { run } from "../skills/zee/scripts/zee-tool.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir, initFastGitRepo } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tool = path.join(root, "skills", "zee", "scripts", "zee-tool.mjs");
const tmp = fastMkdtemp("zee-reliability-");
const repo = initFastGitRepo("zee-state-");
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(tmp, "runs"), ZEE_CONFIG_PATH: path.join(tmp, "config.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
test.after(() => { fastRmDir(repo); fastRmDir(tmp); });

async function cli(...args) {
  const r = await run(args, { env });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}
async function init(name, mode = "standard") {
  return (await cli("init-run", repo, name, "--mode", mode)).busDir;
}
const stateBytes = (bus) => fs.readFileSync(path.join(bus, "state.json"), "utf8");
const upsert = (bus, unit, ...flags) => cli("update-state", bus, "--unit-upsert", JSON.stringify(unit), ...flags);
async function rejectUnchanged(bus, code, ...flags) {
  const before = stateBytes(bus);
  const r = await run(["update-state", bus, ...flags], { env });
  assert.notEqual(r.code, 0, flags.join(" "));
  assert.equal(JSON.parse(r.stderr).code, code);
  assert.equal(stateBytes(bus), before);
}

test("收口与调度共用终态，常规和夜跑拒绝全部未完成状态且不改盘", async () => {
  for (const mode of ["standard", "night"]) {
    const bus = await init("finish-" + mode, mode);
    if (mode === "night") fs.writeFileSync(path.join(bus, "morning-report.md"), "证据\n");
    for (const status of ["pending", "running", "in_progress", "active", "failed", "blocked", "needs_decision", "dnue"]) {
      const units = JSON.stringify([{ id: "A", status: "passed" }, { id: "B", status }]);
      await rejectUnchanged(bus, "INCOMPLETE_UNITS", "--units", units, "--status", "completed");
    }
    const units = ["done", "completed", "passed", "skipped"].map((status, i) => ({ id: "U" + i, status }));
    const { state } = await cli("update-state", bus, "--units", JSON.stringify(units), "--status", "completed");
    assert.equal(state.status, "completed");
  }
  const bus = await init("override", "night");
  await upsert(bus, { id: "U", status: "done" });
  await rejectUnchanged(bus, "MISSING_MORNING_REPORT", "--status", "completed");
  const forced = await upsert(bus, { id: "B", status: "blocked" }, "--status", "completed", "--allow-incomplete");
  assert.equal(forced.state.status, "completed");
});

test("首次失败留证且能续跑，第二次不同尝试才触发交接，仍受依赖限制", async () => {
  const bus = await init("retry", "night");
  await cli("update-state", bus, "--status", "running", "--units", JSON.stringify([{ id: "U" }, { id: "V", dependsOn: ["U"] }]));
  const first = await upsert(bus, { id: "U", attempt: 1, status: "failed" });
  const check = () => evaluateNightContinuation({ busDir: bus, cwd: repo });
  const firstStop = check();
  assert.equal(first.state.units[0].status, "failed");
  assert.deepEqual(first.state.readyParallelBatch, ["U"]);
  assert.equal(first.state.allRemainingBlocked, false);
  assert.equal(firstStop.shouldContinue, true);
  assert.equal(JSON.parse(stateBytes(bus)).status, "running");
  const second = await upsert(bus, { id: "U", attempt: 2, status: "failed" });
  assert.equal(second.state.units[0].status, "blocked");
  assert.equal(second.state.units[0].failures, 2);
  assert.deepEqual(second.state.readyParallelBatch, []);
  assert.equal(second.state.allRemainingBlocked, true);
  assert.equal(check().stopReason, "all_remaining_units_blocked");
  assert.equal(JSON.parse(stateBytes(bus)).status, "handoff");
});

test("不可重试、失败上限、前置条件和文件占用均能阻止失败单元重派", async () => {
  const bus = await init("limits");
  const noRetry = await upsert(bus, { id: "A", status: "failed", retryable: false });
  assert.equal(noRetry.state.units[0].status, "blocked");
  const limited = await upsert(bus, { id: "B", status: "failed" }, "--budget", '{"maxFailuresPerUnit":1}');
  assert.equal(limited.state.units[1].status, "blocked");
  const { state } = await cli("update-state", bus, "--budget", '{"maxFailuresPerUnit":3}', "--units", JSON.stringify([
    { id: "C", status: "failed", dependsOn: ["B"] },
    { id: "D", status: "running", files: ["src/"] },
    { id: "E", status: "failed", files: ["src/a.mjs"] },
  ]));
  assert.deepEqual(state.readyParallelBatch, []);
  const freed = await upsert(bus, { id: "D", status: "done" });
  assert.deepEqual(freed.state.readyParallelBatch, ["E"]);
  assert.equal(freed.state.units[0].status, "blocked");
});

test("同一派发的进度、首次结果、重复结果互不混淆，不重复记账或追加决策", async () => {
  const bus = await init("delegate");
  const did = ["--delegate-id", "d1"];
  await cli("update-state", bus, ...did);
  await upsert(bus, { id: "U", status: "running" }, ...did);
  const report = () => upsert(bus, { id: "U", status: "failed" }, ...did, "--decision", '{"decision":"retry"}', "--inc-aborted");
  const first = await report();
  assert.equal(first.state.units[0].failures, 1);
  const before = stateBytes(bus);
  const decisions = () => fs.readFileSync(path.join(bus, "decisions.tsv"), "utf8");
  const tsv = decisions();
  const replay = await report();
  assert.equal(replay.state.delegatesDispatched, 1);
  assert.equal(replay.state.units[0].failures, 1);
  assert.equal(replay.state.units[0].status, "failed");
  assert.equal(stateBytes(bus), before);
  assert.equal(decisions(), tsv);
  const next = await upsert(bus, { id: "U", status: "failed" }, "--delegate-id", "d2");
  assert.equal(next.state.delegatesDispatched, 2);
  assert.equal(next.state.units[0].status, "blocked");
});

test("新成功先到，迟到的旧失败不得用派发名猜顺序或覆盖结果", async () => {
  for (const numbered of [false, true]) {
    const bus = await init("late-" + numbered);
    await upsert(bus, { id: "U", status: "done", ...(numbered ? { attempt: 3 } : {}) }, "--delegate-id", "delivery-a");
    const before = stateBytes(bus);
    const late = await upsert(bus, { id: "U", status: "failed", ...(numbered ? { attempt: 2 } : {}) }, "--delegate-id", "delivery-z", "--status", "failed");
    assert.equal(late.state.units[0].status, "done");
    assert.equal(stateBytes(bus), before);
    if (numbered) {
      await upsert(bus, { id: "U", status: "running", attempt: 4 });
      const renewed = await upsert(bus, { id: "U", status: "done", attempt: 4 });
      assert.equal(renewed.state.units[0].attempt, 4);
    }
  }
});

test("attempt 和 resultId 分别去重，跨单元独立，同批混合回报只接收新结果", async () => {
  for (const key of [{ attempt: 1 }, { resultId: "rx1" }, { attempt: 1, resultId: "rx1" }]) {
    const bus = await init("key-" + Object.keys(key).join("-"));
    const u = { id: "U", status: "failed", ...key };
    await upsert(bus, u);
    const mixed = await cli("update-state", bus, "--units", JSON.stringify([u, { ...u, id: "V" }]));
    assert.deepEqual(mixed.state.units.map((x) => x.failures), [1, 1]);
    const next = await upsert(bus, { id: "U", status: "failed", attempt: 2, resultId: "rx2" });
    assert.equal(next.state.units[0].status, "blocked");
    const before = stateBytes(bus);
    await upsert(bus, u);
    assert.equal(stateBytes(bus), before);
  }
});

test("拒绝冲突和无效编号，整批错误不得污染之前的结果", async () => {
  const bus = await init("conflict");
  const unit = { id: "U", status: "failed", attempt: 2, resultId: "r2" };
  await upsert(bus, unit);
  for (const patch of [{ status: "done" }, { status: "done", resultId: "rx" }, { attempt: 3 }]) {
    await rejectUnchanged(bus, "CONFLICTING_RESULT", "--units", JSON.stringify([{ id: "V", status: "done" }, { ...unit, ...patch }]));
  }
  for (const patch of [{ attempt: 0 }, { attempt: -1 }, { attempt: 1.5 }, { attempt: "1" }, { attempt: 1e18 }, { resultId: " " }, { resultId: 1 }, { retryable: "false" }]) {
    await rejectUnchanged(bus, "INVALID_ARGS", "--unit-upsert", JSON.stringify({ ...unit, ...patch }));
  }
});

test("真实并发进程重复投递同一失败只计一次，交错成功和旧失败保留新结果", async () => {
  const bus = await init("parallel");
  const child = (attempt, status) => promisify(execFile)(process.execPath, [
    tool, "update-state", bus, "--delegate-id", "d" + attempt, "--unit-upsert",
    JSON.stringify({ id: "U", status, attempt, resultId: "r" + attempt }),
  ], { env, cwd: repo, windowsHide: true, timeout: 15000 });
  await Promise.all(Array.from({ length: 4 }, () => child(1, "failed")));
  const first = JSON.parse(stateBytes(bus));
  assert.equal(first.delegatesDispatched, 1);
  assert.equal(first.units[0].failures, 1);
  await Promise.all([child(1, "failed"), child(2, "done"), child(2, "done")]);
  const second = JSON.parse(stateBytes(bus));
  assert.equal(second.units[0].status, "done");
  assert.equal(second.units[0].attempt, 2);
  assert.equal(second.delegatesDispatched, 2);
});

test("过期的夜跑停止判断不能把刚验收的任务改回 handoff", async () => {
  const bus = await init("stale-stop", "night");
  const { state } = await upsert(bus, { id: "U", status: "blocked" }, "--status", "running");
  assert.equal(state.allRemainingBlocked, true);
  fs.writeFileSync(path.join(bus, "morning-report.md"), "verified\n");
  await upsert(bus, { id: "U", status: "done" }, "--status", "completed");
  const before = stateBytes(bus);
  const stopped = evaluateNightContinuation({ busDir: bus, state, cwd: repo });
  assert.equal(JSON.parse(stateBytes(bus)).status, "completed");
  assert.equal(stopped.transitionedToHandoff, false);
  assert.equal(stateBytes(bus), before);
});

test("失败回报跨尝试重发，过时的成功和执行中消息都不影响最新一次", async () => {
  const bus = await init("reorder");
  const first = { id: "U", status: "failed", resultId: "a", attempt: 1 };
  await upsert(bus, first);
  await upsert(bus, { id: "U", status: "running", attempt: 2 });
  const before = stateBytes(bus);
  for (const old of [first, { id: "U", status: "done", attempt: 1 }, { id: "U", status: "failed" }]) {
    await upsert(bus, old);
    assert.equal(stateBytes(bus), before);
  }
  const last = await upsert(bus, { id: "U", status: "done", attempt: 2, resultId: "b" });
  assert.equal(last.state.units[0].status, "done");
  const after = stateBytes(bus);
  await upsert(bus, { id: "U", status: "running", attempt: 2 });
  assert.equal(stateBytes(bus), after);
});

test("写入中途失败保留完整旧状态，释放锁后同一回报可重试", async () => {
  const bus = await init("interrupted");
  await upsert(bus, { id: "U", status: "running", attempt: 1 });
  const before = stateBytes(bus);
  const unit = { id: "U", status: "failed", attempt: 1, resultId: "one" };
  const original = fs.writeFileSync;
  let injected = false;
  try {
    fs.writeFileSync = (file, ...rest) => {
      if (typeof file === "string" && path.dirname(file) === bus && /^state\.json(?:\.tmp\..+)?$/.test(path.basename(file))) {
        injected = true;
        original(file, '{"truncated":', "utf8");
        throw Object.assign(new Error("simulated partial write"), { code: "EIO" });
      }
      return original(file, ...rest);
    };
    const r = await run(["update-state", bus, "--unit-upsert", JSON.stringify(unit)], { env });
    assert.notEqual(r.code, 0);
  } finally { fs.writeFileSync = original; }
  assert.ok(injected);
  assert.equal(stateBytes(bus), before);
  assert.deepEqual(fs.readdirSync(bus).filter((f) => /^state\.json\./.test(f)), []);
  assert.equal((await upsert(bus, unit)).state.units[0].failures, 1);
});

test("文件被占用时原子替换报错，不能改用截断旧文件的写法", () => {
  const file = path.join(tmp, "locked.json");
  fs.writeFileSync(file, "old");
  const original = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error("file busy"), { code: "EBUSY" });
      return original(from, to);
    };
    assert.throws(() => atomicWriteJson(file, { ok: true }, { retries: 0 }), /file busy/);
  } finally { fs.renameSync = original; }
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.ok(!fs.readdirSync(tmp).some((p) => p.startsWith("locked.json.tmp.")));
});

test("只剩一次可重试失败时续跑提示应点名单元，不能提示直接终审", async () => {
  const bus = await init("retry-hint", "night");
  await upsert(bus, { id: "retryMe", status: "failed" }, "--status", "running");
  const info = evaluateNightContinuation({ busDir: bus, cwd: repo });
  assert.equal(info.shouldContinue, true);
  assert.match(info.reason, /retryMe/);
});

const git = (cwd, ...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", windowsHide: true }).trim();
const read = (file) => fs.readFileSync(file, "utf8");

for (const fallback of [false, true]) {
  test("doctor 追踪覆盖路径的改名、删除和恢复，排除驱动及不存在的符号 " + (fallback ? "Git" : "快速路径"), async () => {
    const files = { "src/a.js": "a\n", "src/b.js": "b\n", "src/税 额.js": "c\n", "other.js": "other\n" };
    const dir = initFastGitRepo("zee-sync-", files);
    try {
      if (fallback) fs.writeFileSync(path.join(dir, ".gitattributes"), "* text eol=lf\n");
      const sha = git(dir, "rev-parse", "HEAD");
      const skill = (name, paths, sync = sha) => {
        const folder = path.join(dir, ".agents", "skills", name);
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, "run.mjs"), "// check\n");
        fs.writeFileSync(path.join(folder, "SKILL.md"), [
          "---", "name: " + name, "---", "## Coverage record",
          ...paths.map((p) => "- " + String.fromCharCode(96) + p + String.fromCharCode(96)),
          "- " + String.fromCharCode(96) + ".agents/skills/" + name + "/run.mjs" + String.fromCharCode(96),
          sync ? "**Sync commit: " + String.fromCharCode(96) + sync + String.fromCharCode(96) + "**" : "",
        ].join("\n"));
      };
      skill("protected", ["src/a.js:1-2", "src/b.js", "src/税 额.js", "Order.submit", "ghost/file.js", "../outside.js"]);
      const inspect = async () => {
        const d = await cli("doctor", "--repo", dir);
        const checks = Object.fromEntries(d.projectProfile.formalChecks.map((c) => [c.name, c]));
        return { status: checks.protected.status, main: checks.protected, checks, warnings: d.warnings };
      };
      const good = await inspect();
      assert.equal(good.status, "in-sync");
      fs.writeFileSync(path.join(dir, "other.js"), "mutated\n");
      fs.writeFileSync(path.join(dir, ".agents", "skills", "protected", "run.mjs"), "// amended\n");
      assert.equal((await inspect()).status, "in-sync");
      const a = path.join(dir, "src/a.js");
      fs.renameSync(a, a + ".new");
      const renamed = await inspect();
      assert.equal(renamed.status, "stale");
      assert.deepEqual(renamed.main.changedFiles, ["src/a.js"]);
      assert.deepEqual(renamed.main.missingFiles, ["src/a.js"]);
      assert.ok(renamed.warnings.some((w) => w.includes("protected") && w.includes("src/a.js")));
      fs.renameSync(a + ".new", a);
      assert.equal((await inspect()).status, "in-sync");
      const covered = ["src/a.js", "src/b.js", "src/税 额.js"];
      for (const [i, file] of covered.entries()) {
        fs.unlinkSync(path.join(dir, file));
        if (i === 1) git(dir, "add", "-u", "--", file);
        const { main } = await inspect();
        assert.equal(main.status, "stale");
        assert.deepEqual(main.missingFiles.sort(), covered.slice(0, i + 1).sort());
        assert.deepEqual(main.changedFiles.sort(), covered.slice(0, i + 1).sort());
        assert.ok(main.coveredFiles.includes(file));
        assert.ok(!main.existingFiles.includes(file));
      }
      for (const file of covered) fs.writeFileSync(path.join(dir, file), files[file]);
      git(dir, "add", "--", "src/b.js");
      skill("driver-only", ["Order.submit", "not-a-file.js"]);
      skill("unknown", ["src/a.js"], "deadbee");
      skill("unsynced", ["src/a.js"], "");
      const restored = await inspect();
      assert.equal(restored.status, "in-sync");
      assert.deepEqual(restored.main.missingFiles, []);
      assert.equal(restored.checks["driver-only"].status, "no-coverage");
      assert.ok(restored.warnings.some((w) => w.includes("driver-only")));
      assert.equal(restored.checks.unknown.status, "unknown-commit");
      assert.equal(restored.checks.unsynced.status, "no-sync-commit");
    } finally { fastRmDir(dir); }
  });
}

test("perf 在工作区副本试错，清理后原稿、未跟踪文件、暂存区逐字节不变", async () => {
  const dir = initFastGitRepo("zee-perf-");
  const exportedIndex = fastMkdtemp("zee-staged-");
  const files = ["app.js", "user.txt", "notes.txt"];
  const snapshot = (work) => files.map((f) => fs.readFileSync(path.join(work, f)));
  try {
    for (const f of files.slice(0, 2)) fs.writeFileSync(path.join(dir, f), "staged-" + f + "\n");
    git(dir, "add", "--", ...files.slice(0, 2));
    for (const f of files) fs.writeFileSync(path.join(dir, f), "草稿-" + f + "\n");
    const original = snapshot(dir);
    const index = git(dir, "ls-files", "--stage");
    git(dir, "checkout-index", "--all", "--prefix=" + exportedIndex.replaceAll("\\", "/") + "/");
    for (const [i, f] of files.slice(0, 2).entries()) assert.notDeepEqual(fs.readFileSync(path.join(exportedIndex, f)), original[i]);
    const { sandboxDir } = await cli("sandbox-export", "--repo", dir, "--working-tree", "--prefix", "perf");
    assert.notEqual(fs.realpathSync(sandboxDir), fs.realpathSync(dir));
    try {
      assert.deepEqual(snapshot(sandboxDir), original);
      fs.writeFileSync(path.join(sandboxDir, "app.js"), "failed experiment\n");
      fs.writeFileSync(path.join(sandboxDir, "extra.txt"), "extra\n");
    } finally { await cli("sandbox-clean", sandboxDir); }
    assert.equal(fs.existsSync(sandboxDir), false);
    assert.deepEqual(snapshot(dir), original);
    assert.equal(fs.existsSync(path.join(dir, "extra.txt")), false);
    assert.equal(git(dir, "ls-files", "--stage"), index);
    const playbook = read(path.join(root, "skills/zee/playbooks/perf.md"));
    assert.doesNotMatch(playbook, /git (?:checkout -- \.|reset --hard|clean -|restore \.)/);
    assert.match(playbook, /sandbox-export .*--working-tree/);
    assert.match(playbook, /sandbox-clean/);
  } finally { fastRmDir(dir); fastRmDir(exportedIndex); }
});

test("试验、夜跑、交付和角色简报都继承用户的提交及推送授权", () => {
  const skill = (f) => read(path.join(root, "skills", f));
  const conflicts = [
    ["zee/playbooks/perf.md", /过噪即独立 Commit/],
    ["zee/playbooks/overnight.md", /先打 .wip:.*commit|提交通过代码/],
    ["zee/playbooks/ship.md", /先 push 再引 commit/],
    ["zee-arena/SKILL.md", /要求在各自工作树内完成并本地提交/],
    ["zee/roles/coder.md", /须先完成提交/],
    ["zee/roles/ui.md", /须提交干净/],
    ["zee/worker.md", /overrides ambient harness rules|whole bar/],
  ];
  assert.deepEqual(conflicts.filter(([f, re]) => re.test(skill(f))).map(([f]) => f), []);
  for (const [f] of conflicts.slice(0, -1)) assert.match(skill(f), /明确授权|用户授权/, f);
  assert.match(skill("zee/worker.md"), /explicit user authori[sz]ation/i);
  assert.match(skill("zee/SKILL.md"), /授权.{0,16}提交.{0,8}推送/);
});

test("真实简报传递授权，未提交回执仍保护现场且不暗示自行提交", () => {
  const dir = initFastGitRepo("zee-permissions-");
  try {
    fs.writeFileSync(path.join(dir, "draft.txt"), "work in progress\n");
    for (const role of ["coder", "ui"]) {
      const { text } = assembleRoleBrief({ role, repoRoot: dir });
      assert.match(text, /explicit user authorization/);
      assert.match(text, /用户明确授权/);
      const receipt = verifyWorkerReceipt({ role, worktreePath: dir, outputText: "Return: STATUS: DONE | BRANCH: main" });
      assert.ok(receipt.warnings.some((w) => w.includes("DIRTY_WORKTREE") && w.includes("授权")));
      assert.equal(read(path.join(dir, "draft.txt")), "work in progress\n");
    }
  } finally { fastRmDir(dir); }
});

test("重复失败不能绕过完成检查", async () => {
  const bus = await init("double-finish");
  const failed = { id: "U", status: "failed", attempt: 1, resultId: "r1" };
  await upsert(bus, failed, "--status", "running");
  await rejectUnchanged(bus, "INCOMPLETE_UNITS", "--unit-upsert", JSON.stringify(failed), "--status", "completed");
});

test("新编号不能单独继承旧的成功", async () => {
  const bus = await init("attempt-status");
  await upsert(bus, { id: "U", status: "done", attempt: 2, resultId: "r2" });
  await rejectUnchanged(bus, "INVALID_ARGS", "--unit-upsert", JSON.stringify({ id: "U", attempt: 3 }));
});

test("畸形状态不能转成字符串冒充已完成", async () => {
  const bus = await init("invalid-status");
  await rejectUnchanged(bus, "INVALID_ARGS", "--unit-upsert", JSON.stringify({ id: "V", status: ["done"] }), "--status", "completed");
});

test("编号失败不可用回传的旧计数抹去", async () => {
  const bus = await init("streak");
  const failed = await upsert(bus, { id: "U", status: "failed", attempt: 1, failures: 0 });
  assert.equal(failed.state.units[0].failures, 1);
  const exhausted = await upsert(bus, { id: "U", status: "failed", attempt: 2, failures: 1 });
  assert.equal(exhausted.state.units[0].failures, 2);
  assert.equal(exhausted.state.units[0].status, "blocked");
});

test("成功后重开只算新一轮连续失败", async () => {
  const bus = await init("restart");
  await upsert(bus, { id: "U", status: "failed", attempt: 1 });
  await upsert(bus, { id: "U", status: "done", attempt: 2 });
  const again = await upsert(bus, { id: "U", status: "failed", attempt: 3 });
  assert.equal(again.state.units[0].failures, 1);
  assert.deepEqual(again.state.readyParallelBatch, ["U"]);
});

test("根目录无扩展名的覆盖文件也要能追踪删除", async () => {
  const dir = initFastGitRepo("zee-file-", { Makefile: "build:\n" });
  try {
    const folder = path.join(dir, ".agents/skills/compile");
    fs.mkdirSync(folder, { recursive: true });
    const tick = String.fromCharCode(96);
    fs.writeFileSync(path.join(folder, "SKILL.md"), "## Coverage record\n- " + tick + "Makefile" + tick +
      "\n**Sync commit: " + tick + git(dir, "rev-parse", "HEAD") + tick + "**\n");
    const check = async () => (await cli("doctor", "--repo", dir)).projectProfile.formalChecks[0];
    assert.equal((await check()).status, "in-sync");
    fs.unlinkSync(path.join(dir, "Makefile"));
    assert.deepEqual((await check()).missingFiles, ["Makefile"]);
  } finally { fastRmDir(dir); }
});
