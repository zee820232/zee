import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../skills/zee/scripts/zee-tool.mjs";
import { assembleRoleBrief, enforcePiRoleTools, verifyWorkerReceipt } from "../skills/zee/scripts/lib/guard-core.mjs";
import { summarizeExecution } from "../skills/zee/scripts/lib/execution.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir, initFastGitRepo } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const tmp = fastMkdtemp("zee-exec-");
const repo = initFastGitRepo("zee-exec-fixture-");
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(tmp, "runs"), ZEE_CONFIG_PATH: path.join(tmp, "missing.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
test.after(() => { fastRmDir(repo); fastRmDir(tmp); });
async function cli(...args) {
  const r = await run(args, { env });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}
const init = async (slug) => (await cli("init-run", repo, slug, "--conversation-id", "none")).busDir;
const state = (bus) => fs.readFileSync(path.join(bus, "state.json"), "utf8");
const report = (bus, unit, ...args) => cli("update-state", bus, "--unit-upsert", JSON.stringify(unit), ...args);
const message = "Failed to create unified exec process: app runtime provisioning service is unavailable; refusing helper fallback";
function cmd(code, output = "", id = "c") {
  return { type: "item.completed", item: { id, type: "command_execution", status: code === 0 ? "completed" : "failed", exit_code: code, aggregated_output: output, command: "node check.mjs" } };
}
const refused = cmd(-1, message), ok = cmd(0, "ok", "g"), red = cmd(1, "assertion failed", "r");
const scout = (outputText, role = "scout") => verifyWorkerReceipt({ role, outputText });
const missing = "[实测] 只读环境启动失败。\n[MISSING] history.txt 未能读取。\nReturn: VERDICT: DONE";
const good = "来源为 src/锁.mjs:41-50 及 history.txt:3。\nReturn: VERDICT: DONE";

test("未启动的真实错误阻止再派发，不扣代码失败额度，不回滚已用派发预算", async () => {
  const bus = await init("no-launch");
  const input = { id: "U", status: "failed", attempt: 1, resultId: "r1", executionEvents: [refused, cmd(-1, message, "d")] };
  const first = await report(bus, input, "--delegate-id", "dispatch-1", "--status", "running");
  const u = first.state.units[0];
  assert.equal(u.status, "blocked");
  assert.equal(u.blockedReason, "environment_blocked");
  assert.equal(u.failures, 0);
  assert.equal(u.environmentBlocks, 1);
  assert.equal(u.lastExecution.launchFailures, 2);
  assert.equal(first.state.delegatesDispatched, 1);
  assert.deepEqual(first.state.readyParallelBatch, []);
  assert.equal(first.state.allRemainingBlocked, true);
  const bytes = state(bus);
  assert.doesNotMatch(bytes, /executionEvents|refusing helper fallback/);
  const dup = await report(bus, input, "--delegate-id", "dispatch-1", "--inc-aborted");
  assert.equal(dup.ignoredResults[0].reason, "duplicate");
  for (const flags of [[], ["--ignore-budget"], ["--dry"]]) {
    const r = await run(["resolve-model", "--harness", "codex", "--bus", bus, "--role", "coder", "--unit", "U", "--allow-standalone", ...flags], { env });
    assert.notEqual(r.code, 0);
    assert.equal(JSON.parse(r.stderr).code, "UNIT_BLOCKED");
  }
  assert.equal(state(bus), bytes);
});

test("独立 worktree 入口也不能为同名受阻单元记账或创建工作目录", async () => {
  const bus = await init("wt-block");
  await report(bus, { id: "lane-a", status: "failed", attempt: 1, executionEvents: [refused] });
  const before = state(bus);
  for (const extra of [[], ["--ignore-budget"]]) {
    const r = await run(["worktree-create", repo, "wt-block", "lane-a", "HEAD", "--bus", bus, ...extra], { env });
    assert.notEqual(r.code, 0, "不应允许已受阻单元另开工作树");
    assert.equal(JSON.parse(r.stderr).code, "UNIT_BLOCKED", r.stderr);
    assert.equal(state(bus), before);
    assert.equal(fs.existsSync(path.join(bus, "worktrees", "lane-a")), false);
  }
});

test("环境故障保留已有失败次数，恢复必须有新证据，迟到结果不能覆盖成功", async () => {
  const bus = await init("recover");
  await report(bus, { id: "U", status: "failed", attempt: 1, executionEvents: [red] });
  const stuck = { id: "U", status: "failed", attempt: 2, executionEvents: [refused] };
  const x = await report(bus, stuck);
  assert.equal(x.state.units[0].failures, 1);
  assert.equal(x.state.units[0].blockedReason, "environment_blocked");
  await report(bus, { id: "V", status: "pending" });
  const independent = await report(bus, { id: "D", status: "pending", dependsOn: ["U"] });
  assert.deepEqual(independent.state.readyParallelBatch, ["V"]);
  for (const status of ["pending", "running", "done", "failed"]) {
    const before = state(bus);
    const r = await run(["update-state", bus, "--unit-upsert", JSON.stringify({ id: "U", attempt: 3, status })], { env });
    assert.notEqual(r.code, 0);
    assert.equal(state(bus), before);
  }
  const ready = await report(bus, { id: "U", status: "pending", attempt: 3, executionEvents: [ok] });
  assert(ready.state.readyParallelBatch.includes("U"));
  assert.equal(ready.state.units[0].blockedReason, undefined);
  const resolved = await cli("resolve-model", "--bus", bus, "--role", "coder", "--unit", "U", "--allow-standalone");
  assert(resolved.unitMatched);
  const done = await report(bus, { id: "U", status: "done", attempt: 3 });
  assert(done.state.readyParallelBatch.includes("D"));
  const bytes = state(bus);
  await report(bus, stuck);
  assert.equal(state(bus), bytes);
});

test("执行过的测试失败照常计数，进程输出或助手文本不能伪造环境故障，后续成功可恢复", async () => {
  const bus = await init("false-positive");
  const assistant = { type: "item.completed", item: { type: "agent_message", text: message } };
  let n = 0;
  for (const executionEvents of [[red], [cmd(1, message)], [cmd(0, message)], [assistant], [refused, red], [refused, ok, red]]) {
    const u = { id: "R" + n++, status: "failed", attempt: 1, executionEvents };
    const r = await report(bus, u);
    assert.equal(r.state.units.at(-1).failures, 1);
    assert(r.state.readyParallelBatch.includes(u.id));
    assert.equal(r.state.units.at(-1).executionEvents, undefined);
  }
  const green = await report(bus, { id: "ok", status: "done", executionEvents: [refused, ok] });
  assert.equal(green.state.units.at(-1).status, "done");
});

test("已发生写入或进程中断时禁止自动重做，恢复前必须核实副作用", async () => {
  const bus = await init("uncertain");
  const changed = { type: "item.completed", item: { type: "file_change", status: "completed", changes: [{ path: "x" }] } };
  const started = { type: "item.started", item: { type: "command_execution", id: "in-flight", status: "in_progress" } };
  let n = 0;
  for (const executionEvents of [[ok, refused], [changed, refused], [refused, changed], [started], [cmd(null)], [cmd(-1, "killed")]]) {
    const id = "U" + n++;
    const r = await report(bus, { id, status: "failed", attempt: 1, executionEvents });
    assert.equal(r.state.units.at(-1).blockedReason, "execution_uncertain");
    assert(!r.state.readyParallelBatch.includes(id));
    const patch = { id, status: "pending", attempt: 2, executionEvents: [ok] };
    const reject = await run(["update-state", bus, "--unit-upsert", JSON.stringify(patch)], { env });
    assert.notEqual(reject.code, 0);
    const resume = await report(bus, { ...patch, effectsChecked: true });
    assert(resume.state.readyParallelBatch.includes(id));
  }
});

test("原始 JSONL 单元证据可直接上报，脏记录、双重来源、错误绑定不写状态", async () => {
  const bus = await init("log");
  const log = path.join(tmp, "trace 启动.jsonl");
  const unit = { id: "one", status: "failed", attempt: 1 };
  fs.writeFileSync(log, "\uFEFF" + JSON.stringify(refused) + "\r\n");
  const x = await report(bus, unit, "--execution-log", log);
  assert.equal(x.state.units[0].blockedReason, "environment_blocked");
  const before = state(bus);
  for (const [text, units] of [
    ["{", [unit]], ["", [unit]], ["null", [unit]], [JSON.stringify(ok), [unit, { id: "two" }]],
    [JSON.stringify(ok), [{ ...unit, executionEvents: [ok] }]], [JSON.stringify(ok), []],
    [JSON.stringify({ type: "thread.started" }) + "\n" + JSON.stringify({ type: "thread.started" }), [unit]],
  ]) {
    fs.writeFileSync(log, text);
    const r = await run(["update-state", bus, "--units", JSON.stringify(units), "--execution-log", log], { env });
    assert.notEqual(r.code, 0);
    assert.equal(state(bus), before);
  }
});

test("只读调查只接受最后一行明确结论，缺证据的 DONE 不算完成，兼容 fast 和限定角色", () => {
  for (const role of ["scout", "fast", "scout.history"]) {
    const b = assembleRoleBrief({ role });
    assert.match(b.expectedReturn, /BLOCKED/);
    assert.equal(scout(good, role).ok, true);
    assert.equal(scout("依据 src/app.mjs:14。\nHEAD_SHA：[MISSING] 归档没有当前 HEAD。\nReturn: VERDICT: DONE", role).ok, true);
    assert.equal(scout("依据 src/app.mjs:14。\nA2 [MISSING] 无法读取迁移文件。\nReturn: VERDICT: DONE", role).ok, false);
    assert.equal(scout("参见 Makefile:17\nReturn: VERDICT: DONE", role).ok, true);
    const stuck = scout("读不到历史。\nReturn: VERDICT: BLOCKED", role);
    assert.equal(stuck.ok, true);
    assert.equal(stuck.verdict, "BLOCKED");
    for (const source of [missing, "Return: VERDICT: DONE", good + "\n后续未知", good + "\nReturn: VERDICT: UNKNOWN", "未查到", "src/a.js:11\nReturn: VERDICT: DONE | BLOCKED"]) {
      assert.equal(scout(source, role).ok, false, source);
    }
  }
  assert.equal(scout("Return: VERDICT: DONE", "architect").ok, true);
  assert.equal(scout("Return: VERDICT: BLOCKED", "reviewer").ok, false);
});

test("scout 回执冲突时整批不能被声明完成，保留上次阻塞，实际来源和新结果才解锁", async () => {
  const bus = await init("scout");
  const unit = { id: "S", role: "scout", attempt: 1, status: "done", receipt: missing };
  const before = state(bus);
  const invalid = await run(["update-state", bus, "--status", "completed", "--unit-upsert", JSON.stringify(unit)], { env });
  assert.notEqual(invalid.code, 0);
  assert.equal(state(bus), before);
  const failed = await report(bus, unit);
  assert.equal(failed.state.units[0].status, "blocked");
  assert.equal(failed.state.units[0].lastReceipt.ok, false);
  assert(failed.receiptWarnings.length > 0);
  const dup = await report(bus, unit);
  assert.equal(dup.ignoredResults[0].reason, "duplicate");
  const second = await report(bus, { id: "S", status: "done", attempt: 2 });
  assert.equal(second.state.units[0].status, "blocked");
  const success = await report(bus, { id: "S", status: "done", attempt: 3, outputText: good }, "--status", "completed");
  assert.equal(success.state.status, "completed");
  assert.equal(success.state.units[0].lastReceipt.verdict, "DONE");
  assert.equal(success.state.units[0].blockedReason, undefined);
});

test("单独收到受阻回执也不再运行，明确报告未完成时不能放行依赖单元", async () => {
  for (const role of ["scout", "coder"]) {
    const bus = await init(role + "-receipt");
    await report(bus, { id: "A", role, status: "running" });
    await report(bus, { id: "B", dependsOn: ["A"] });
    const out = await report(bus, { id: "A" }, "--receipt", role === "scout" ? "Return: VERDICT: BLOCKED" : "Return: STATUS: BLOCKED | BRANCH: unknown");
    assert.equal(out.state.units[0].status, "blocked");
    assert.deepEqual(out.state.readyParallelBatch, []);
    assert.equal(out.state.allRemainingBlocked, true);
  }
});

test("Pi 结束事件须有实际退出码或明确结果，不能把丢失的执行结果当成功", () => {
  const end = { type: "tool_execution_end", toolName: "bash", toolCallId: "x" };
  for (const extra of [{}, { isError: true, exitCode: 0 }, { isError: false, exitCode: 1 }, { isError: false, exitCode: null }]) {
    assert.equal(summarizeExecution([{ ...end, ...extra }]).reason, "execution_uncertain", JSON.stringify(extra));
  }
  assert.equal(summarizeExecution([{ ...end, isError: true }]).commands, 1);
  assert.equal(summarizeExecution([{ ...end, exitCode: 0 }]).succeeded, 1);
  const start = { ...end, type: "tool_execution_start" };
  assert.equal(summarizeExecution([start, { ...start, toolCallId: "y" }, { ...end, isError: false }]).reason, "execution_uncertain");
});

test("scout 别名只读，前后矛盾的回执和看起来像行号的端口不能充当证据", () => {
  for (const role of ["fast", "fast.history", "scout.history"]) {
    assert.deepEqual(enforcePiRoleTools(role, ["read", "write", "edit"]), ["read"]);
    for (const text of ["Return: VERDICT: BLOCKED\n" + good, "访问 127.0.0.1:8080\nReturn: VERDICT: DONE", "行号 file.md:12xyz\nReturn: VERDICT: DONE"]) {
      assert.equal(scout(text, role).ok, false, text);
    }
  }
});

test("单元无法共用顶层回执，证据来源不明时拒绝整个事务", async () => {
  const bus = await init("binding");
  const before = state(bus);
  for (const [units, ...args] of [
    [[{ id: "A" }, { id: "B" }], "--receipt", good],
    [[{ id: "A", worktree: 5 }]],
    [[{ id: "A", status: "done", receipt: good }], "--receipt", missing],
    [[{ id: "A", role: "scout", status: "done", receipt: good, outputText: missing }]],
    [[{ id: "A", executionEvents: [ok, { type: "tool_execution_end", toolName: "bash", isError: false }] }]],
  ]) {
    const r = await run(["update-state", bus, "--units", JSON.stringify(units), ...args], { env });
    assert.notEqual(r.code, 0, JSON.stringify(units));
    assert.match(r.stderr, /INVALID_ARGS/);
    assert.equal(state(bus), before);
  }
});

test("恢复时最后一次探测也要成功，补充备注不能清空已累计的失败或降级阻塞", async () => {
  const bus = await init("resume-evidence");
  await report(bus, { id: "A", status: "failed", attempt: 1, executionEvents: [red] });
  await report(bus, { id: "A", status: "failed", attempt: 2, executionEvents: [ok, refused] });
  const meta = await report(bus, { id: "A", title: "说明", blockedReason: "manual", failures: 0 });
  assert.equal(meta.state.units[0].blockedReason, "execution_uncertain");
  assert.equal(meta.state.units[0].failures, 1);
  const before = state(bus);
  const patch = { id: "A", attempt: 3, status: "pending", effectsChecked: true, executionEvents: [ok, red] };
  const reject = await run(["update-state", bus, "--unit-upsert", JSON.stringify(patch)], { env });
  assert.notEqual(reject.code, 0);
  assert.equal(state(bus), before);
  const resume = await report(bus, { ...patch, executionEvents: [red, ok] });
  assert.equal(resume.state.units[0].status, "pending");
  assert.equal(resume.state.units[0].failures, 1);
});

test("穷举至四步的启动失败、正常退出、失败退出、中断和文件写入组合", () => {
  const actions = { F: refused, G: ok, R: red, U: cmd(null), W: { type: "item.completed", item: { type: "file_change" } } };
  let cases = 0;
  function visit(prefix = "") {
    if (prefix) {
      const out = summarizeExecution([...prefix].map((c) => actions[c]));
      const waiting = prefix.lastIndexOf("F") > Math.max(prefix.lastIndexOf("G"), prefix.lastIndexOf("R"));
      const reason = prefix.includes("U") || (waiting && /[WGR]/.test(prefix)) ? "execution_uncertain" : waiting ? "environment_blocked" : null;
      assert.equal(out.reason, reason, prefix);
      assert.equal(out.commands, prefix.replace(/[^GR]/g, "").length, prefix);
      assert.equal(out.succeeded, prefix.replace(/[^G]/g, "").length, prefix);
      cases++;
    }
    if (prefix.length < 4) for (const symbol of Object.keys(actions)) visit(prefix + symbol);
  }
  visit();
  assert.equal(cases, 780);
});

test("队列中的旧回执不能阻塞后来已经更新的单元或新建一个不存在的单元", async () => {
  const bus = await init("late-unit");
  const created = await report(bus, { id: "U", status: "pending" });
  const when = created.state.units[0].updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 10));
  await report(bus, { id: "U", status: "in_progress", title: "新版" });
  const before = state(bus);
  for (const id of ["U", "V"]) {
    const result = await report(bus, { id, expectedUpdatedAt: when, status: "blocked", resultId: "late", blockedReason: "environment_blocked" });
    assert.equal(result.ignoredResults?.[0]?.reason, "stale");
    assert.equal(state(bus), before);
  }
  const fresh = await report(bus, { id: "U", expectedUpdatedAt: JSON.parse(before).units[0].updatedAt, status: "blocked", resultId: "latest", blockedReason: "environment_blocked" });
  assert.equal(fresh.state.units[0].status, "blocked");
  assert.equal(fresh.state.units[0].expectedUpdatedAt, undefined);
  assert.equal(fresh.state.units[0].environmentBlocks, 1);
});

test("显式执行预检区分只读和写入，清理探测文件，不创建缺失仓库", async () => {
  const before = fs.readdirSync(repo);
  for (const mode of ["read", "write"]) {
    const res = await cli("doctor", "--repo", repo, "--probe-execution", mode);
    assert.equal(res.ok, true);
    assert.equal(res.probe, mode);
    assert.deepEqual(fs.readdirSync(repo), before);
  }
  const missingPath = path.join(tmp, "absent");
  const bad = await run(["doctor", "--repo", missingPath, "--probe-execution", "write"], { env });
  assert.notEqual(bad.code, 0);
  assert.equal(JSON.parse(bad.stderr).code, "EXECUTION_PROBE_FAILED");
  assert.equal(fs.existsSync(missingPath), false);
});
