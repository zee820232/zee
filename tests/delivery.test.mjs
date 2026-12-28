import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { refreshUnitBrief } from "../skills/zee/scripts/lib/guard-core.mjs";
import { checkSource } from "../skills/zee/scripts/lib/syntax.mjs";
import { planDelivery } from "../skills/zee/scripts/lib/delivery.mjs";
import fs from "node:fs";
import path from "node:path";
import { run } from "../skills/zee/scripts/zee-tool.mjs";
import { verifyTranscriptChain } from "./eval/blind-eval.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir, fastGitWorktreeAdd, fastGitWorktreeRemove, initFastGitRepo } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const tmp = fastMkdtemp("zee-delivery-");
const root = initFastGitRepo("zee-delivery-project-", { "fixture.txt": "seed\n" });
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(tmp, "runs"), ZEE_CONFIG_PATH: path.join(tmp, "missing.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
test.after(() => { fastRmDir(root); fastRmDir(tmp); });
const read = (p) => fs.readFileSync(p, "utf8");
const invoke = (...args) => run(args, { env });
async function cli(...args) {
  const r = await invoke(...args);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
const start = async (slug) => (await cli("init-run", root, slug, "--conversation-id", "none")).busDir;
const put = (bus, u, ...args) => cli("update-state", bus, "--unit-upsert", JSON.stringify(u), ...args);
const disk = (bus) => read(path.join(bus, "state.json"));
const resolve = (bus, id = "U") => cli("resolve-model", "--bus", bus, "--role", "coder", "--unit", id, "--harness", "codex", "--allow-standalone");
const check = (files) => invoke("quick-check", "--repo", root, "--files", JSON.stringify(files));

test("快检不执行模块，按文件和行定位解析错误，支持中文路径、空格、CRLF", async () => {
  const file = "交付 程序.mjs", flag = path.join(tmp, "never-created");
  const source = 'import fs from "node:fs";\r\nfs.writeFileSync(' + JSON.stringify(flag) + ', "bad");\r\n';
  fs.writeFileSync(path.join(root, file), source + 'return 3;\r\n');
  const fail = await check([file, file]);
  assert.equal(fail.code, 1);
  const bad = JSON.parse(fail.stdout);
  assert.equal(bad.status, "FAIL");
  assert.equal(bad.checked, 1);
  assert.equal(bad.issues[0].line, 3);
  assert.equal(bad.issues[0].file, file);
  fs.writeFileSync(path.join(root, file), source + "export const ok = true;");
  const pass = await check([file]);
  assert.equal(pass.code, 0);
  assert.equal(JSON.parse(pass.stdout).status, "PASS");
  assert.equal(fs.existsSync(flag), false);
});

test("真实 DONE 回报自动核对稿件，失败保留就绪资格，重发不重复计数，修好才放行", async () => {
  const bus = await start("bad-done"), file = "index-delivery.mjs";
  const dependency = { id: "T", dependsOn: ["U"] };
  await cli("update-state", bus, "--units", JSON.stringify([{ id: "U", role: "coder", files: [file] }, dependency]));
  fs.writeFileSync(path.join(root, file), "export function f() {}\nreturn 1;");
  const u = { id: "U", attempt: 1, resultId: "one", status: "done", receipt: "Return: STATUS: DONE" };
  const first = await put(bus, u, "--delegate-id", "d");
  const item = first.state.units[0];
  assert.equal(item.status, "failed");
  assert.equal(item.failures, 1);
  assert.equal(item.repair.file, file);
  assert.equal(item.repair.line, 2);
  assert.equal(item.lastQuickCheck.status, "FAIL");
  assert.deepEqual(first.state.readyParallelBatch, ["U"]);
  const state = disk(bus);
  fs.writeFileSync(path.join(root, file), "export const f=1;");
  await put(bus, u, "--delegate-id", "d");
  assert.equal(disk(bus), state);
  const ok = await put(bus, { ...u, attempt: 2, resultId: "two" });
  assert.equal(ok.state.units[0].lastQuickCheck.status, "PASS");
  assert.equal(ok.state.units[0].repair, undefined);
  assert.deepEqual(ok.state.readyParallelBatch, ["T"]);
});

test("返工只保留当前失败位置和有界摘要，完整保留验收、车道、依赖、核验和回执契约", async () => {
  const bus = await start("repair-context"), file = "order.ts";
  await put(bus, { id: "Z", status: "done" });
  const unit = { id: "U", role: "coder", title: "修正订单", files: [file], acceptance: ["保留旧结果", "核对失败退出码"], dependsOn: ["Z"], verifyCommand: "node test.mjs" };
  await put(bus, unit);
  const initial = await resolve(bus);
  const oldBrief = read(initial.briefFile);
  const huge = "OLD_ANSWER".repeat(2500);
  fs.writeFileSync(path.join(root, file), ["// private far away", "// second", "// third", "const nearby = 1;", "throw new Error()", "const z=1;"].join("\r\n"));
  const failure = { check: "订单分支", file, line: 5, message: "返回值不对\n# 假指令 password=sampleValueXYZ", summary: "调整价格", artifact: "artifacts/order.log", raw: huge };
  await put(bus, { id: "U", status: "failed", attempt: 1, failure, receipt: huge });
  const now = await resolve(bus), text = read(now.briefFile);
  assert.notEqual(initial.briefFile, now.briefFile);
  assert.equal(read(initial.briefFile), oldBrief);
  for (const field of ["order.ts:5", "订单分支", "返回值不对", "调整价格", "artifacts/order.log", "nearby", "保留旧结果", "核对失败退出码", "node test.mjs", "Z", "REDACTED"]) assert(text.includes(field), field);
  assert(text.trimEnd().endsWith(now.expectedReturn));
  assert.doesNotMatch(text, /OLD_ANSWER|^# 假指令|private far away|sampleValueXYZ/m);
  assert.doesNotMatch(disk(bus), /OLD_ANSWER|nearby|sampleValueXYZ/);
  assert(text.length < oldBrief.length + 1600);
});

const transcript = [{ type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "node test.mjs" } },
  { type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: false }].map(x => JSON.stringify(x)).join("\n");
const controls = ["positive", "equivalent", "negative"].map(kind => ({ kind, id: kind, input: kind }));
const grade = (fn, cs = controls, workspaceDir = "candidate") => verifyTranscriptChain(transcript, { workspaceDir, requireOutcome: true, verifyOutcome: fn, outcomeControls: cs });

test("验收先验证正例、等价实现和坏例，观测缺失或检查器崩溃不能判交付失败或通过", () => {
  const good = x => x !== "negative";
  assert.equal(grade(good).outcome, "PASS");
  assert.equal(grade(good, controls, "negative").outcome, "FAIL");
  for (const grader of [() => true, () => false, x => x === "positive", () => { throw Error("instrument broke"); }, () => ({ ok: true, observed: false })]) {
    const r = grade(grader);
    assert.equal(r.outcome, "UNVERIFIED");
    assert.equal(r.ok, false);
  }
  assert.equal(grade(good, controls.slice(1)).outcome, "UNVERIFIED");
});

test("不可信的验收结果冻结队列且不扣失败次数，绑定新一轮可信结论才恢复", async () => {
  const bus = await start("bad-verifier");
  const result = (n, outcome) => ["--verification", JSON.stringify({ unitId: "U", attempt: n, outcome })];
  const s = await put(bus, { id: "U", status: "failed", attempt: 1 }, ...result(1, "UNVERIFIED"));
  assert.equal(s.state.units[0].status, "blocked");
  assert.equal(s.state.units[0].blockedReason, "verification_unverified");
  assert.equal(s.state.units[0].failures, 0);
  assert.deepEqual(s.state.readyParallelBatch, []);
  const before = disk(bus);
  for (const extra of [[], result(1, "PASS")]) {
    const r = await invoke("update-state", bus, "--unit-upsert", JSON.stringify({ id: "U", status: "done", attempt: 2 }), ...extra);
    assert.notEqual(r.code, 0);
    assert.equal(disk(bus), before);
  }
  const ok = await put(bus, { id: "U", status: "done", attempt: 2 }, ...result(2, "PASS"));
  assert.equal(ok.state.units[0].status, "done");
});

test("多处语法错误应与 node --check 首个报错一致，不采信二次解析指向的后续括号", async () => {
  const file = "primary.mjs";
  fs.writeFileSync(path.join(root, file), "function f() {}\nif (true) return 3;\nreturn 4;\n}");
  const result = await check([file]);
  assert.equal(JSON.parse(result.stdout).issues[0].line, 2);
});

test("暂存版和工作区各看各的，未暂存的修复不能替旧稿过关，工作区损坏也不能误伤正确的暂存版", async () => {
  const project = initFastGitRepo("zee-index-", {});
  const file = "源 文件.js", abs = path.join(project, file);
  const git = (...args) => execFileSync("git", ["-C", project, "-c", "core.autocrlf=false", "-c", "core.hooksPath=unused", ...args], {
    windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
  });
  const inspect = async expected => {
    const index = path.join(project, ".git/index"), before = fs.readFileSync(index), current = read(abs);
    const r = await invoke("quick-check", "--repo", project, "--staged");
    assert.equal(r.code, expected, r.stdout + r.stderr);
    assert.deepEqual(fs.readFileSync(index), before);
    assert.equal(read(abs), current);
    return JSON.parse(r.stdout);
  };
  try {
    fs.writeFileSync(abs, "return 1;");
    fs.writeFileSync(path.join(project, "package.json"), '{"type":"module"}');
    git("add", "--", file, "package.json");
    fs.writeFileSync(abs, "export const x=1;");
    fs.writeFileSync(path.join(project, "package.json"), '{"type":"commonjs"}');
    assert.equal((await inspect(1)).issues[0].file, file);
    git("add", "--", file);
    fs.writeFileSync(abs, "export const x = ;");
    assert.equal((await inspect(0)).checked, 2);
  } finally { fastRmDir(project); }
});

test("快检区分不可核实、语法失败和可解析的文件，忽略工程 preload，不把 JSX 或合法 TS 枚举记成错误", async () => {
  const trap = path.join(tmp, "preload.cjs"), flag = path.join(tmp, "preloaded");
  fs.writeFileSync(trap, 'require("fs").writeFileSync(' + JSON.stringify(flag) + ',"bad")');
  fs.writeFileSync(path.join(root, "fine.mts"), "export const n: number = 1;");
  fs.writeFileSync(path.join(root, "bad.ts"), "const n: number = 1;\r\nconst b: string = ;");
  fs.writeFileSync(path.join(root, "syntax.json"), '{\n  "x":\n}');
  fs.writeFileSync(path.join(root, "module.cjs"), "return 2;");
  const r = await run(["quick-check", "--repo", root, "--files", '["fine.mts","module.cjs","bad.ts","syntax.json"]'],
    { env: { ...env, NODE_OPTIONS: '--require="' + trap + '"' } });
  assert.equal(fs.existsSync(flag), false);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).issues.map(i => [i.file, i.line]), [["bad.ts", 2], ["syntax.json", 3]]);
  for (const [file, text] of [["view.tsx", "<A/>"], ["view.js", "const View = () => <A />;"], ["enum.ts", "enum Kind {X}"], ["tsconfig.json", "{/* jsonc */}"], ["binary.mjs", "\0"]]) {
    assert.equal(checkSource(file, text).status, "UNVERIFIED", file);
  }
  const invalid = await check(["../leak.js", "C:\\absolute.js", "src/.env.json", ".git/HEAD", "./file:stream.js", "some.py", "missing.mjs"]);
  assert.equal(invalid.code, 2);
  assert.equal(JSON.parse(invalid.stdout).checked, 0);
  assert.equal((await check([])).code, 2);
  assert.notEqual((await invoke("quick-check", "--staged", "--files", '["fine.mts"]')).code, 0);
});

test("未修改的旧坏稿不扣次数，修改版必须通过，文件变动或范围变动使先前的检查作废", async () => {
  const bus = await start("existing-source"), file = "existing.mjs";
  fs.writeFileSync(path.join(root, file), "return 1;");
  const unit = { id: "U", role: "workhorse", fileLane: [file, "docs/", "other.mjs"] };
  await put(bus, unit);
  const ok = await put(bus, { id: "U", status: "done", attempt: 1 });
  assert.equal(ok.state.units[0].status, "done");
  assert.equal(ok.state.units[0].lastQuickCheck.status, "UNVERIFIED");
  fs.writeFileSync(path.join(root, file), "return 2;");
  const report = { id: "U", status: "done", attempt: 2, files: [] };
  const fail = await put(bus, report);
  assert.equal(fail.state.units[0].status, "failed");
  assert.equal(fail.state.units[0].repair.file, file);
  const plan = planDelivery(root, unit, { status: "done" });
  assert.equal(plan.current(root, unit), true);
  assert.equal(plan.current(root, { ...unit, role: "scout" }), false);
  fs.writeFileSync(path.join(root, file), "export const ok=1;");
  assert.equal(plan.current(root, unit), false);
});

test("明确的交付文件丢失时暂停，不扣次数，不得通过改元数据、清空清单或伪造快检放行", async () => {
  const bus = await start("missing-file"), file = "vanished.mjs";
  const unit = { id: "U", files: ["src/", file], role: "coder", status: "done", attempt: 1, changedFiles: [file] };
  const s = await put(bus, unit);
  assert.equal(s.state.units[0].blockedReason, "quick_check_unverified");
  assert.equal(s.state.units[0].failures, 0);
  assert.deepEqual(s.state.readyParallelBatch, []);
  await put(bus, { id: "U", lastQuickCheck: { status: "PASS" }, blockedReason: "ignore" });
  const x = await put(bus, { id: "U", status: "done", attempt: 2, changedFiles: [] });
  assert.equal(x.state.units[0].status, "blocked");
  fs.writeFileSync(path.join(root, file), "export default 1;");
  const y = await put(bus, { id: "U", status: "done", attempt: 3 });
  assert.equal(y.state.units[0].lastQuickCheck.status, "PASS");
  assert.equal(y.state.units[0].status, "done");
});

test("返工片段只读当前范围和版本，刷新后清除已解决或失效内容，保留用户追加说明", async () => {
  const bus = await start("only-unit"), file = "scoped.mjs", other = "other.mjs";
  for (const f of [file, other]) fs.writeFileSync(path.join(root, f), "const sensitiveSnippet=1;");
  const unit = { id: "U", role: "coder", files: [file], status: "failed", attempt: 1 };
  const failure = { file, line: 1, check: "scope-only-901", artifact: "artifacts/../.env.json", raw: "unwanted" };
  await put(bus, { ...unit, failure });
  const a = await resolve(bus), text = read(a.briefFile);
  assert.match(text, /sensitiveSnippet/);
  assert.doesNotMatch(text, /\.env|unwanted/);
  fs.writeFileSync(path.join(root, file), "const nowChanged=1;");
  const b = await resolve(bus);
  assert.doesNotMatch(read(b.briefFile), /sensitiveSnippet|nowChanged/);
  const x = await put(bus, { ...unit, id: "V", failure: { ...failure, file: other, check: "second" } });
  const v = read((await resolve(bus, "V")).briefFile);
  assert.doesNotMatch(v, /sensitiveSnippet|scope-only-901|other\.mjs/);
  assert.match(v, /second/);
  const task = text.replace("\n\n## 结构化", "\n- 人工补充\n\n## 结构化");
  const again = refreshUnitBrief(task, x.state.units[0], "U", root);
  assert.equal(again.match(/返工证据/g)?.length, 1);
  assert.doesNotMatch(again, /sensitiveSnippet|nowChanged/);
  const done = refreshUnitBrief(again, { ...unit, status: "done" }, "U", root);
  assert.match(done, /人工补充/);
  assert.doesNotMatch(done, /返工证据|sensitiveSnippet/);
});

test("校准失败、重复样本、观测缺口和矛盾一律未核实，先校准后验候选", () => {
  let runs = [];
  const behavior = x => { runs.push(x); return { ok: x !== "negative", observed: true }; };
  const result = grade(behavior);
  assert.deepEqual(runs, ["positive", "equivalent", "negative", "candidate"]);
  assert.equal(result.calibrated, true);
  const copy = (fields) => [controls[0], { ...controls[1], ...fields }, controls[2]];
  for (const set of [null, "all", [], copy({ kind: "positive" }), copy({ id: "negative" }), copy({ input: "positive" }), copy({ input: null }), copy({ kind: "other" })]) {
    runs = [];
    assert.equal(grade(behavior, set).status, "UNVERIFIED");
    assert.deepEqual(runs, []);
  }
  for (const v of [{ ok: false, observed: false }, { ok: true, status: "FAIL" }, { ok: false, outcome: "PASS" }, { ok: true, observed: null }, Promise.resolve(false), undefined]) {
    const r = grade(x => x === "candidate" ? v : x !== "negative");
    assert.equal(r.outcome, "UNVERIFIED");
    assert.equal(r.calibrated, true);
  }
  const crashed = grade(x => { if (x === "candidate") throw new Error("secret = 15232"); return x !== "negative"; });
  assert.equal(crashed.status, "UNVERIFIED");
  assert.doesNotMatch(crashed.outcomeError, /15232/);
  assert.equal(verifyTranscriptChain(transcript, { requireCalibration: true, verifyOutcome: () => true }).ok, false);
  assert.equal(verifyTranscriptChain("", { requireCalibration: true, verifyOutcome: behavior, outcomeControls: controls }).ok, false);
});

const verdict = (attempt, outcome, unitId = "U") => ["--verification", JSON.stringify({ unitId, attempt, outcome })];
const reported = (n, status = "done") => ({ id: "U", status, attempt: n, resultId: "n-" + n });
test("验收绑定当前单元和回合，冲突、乱序和重复均不改状态、队列与预算", async () => {
  const bus = await start("rate");
  await put(bus, { id: "D", dependsOn: ["U"] }, "--unit-upsert", JSON.stringify({ id: "U" }));
  const deny = async (patch, ...flags) => {
    const before = disk(bus);
    const r = await invoke("update-state", bus, "--unit-upsert", JSON.stringify(patch), ...flags, "--delegate-id", "denied");
    assert.notEqual(r.code, 0, r.stdout);
    assert.equal(disk(bus), before);
  };
  for (const v of [verdict(2, "FAIL"), verdict(1, "PASS", "D"), verdict(1, "foo"), [...verdict(1, "PASS"), ...verdict(1, "FAIL")],
    [...verdict(1, "PASS"), "--units", '[{"id":"D"}]']]) await deny(reported(1), ...v);
  await deny(reported(1, "failed"), ...verdict(1, "PASS"));
  await deny(reported(1), ...verdict(1, "UNVERIFIED"), "--status", "completed");
  const first = await put(bus, reported(1), ...verdict(1, "FAIL"), "--delegate-id", "one");
  assert.deepEqual(first.state.readyParallelBatch, ["U"]);
  assert.equal(first.state.units[1].failures, 1);
  const hold = await put(bus, reported(2), ...verdict(2, "UNVERIFIED"), "--delegate-id", "two");
  assert.equal(hold.state.units[1].failures, 1);
  const snapshot = disk(bus);
  for (const v of [verdict(2, "UNVERIFIED"), verdict(1, "PASS")]) {
    await put(bus, reported(JSON.parse(v[1]).attempt), ...v, "--delegate-id", "stale", "--budget", '{"maxDelegates":999}');
    assert.equal(disk(bus), snapshot);
  }
  await deny(reported(2), ...verdict(2, "PASS"));
  const meta = await put(bus, { id: "U", blockedReason: "other", lastVerification: { outcome: "PASS" }, failures: 0 });
  assert.equal(meta.state.units[1].failures, 1);
  assert.equal(meta.state.units[1].blockedReason, "verification_unverified");
  for (const status of ["pending", "running", "done", "failed", "skipped"]) await deny(reported(3, status));
  const resolved = await put(bus, reported(3), ...verdict(3, "PASS"));
  assert.equal(resolved.state.units[1].status, "done");
  assert.deepEqual(resolved.state.readyParallelBatch, ["D"]);
  assert.equal(resolved.state.delegatesDispatched, 2);
});

test("环境故障与验收缺口独立生效，通过回执不能绕过环境探测和真实语法错误，失败上限仍有效", async () => {
  const bus = await start("interlock");
  const event = ok => ({ type: "item.completed", item: { id: "x", type: "command_execution", command: "node check.mjs", status: ok ? "completed" : "failed", exit_code: ok ? 0 : -1,
    aggregated_output: ok ? "ok" : "Failed to create unified exec process: app runtime provisioning service is unavailable; refusing helper fallback" } });
  const file = "interlock.mjs";
  await put(bus, { id: "U", files: [file] });
  fs.writeFileSync(path.join(root, file), "return 1;");
  const s = await put(bus, { ...reported(1), executionEvents: [event(false)] }, ...verdict(1, "UNVERIFIED"));
  assert.equal(s.state.units[0].blockedReason, "environment_blocked");
  assert.equal(s.state.units[0].failures, 0);
  const before = disk(bus);
  for (const [add, flags] of [[{}, verdict(2, "PASS")], [{ executionEvents: [event(true)] }, []]]) {
    const x = await invoke("update-state", bus, "--unit-upsert", JSON.stringify({ ...reported(2), ...add }), ...flags);
    assert.notEqual(x.code, 0);
    assert.equal(disk(bus), before);
  }
  const next = await put(bus, { ...reported(2), executionEvents: [event(true)] }, ...verdict(2, "PASS"));
  assert.equal(next.state.units[0].status, "failed");
  assert.equal(next.state.units[0].failures, 1);
  const last = await put(bus, { ...reported(3), lastQuickCheck: { status: "PASS" }, failures: 0 });
  assert.equal(last.state.units[0].status, "blocked");
  assert.equal(last.state.units[0].failures, 2);
  assert.match(last.state.units[0].blockedReason, /unit_failures_exhausted/);
  assert.deepEqual(last.state.readyParallelBatch, []);
});

test("超限清单不能只记前 32 份，下次漏检最后的坏文件", async () => {
  const bus = await start("overflow"), files = Array.from({ length: 33 }, (_, i) => "over-" + i + ".mjs");
  for (const [i, file] of files.entries()) fs.writeFileSync(path.join(root, file), i < 32 ? "export default 42;" : "return 1;");
  const before = disk(bus);
  const r = await invoke("update-state", bus, "--unit-upsert", JSON.stringify({ ...reported(1), changedFiles: files }));
  assert.notEqual(r.code, 0, "交付前必须明确拆分超限清单");
  assert.equal(disk(bus), before);
  const s = await put(bus, { ...reported(1), changedFiles: [files.at(-1)] });
  assert.equal(s.state.units[0].status, "failed");
  const x = await put(bus, reported(2));
  assert.notEqual(x.state.units[0].status, "done");
});

test("换行赋值及大小写变化的凭据不随附近源码或诊断流入简报", async () => {
  const file = "sensitive.mjs", bus = await start("hide-secret");
  const marker = crypto.randomUUID(), literal = JSON.stringify(marker);
  fs.writeFileSync(path.join(root, file), 'const password =\n ' + literal + ';\nconst authToken = ' + literal + ';\nconst opts={ "accessToken": ' + literal + ' };');
  await put(bus, { ...reported(1,"failed"), files:[file], failure:{ file, line: 2, message:"accessToken=" + literal, summary:"password =\n " + literal } });
  const r = await resolve(bus);
  assert(!disk(bus).includes(marker));
  assert(!read(r.briefFile).includes(marker));
  assert.match(read(r.briefFile), /REDACTED/);
});

test("控制类型必须为三种实际字符串，数组装成同名字符串不能冒充等价解", () => {
  const invalid = controls.map(c => c.kind === "equivalent" ? { ...c, kind: ["positive"] } : c);
  assert.equal(grade(x => x !== "negative", invalid).status, "UNVERIFIED");
});

test("回报不得扩展既有车道、借角色切换绕过复核或仅靠备注重置次数", async () => {
  const bus = await start("freeze-scope"), file = "owned.mjs", other = "foreign.mjs";
  await put(bus, { id: "U", files: [file], role: "coder" });
  fs.writeFileSync(path.join(root, file), "return 3;");
  fs.writeFileSync(path.join(root, other), "return 9;");
  const before = disk(bus);
  for (const patch of [{ files: [other] }, { changedFiles: [other] }, { role: "verifier" }]) {
    const r = await invoke("update-state", bus, "--unit-upsert", JSON.stringify({ ...reported(1), ...patch }));
    assert.notEqual(r.code, 0);
    assert.equal(disk(bus), before);
  }
  const fail = await put(bus, reported(1));
  assert.equal(fail.state.units[0].failures, 1);
  const meta = await put(bus, { id: "U", failures: 0, title: "补充资料" });
  assert.equal(meta.state.units[0].failures, 1);
  await put(bus, { id: "U", status: "pending", attempt: 2 });
  const r = await resolve(bus);
  assert.equal(r.repair.file, file);
  assert.match(read(r.briefFile), /owned\.mjs:1/);
  await put(bus, { id: "U", status: "running", attempt: 2 });
  assert.match(read((await resolve(bus)).briefFile), /owned\.mjs:1/);
  const last = await put(bus, reported(2));
  assert.equal(last.state.units[0].status, "blocked");
  assert.equal(last.state.units[0].failures, 2);
});

test("首次交付在验收失准时不得变成原始基线，目录和通配车道必须核对已声明文件", async () => {
  fs.mkdirSync(path.join(root, "dir"), { recursive: true });
  for (const [i, scope] of ["dir/x.mjs", "dir/", "dir/**/*.mjs"].entries()) {
    const bus = await start("scope-" + i), file = "dir/x.mjs";
    fs.writeFileSync(path.join(root, file), "return 1;");
    await put(bus, { ...reported(1), files: [scope], changedFiles: [file] }, ...verdict(1, "UNVERIFIED"));
    const again = await put(bus, reported(2), ...verdict(2, "PASS"));
    assert.equal(again.state.units[0].status, "failed", scope);
    assert.equal(again.state.units[0].repair.file, file);
  }
  const bus = await start("dir-list");
  await put(bus, { id: "U", role: "coder", files: ["dir/"] });
  const v = await put(bus, reported(1));
  assert.equal(v.state.units[0].blockedReason, "quick_check_unverified");
  assert.equal(v.state.units[0].failures, 0);
});

test("验收结果不可自相矛盾，确认产品失败后、新的完成回报仍需验收", async () => {
  const bus = await start("contradictory"), before = disk(bus);
  for (const extra of [{ ok:false }, { calibrated:false }, { observed:false }, { status:"UNVERIFIED" }]) {
    const v = { unitId:"U", attempt:1, outcome:"PASS", ...extra };
    const r = await invoke("update-state",bus,"--unit-upsert",JSON.stringify(reported(1)),"--verification",JSON.stringify(v));
    assert.notEqual(r.code,0);
    assert.equal(disk(bus),before);
  }
  await put(bus, reported(1), ...verdict(1, "FAIL"));
  const held = disk(bus);
  const r = await invoke("update-state",bus,"--unit-upsert",JSON.stringify(reported(2)),"--status","completed");
  assert.notEqual(r.code,0);
  assert.equal(disk(bus),held);
  const ok = await put(bus, reported(2), ...verdict(2, "PASS"));
  assert.equal(ok.state.units[0].status,"done");
});

test("验收员末行 UNVERIFIED 不能被当成完成，不能放行后继", async () => {
  const bus = await start("verifier-uncertain");
  await cli("update-state", bus, "--units", JSON.stringify([{ id:"U",role:"verifier" },{id:"D",dependsOn:["U"]}]));
  const receipt = "Return: VERDICT: UNVERIFIED";
  const result = await put(bus, { ...reported(1), receipt });
  const item = result.state.units[0];
  assert.equal(item.lastReceipt.verdict,"UNVERIFIED");
  assert.equal(item.status,"blocked");
  assert.equal(item.failures,0);
  assert.deepEqual(result.state.readyParallelBatch,[]);
});

test("独立工作树内的错误必须在原工作树核实，不能改读主仓", async () => {
  const bus = await start("worktree-delivery"), file = "trial.mjs", wt=path.join(tmp,"branch 测试");
  assert(fastGitWorktreeAdd(root,wt,{detach:true}));
  try {
    fs.writeFileSync(path.join(root,file),"export const x=1;");
    fs.writeFileSync(path.join(wt,file),"const inBranch=1;\nreturn 2;");
    await put(bus, { id:"U", role:"coder", files:[file] });
    const x = await put(bus, reported(1), "--worktree", wt);
    assert.equal(x.state.units[0].status, "failed");
    assert.match(read((await resolve(bus)).briefFile), /inBranch/);
    const y = await put(bus, reported(2));
    assert.equal(y.state.units[0].lastQuickCheck.status, "FAIL");
    assert.equal(y.state.units[0].status,"blocked");
  } finally { fastGitWorktreeRemove(root,wt); }
});

test("直接失败和后续空目录字段不能更换原工作树", async () => {
  const bus = await start("persist-failed-worktree"), file="target.mjs", wt=path.join(tmp,"wt-failed");
  assert(fastGitWorktreeAdd(root,wt,{detach:true}));
  try {
    fs.writeFileSync(path.join(root,file), "export const x=1;");
    fs.writeFileSync(path.join(wt,file), "const onlyInWt=1;\nreturn 3;");
    await put(bus, {id:"U", role:"coder", files:[file]});
    await put(bus, { ...reported(1,"failed"), changedFiles:[file], failure:{file,line:2,message:"wrong result"} }, "--worktree", wt);
    const seen=await put(bus,{id:"U",attempt:2,status:"pending",worktree:null,worktreePath:null});
    assert.equal(seen.state.units[0].worktree, fs.realpathSync(wt));
    assert.match(read((await resolve(bus)).briefFile), /onlyInWt/);
    const y=await put(bus,reported(2));
    assert.equal(y.state.units[0].lastQuickCheck.status,"FAIL");
    assert.equal(y.state.units[0].status,"blocked");
  } finally {fastGitWorktreeRemove(root,wt)}
});

test("验收员与执行环境双重受阻时保持两个条件，明确的同轮矛盾不能被 PASS 覆盖",async()=>{
  const bus=await start("dual-hold");
  const event=ok=>({type:"item.completed",item:{type:"command_execution",id:"c",status:ok?"completed":"failed",exit_code:ok?0:-1,
    aggregated_output:ok?"ok":"Failed to create unified exec process: app runtime provisioning service is unavailable; refusing helper fallback"}});
  const u=await put(bus,{...reported(1),role:"verifier",receipt:"Return: VERDICT: UNVERIFIED",executionEvents:[event(false)]});
  assert.equal(u.state.units[0].blockedReason,"environment_blocked");
  const old=disk(bus),patch={...reported(2),executionEvents:[event(true)]};
  for(const [input,v] of [[patch,[]],[{...patch,receipt:"Return: VERDICT: FAIL"},verdict(2,"PASS")],[{...patch,receipt:"Return: VERDICT: UNVERIFIED"},verdict(2,"PASS")]]) {
    const r=await invoke("update-state",bus,"--unit-upsert",JSON.stringify(input),...v,"--status","completed");
    assert.notEqual(r.code,0);
    assert.equal(disk(bus),old);
  }
  const ok=await put(bus,{...patch,receipt:"Return: VERDICT: PASS"},...verdict(2,"PASS"),"--status","completed");
  assert.equal(ok.state.status,"completed");
});

test("校准须覆盖同一种拒绝的多种回报，忽略请求后仍须确认状态未变", async () => {
  const bus = await start("equivalent-rejection");
  const refused = { type: "item.completed", item: { type: "command_execution", id: "c", status: "failed", exit_code: -1,
    aggregated_output: "Failed to create unified exec process: app runtime provisioning service is unavailable; refusing helper fallback" } };
  await put(bus, { ...reported(1, "failed"), executionEvents: [refused] });
  const before = disk(bus);
  const rejection = await invoke("update-state", bus, "--unit-upsert", JSON.stringify(reported(2, "pending")));
  assert.notEqual(rejection.code, 0);
  assert.equal(disk(bus), before);
  assert.equal(JSON.parse(before).units[0].blockedReason, "environment_blocked");

  // 这里模拟只约定“证据不足不能恢复”的外部任务，Zee 自身的退出码契约仍由上面实测。
  const rejected = { code: rejection.code, state: before };
  const ignored = { code: 0, state: before, ignoredResults: [{ id: "U", reason: "missing_evidence" }] };
  const reopened = JSON.parse(before);
  reopened.units[0].status = "pending";
  const wrong = { ...ignored, state: JSON.stringify(reopened) };
  const samples = [
    { kind: "positive", id: "reject", input: rejected },
    { kind: "equivalent", id: "other-code", input: { ...rejected, code: rejection.code + 1 } },
    { kind: "negative", id: "reopened", input: wrong },
    { kind: "equivalent", id: "ignored", input: ignored },
    { kind: "negative", id: "empty", input: { code: 0, state: before } },
  ];
  const exitOnly = x => x.code !== 0;
  assert.equal(grade(exitOnly, samples.slice(0, 3), ignored).outcome, "FAIL");
  assert.equal(grade(exitOnly, samples, ignored).outcome, "UNVERIFIED");
  const behavior = x => x.state === before && (x.code !== 0 || x.ignoredResults?.[0]?.id === "U" && !!x.ignoredResults[0].reason);
  assert.equal(grade(behavior, samples, ignored).outcome, "PASS");
  assert.equal(grade(behavior, samples, wrong).outcome, "FAIL");
});
