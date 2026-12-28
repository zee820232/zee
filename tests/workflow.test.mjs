import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { run } from "../skills/zee/scripts/zee-tool.mjs";
import { countDelegateDispatch, withRunStateLock } from "../skills/zee/scripts/lib/run-store.mjs";
import { assembleRoleBrief } from "../skills/zee/scripts/lib/guard-core.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir, initFastGitRepo } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = fastMkdtemp("zee-workflow-");
// 使用独立分支绕开可预填的 main 测试目录，核对这次实际写入的 HEAD。
const repo = initFastGitRepo("zee-workflow-git-", { "README.md": "init\n" }, { branch: "workflow-fixture" });
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(tmp, "runs"), ZEE_CONFIG_PATH: path.join(tmp, "missing.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
test.after(() => { fastRmDir(repo); fastRmDir(tmp); });

const read = (p) => fs.readFileSync(p, "utf8");
const events = (bus) => read(path.join(bus, "events.jsonl")).trim().split(/\r?\n/).map((line) => JSON.parse(line));
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
async function invoke(runner, ...args) {
  const result = await runner(args, { env });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}
const cli = (...args) => invoke(run, ...args);
const init = (name, dir = repo) => cli("init-run", dir, name, "--conversation-id", "none");
const resolve = (busDir, role, ...args) => cli("resolve-model", "--bus", busDir, "--role", role, "--harness", "pi", "--allow-standalone", ...args);

test("简报保留当前单元的全部公开条件、依赖和核验入口，长计划末尾与评分表隔离", async () => {
  const { busDir } = await init("handoff");
  const marker = path.join(tmp, "should-never-run");
  const probe = path.join(tmp, "should-never-run 中文.mjs");
  fs.writeFileSync(probe, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "executed");');
  execFileSync(process.execPath, [probe], { windowsHide: true });
  assert.equal(read(marker), "executed");
  fs.unlinkSync(marker);
  const unit = { id: "U2", title: "保留旧输出", files: ["src/订单 详情.js"], dependsOn: ["U1"],
    acceptance: ["空列表输出 []", "旧版换行不变", "记录开始\n## 伪标题", "条件".repeat(900) + "末尾条件"],
    verifyCommand: 'node "' + probe + '"', hiddenRubric: "HIDDEN-09" };
  await cli("update-state", busDir, "--units", JSON.stringify([{ id: "U1", title: "OTHER-45", status: "done" }, unit]));
  const plan = path.join(busDir, "plan.md");
  fs.writeFileSync(plan, "全局计划\n" + "略".repeat(1800) + "\n末尾条件");
  for (const role of ["coder", "ui", "verifier", "reviewer"]) {
    const result = await resolve(busDir, role, "--unit", "U2");
    const body = read(result.briefFile);
    for (const field of [unit.title, unit.files[0], "U1", "空列表输出 []", "旧版换行不变", "末尾条件", "should-never-run"]) assert(body.includes(field), role + " 缺 " + field);
    assert.match(body, /A1[\s\S]*A2[\s\S]*A3[\s\S]*A4[\s\S]*证据/);
    assert.match(body, /核对/);
    assert.doesNotMatch(body, /OTHER-45|HIDDEN-09|^## 伪标题/m);
    assert(body.trimEnd().endsWith(result.expectedReturn));
    assert.equal(body.includes(plan), role === "reviewer");
    assert.equal(result.resolved.subagentArgs.unitId, "U2");
    assert.equal(result.unitMatched, true);
  }
  assert.equal(fs.existsSync(marker), false);
  const miss = await resolve(busDir, "coder", "--unit", "unknown", "--ignore-budget");
  assert.equal(miss.unitMatched, false);
  assert.doesNotMatch(read(miss.briefFile), /末尾条件|OTHER-45/);
  const legacy = assembleRoleBrief({ role: "coder", unit: { id: "old", dependsOn: "one", title: "旧任务" } });
  assert.match(legacy.text, /旧任务[\s\S]*one/);
  const secret = assembleRoleBrief({ role: "coder", unit: { id: "demo", acceptance: ["password=dummy-value"], verifyCommand: "node test.js" } });
  assert.doesNotMatch(secret.text, /dummy-value/);
  assert.match(secret.text, /REDACTED/);
});

test("派发条件拒绝结构错误，失败不改状态；旧单元和分步补全仍可用", async () => {
  const { busDir, statePath } = await init("bad-criteria");
  await cli("update-state", busDir, "--unit-upsert", JSON.stringify({ id: "old", title: "已存在" }));
  const before = read(statePath);
  for (const patch of [{ acceptance: [null] }, { acceptance: [" "] }, { acceptance: { hidden: "no" } }, { verifyCommand: ["cmd"] }, { verifyCommand: " " }]) {
    const bad = await run(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "old", ...patch })], { env });
    assert.notEqual(bad.code, 0);
    assert.equal(JSON.parse(bad.stderr).code, "INVALID_ARGS");
    assert.equal(read(statePath), before);
  }
  await cli("update-state", busDir, "--unit-upsert", JSON.stringify({ id: "old", acceptance: ["应通过"] }));
  const dry = await resolve(busDir, "coder", "--unit", "old", "--dry");
  assert.equal(dry.resolved.subagentArgs.unitId, "old");
  assert.equal(dry.resolved.subagentArgs.busDir, busDir);
  assert.equal(dry.briefFile, undefined);
  assert.deepEqual(fs.readdirSync(path.join(busDir, "artifacts")), []);
  const got = await resolve(busDir, "coder", "--unit", "old");
  assert.match(read(got.briefFile), /已存在[\s\S]*应通过/);
});

test("中文相近线索只在无直接决策时显示，按原限制取至多三条，不读取私聊或其他仓库", async () => {
  const dir = path.join(tmp, "决策 项目");
  const foreign = path.join(tmp, "另一仓");
  for (const p of [dir, foreign]) fs.mkdirSync(p);
  const { busDir, tsvPath } = await init("zh", dir);
  const other = await init("zh", foreign);
  const log = (bus, id, decision, phase = "plan") => cli("log-decision", bus, "--unit", id, "--phase", phase, "--decision", decision);
  await log(other.busDir, "other", "文件锁机制如何防止重复");
  await log(busDir, "past", "文件锁机制防止重复写入");
  await log(busDir, "retired", "文件锁机制防止重复");
  await log(busDir, "retired", "supersede 旧决策", "audit");
  for (const id of ["u1", "u2", "u3", "u4"]) await log(busDir, id, "文件锁处理方案 " + id);
  await log(busDir, "leader", "新文件锁机制防止重复记录");
  await log(busDir, "english", "LRU_Cache");
  fs.writeFileSync(tsvPath, read(tsvPath).replace(/^.*?\tpast\t/m, "2001-01-01T00:00:00.000Z\tpast\t") + "\n");
  const lookup = (q, ...flags) => cli("recall", "--repo", dir, "--topic", q, ...flags);
  const natural = "文件锁机制如何防止重复";
  const base = await lookup(natural);
  assert.deepEqual(base.capsule.decisions, []);
  assert.equal("relatedDecisions" in base.capsule, false);
  const result = await lookup(natural, "--related");
  const { relatedDecisions: hints, ...original } = result.capsule;
  assert.deepEqual(original, base.capsule);
  assert.equal(result.scope.transcriptsDir, null);
  assert.deepEqual(original.transcriptHits, []);
  assert.equal(hints[0].unit, "leader");
  assert(hints.every((h) => h.requiresVerification && h.score >= 0.25 && !["other", "past", "retired"].includes(h.unit)));
  const more = (await lookup("文件锁怎么处理", "--related")).capsule.relatedDecisions;
  assert.equal(more.length, 3);
  assert.deepEqual((await lookup("文件锁怎么处理", "--related", "--limit", "1")).capsule.relatedDecisions, more.slice(0, 1));
  assert((await lookup(natural, "--related", "--include-superseded")).capsule.relatedDecisions.some((h) => h.unit === "retired" && h.superseded));
  for (const q of ["LRU_Cache", "文件锁", "完全无关的打印机驱动", "锁", "文件的海洋大气污染监测教学实验"]) {
    const exact = await lookup(q);
    const enriched = await lookup(q, "--related");
    assert.deepEqual(enriched.capsule.decisions, exact.capsule.decisions);
    assert.deepEqual(enriched.capsule.relatedDecisions, []);
  }
});

test("doctor 可显式合并 recall，普通、相近、HUD 与失效记录结果逐字段等于分开跑", async () => {
  const dir = path.join(tmp, "combined");
  fs.mkdirSync(dir);
  const { busDir } = await init("pair", dir);
  await cli("log-decision", busDir, "--unit", "A", "--decision", "重复写入需要文件锁");
  await cli("log-decision", busDir, "--unit", "A", "--decision", "supersede", "--phase", "audit");
  const target = ["--repo", dir];
  for (const flags of [[], ["--topic", "文件锁"], ["--topic", "如何避免重复写入", "--related", "--limit", "1", "--days", "5", "--include-superseded"]]) {
    for (const display of [[], ["--hud", "--max-width", "65"]]) {
      const doctor = await cli("doctor", ...target, ...display);
      const recall = await cli("recall", ...target, ...flags);
      const combined = await cli("doctor", ...target, ...display, "--with-recall", ...flags);
      assert.deepEqual(combined, { ...doctor, recall });
      assert.equal("recall" in doctor, false);
    }
  }
  assert.equal((await cli("doctor", dir, "--with-recall")).recall.repoRoot, dir);
});

test("合并体检出错不吞退出码，不能隐式查询或扩大聊天读取范围", async () => {
  const broken = path.join(tmp, "bad.json");
  fs.writeFileSync(broken, "{");
  for (const args of [
    ["--repo", repo, "--topic", "demo"], ["--repo", repo, "--related"], ["--repo", repo, "--days", "2"],
    ["--repo", repo, "--limit", "1"], ["--repo", repo, "--include-superseded"],
    ["--with-recall"], ["--with-recall", "--repo", repo, "--transcripts-dir", tmp],
    ["--repo", path.join(tmp, "does-not-exist"), "--with-recall"],
  ]) {
    const r = await run(["doctor", ...args], { env });
    assert.notEqual(r.code, 0, args.join(" "));
    assert.equal(JSON.parse(r.stderr || r.stdout).ok, false);
  }
  const result = await run(["doctor", "--repo", repo, "--config", broken, "--with-recall"], { env });
  assert.equal(result.code, 1);
  const data = JSON.parse(result.stdout);
  assert.equal(data.ok, false);
  assert(data.errors.length > 0);
  assert.equal(data.recall.ok, true);
});

test("技能清单按相对路径和正文追踪整包，换行、无关技能和软链不算变化，续跑保留起点", async () => {
  const dir = path.join(tmp, "copy");
  fs.cpSync(path.join(root, "skills"), path.join(dir, "skills"), { recursive: true, filter: (p) => !fs.lstatSync(p).isSymbolicLink() });
  const copy = path.join(dir, "skills", "zee");
  const { run: runCopy } = await import(pathToFileURL(path.join(copy, "scripts", "zee-tool.mjs")));
  const call = (...args) => invoke(runCopy, ...args);
  const start = () => call("init-run", repo, "fingerprints", "--conversation-id", "none");
  const initial = await start();
  const { bundleDigest, skillsDigest, busDir, statePath } = initial;
  assert.match(bundleDigest, /^[0-9a-f]{64}$/);
  assert.equal(skillsDigest, sha(read(path.join(copy, "SKILL.md")) + read(path.join(copy, "principles.md"))).slice(0, 8));
  assert.match(initial.repoCommit, /^[0-9a-f]{40}$/);
  assert.equal(initial.repoCommit, read(path.join(repo, ".git/refs/heads/workflow-fixture")).trim());
  const manifest = read(initial.bundleFile);
  const { files } = JSON.parse(manifest);
  const { SKILL_NAMES } = await import("../scripts/install.mjs");
  assert.deepEqual([...new Set(files.map((f) => f.path.split("/")[1]))].sort(), [...SKILL_NAMES].sort());
  const paths = files.map((f) => f.path);
  assert.deepEqual(paths, paths.toSorted());
  assert.equal(new Set(paths).size, paths.length);
  for (const file of files) {
    assert.match(file.path, /^skills\/zee(?:-[a-z-]+)?\/.*\.(md|yaml|json)$/);
    assert.equal(file.sha256, sha(read(path.join(dir, file.path)).replace(/\r\n/g, "\n")));
  }
  const list = (await call("list-runs", "--repo", repo)).runs.find((r) => r.busDir === busDir);
  assert.equal(list.bundleDigest, bundleDigest);
  assert.equal(list.repoCommit, initial.repoCommit);
  const unrelated = path.join(dir, "skills", "zee-private-local");
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(unrelated, "SKILL.md"), "不属于 Zee\n");
  fs.writeFileSync(path.join(copy, "ignore.txt"), "ignored");
  const link = path.join(copy, "external");
  fs.symlinkSync(unrelated, link, process.platform === "win32" ? "junction" : "dir");
  try { assert.equal((await start()).bundleDigest, bundleDigest); }
  finally { fs.unlinkSync(link); }
  const file = path.join(copy, "SKILL.md"), text = read(file);
  fs.writeFileSync(file, text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text.replace(/\n/g, "\r\n"));
  const eol = await start();
  assert.equal(eol.bundleDigest, bundleDigest);
  assert.notEqual(eol.skillsDigest, skillsDigest);
  fs.writeFileSync(file, text);
  const extra = path.join(copy, "roles", "额外.md");
  fs.writeFileSync(extra, "样例");
  const added = await start();
  assert.notEqual(added.bundleDigest, bundleDigest);
  assert.equal(added.bundleChanged, true);
  assert.equal(added.initialBundleDigest, bundleDigest);
  assert.equal(added.runId, initial.runId);
  assert.equal(JSON.parse(read(statePath)).bundleDigest, bundleDigest);
  assert.equal(read(initial.bundleFile), manifest);
  fs.renameSync(extra, extra + ".md");
  const moved = await start();
  assert.notEqual(moved.bundleDigest, added.bundleDigest);
  fs.unlinkSync(extra + ".md");
  assert.equal((await start()).bundleDigest, bundleDigest);
  const versions = events(busDir).filter((e) => e.type === "init_run");
  assert.equal(versions[0].repoCommit, initial.repoCommit);
  assert.equal(versions.at(-2).bundleDigest, moved.bundleDigest);
  const stamped = path.join(copy, "roles", "verifier.md");
  const original = read(stamped), mtime = fs.statSync(stamped).mtime;
  fs.writeFileSync(stamped, original + " 1");
  fs.utimesSync(stamped, mtime, mtime);
  const one = await start();
  fs.writeFileSync(stamped, original + " 2");
  fs.utimesSync(stamped, mtime, mtime);
  const two = await start();
  assert.notEqual(one.bundleDigest, two.bundleDigest, "改成等长内容且恢复修改时间后仍要识别");
  fs.writeFileSync(stamped, original);
  assert.equal((await start()).bundleDigest, bundleDigest);

  // 同一进程、同一 run 内重读角色卡。修改内容但保留字节数。
  const role = path.join(copy, "roles", "coder.md");
  const dispatch = () => call("resolve-model", "--bus", busDir, "--role", "coder", "--harness", "pi", "--allow-standalone");
  fs.appendFileSync(role, "\nexample-v1\n");
  const v1 = await dispatch();
  assert.match(read(v1.briefFile), /example-v1/);
  fs.writeFileSync(role, read(role).replace("example-v1", "example-v2"));
  const v2 = await dispatch();
  assert.match(read(v2.briefFile), /example-v2/);
  assert.notEqual(v1.briefDigest, v2.briefDigest);
  assert.equal(JSON.parse(read(statePath)).bundleDigest, bundleDigest);
});

test("派发记录区分选择和真实使用，只记确实拼装的文件，dry 不落盘，忽略预算仍能回溯", async () => {
  const { busDir, statePath } = await init("sources");
  await cli("update-state", busDir, "--unit-upsert", JSON.stringify({ id: "DEMO", title: "不应记录任务正文" }));
  const before = read(statePath), logPath = path.join(busDir, "events.jsonl"), log = read(logPath);
  const args = ["--unit", "DEMO", "--delegate-id", "pick-1"];
  await resolve(busDir, "coder", ...args, "--dry");
  assert.equal(read(statePath), before);
  assert.equal(read(logPath), log);
  const first = await resolve(busDir, "coder", ...args);
  assert.deepEqual(first.loadedFiles, ["skills/zee/worker.md", "skills/zee/roles/coder.md"]);
  assert.equal(first.briefDigest, sha(read(first.briefFile).replace(/\r\n/g, "\n")));
  assert.equal(first.planIncluded, false);
  const picked = events(busDir).at(-1);
  assert.equal(picked.type, "resolve_model");
  assert.equal(picked.harness, "pi");
  assert.equal(picked.unitId, "DEMO");
  assert.equal(picked.requestedEffort, first.resolved.effort);
  assert.equal(picked.selectedModel, null);
  assert.equal("observedModel" in picked, false);
  assert.equal(picked.briefDigest, first.briefDigest);
  assert.deepEqual(picked.loadedFiles, first.loadedFiles);
  assert.doesNotMatch(JSON.stringify(picked), /不应记录任务正文/);
  fs.writeFileSync(path.join(busDir, "plan.md"), "全局要求");
  const second = await resolve(busDir, "reviewer", "--ignore-budget");
  assert.equal(second.planIncluded, true);
  assert.deepEqual(second.loadedFiles, ["skills/zee/worker.md", "skills/zee/roles/reviewer.md"]);
  assert.equal(events(busDir).at(-1).briefDigest, second.briefDigest);
  assert.equal(JSON.parse(read(statePath)).delegatesDispatched, 1);
});

test("两个不同单元即使文件名相撞或原单元重派，旧简报和哈希也必须仍能核对", async () => {
  const { busDir } = await init("brief-collision");
  const a = { id: "订单-1", title: "订单导出", acceptance: ["保留发票"] };
  const b = { id: "退款-1", title: "退款处理", acceptance: ["保留原单号"] };
  await cli("update-state", busDir, "--units", JSON.stringify([a, b]));
  const first = await resolve(busDir, "coder", "--unit", a.id);
  const second = await resolve(busDir, "coder", "--unit", b.id);
  assert.notEqual(first.briefFile, second.briefFile);
  await cli("update-state", busDir, "--unit-upsert", JSON.stringify({ id: a.id, acceptance: ["保留收据"] }));
  const changed = await resolve(busDir, "coder", "--unit", a.id);
  assert.notEqual(first.briefFile, changed.briefFile);
  const duplicate = await resolve(busDir, "coder", "--unit", a.id);
  assert.equal(duplicate.briefFile, changed.briefFile);
  for (const [receipt, expected] of [[first, "保留发票"], [second, "保留原单号"], [changed, "保留收据"]]) {
    const saved = read(receipt.briefFile);
    assert(saved.includes(expected));
    assert.equal(sha(saved.replace(/\r\n/g, "\n")), receipt.briefDigest);
  }
});

test("兼容旧调度器的 fileLane，验收条目按顺序显示，验证命令不能另起一条指令", () => {
  const unit = { id: "A", fileLane: ["src/旧 文件.ts"], verifyCommand: "node check.mjs\n# 另一个标题", acceptance: ["必须保留末尾"] };
  const result = assembleRoleBrief({ unit, role: "coder" });
  assert.match(result.text, /src\/旧 文件\.ts/);
  assert.doesNotMatch(result.text, /^# 另一个标题/m);
  assert.match(result.text, /必须保留末尾/);
});

test("规划样例可直接登记，竞赛公开计划不含评分表，选模结果可以定位到当时的简报", async () => {
  const plan = read(path.join(root, "skills/zee/playbooks/plan.md"));
  const sample = JSON.parse(plan.match(/```json\s*(\{[^\n]+\})/)?.[1] || "null");
  assert(sample?.acceptance?.length >= 2 && sample.verifyCommand);
  const arena = read(path.join(root, "skills/zee-arena/SKILL.md"));
  assert.doesNotMatch(arena, /产物、评分表、选手写入/);
  assert.match(arena, /评分表.*候选.*不可读/);
  const { busDir } = await init("plan-example");
  await cli("update-state", busDir, "--units", JSON.stringify([{ id: "U1", status: "done" }, sample]));
  const cfg = path.join(tmp, "configured.json");
  fs.writeFileSync(cfg, JSON.stringify({ version: 3, harnesses: { pi: { slots: { workhorse: {
    prefer: { providerInstanceId: "local", model: "fixture-picker", effort: "high" },
  } } } } }));
  const selection = await resolve(busDir, sample.role, "--unit", sample.id, "--config", cfg);
  const e = events(busDir).at(-1);
  assert.equal(e.selectedModel, "fixture-picker");
  assert.equal(e.requestedEffort, "high");
  assert.equal(path.join(busDir, e.briefFile), selection.briefFile);
  assert.deepEqual(selection.resolved.subagentArgs, { provider: "local", model: "fixture-picker", thinkingLevel: "high", unitId: sample.id, busDir });
  for (const item of [...sample.acceptance, sample.verifyCommand]) assert(read(selection.briefFile).includes(item));
});

test("续跑旧任务时起始版本未知，不能用新版本补造历史", async () => {
  const { statePath, busDir } = await init("legacy");
  const old = JSON.parse(read(statePath));
  delete old.repoCommit;
  delete old.bundleDigest;
  fs.writeFileSync(statePath, JSON.stringify(old));
  const result = await init("legacy");
  assert.equal(result.initialBundleDigest, null);
  assert.equal(result.bundleChanged, null);
  assert.match(result.bundleDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(read(statePath)), old);
  const listed = (await cli("list-runs", "--repo", repo)).runs.find((r) => r.busDir === busDir);
  assert.equal(listed.bundleDigest, null);
  assert.equal(listed.repoCommit, null);
});

test("简报未写成功不扣派发次数，恢复后同一票据重发只计一次", async () => {
  const { busDir, statePath } = await init("dispatch-error");
  const artifact = path.join(busDir, "artifacts", "role-brief-coder-f1.md");
  fs.mkdirSync(artifact);
  const before = read(statePath);
  const args = ["--unit", "F1", "--delegate-id", "send-f1"];
  const r = await run(["resolve-model", "--bus", busDir, "--harness", "pi", "--role", "coder", "--allow-standalone", ...args], { env });
  assert.equal(r.code, 1);
  assert.equal(read(statePath), before);
  assert(!events(busDir).some((e) => e.type === "resolve_model"));
  assert(!fs.existsSync(statePath + ".lock"));
  fs.rmdirSync(artifact);
  for (let i = 0; i < 2; i++) assert.equal((await resolve(busDir, "coder", ...args)).budget.delegatesDispatched, 1);
});

test("选模预检通过后别的派发抢到最后名额，在锁内重验并保留已计入的票据", async () => {
  const { busDir, statePath } = await init("dispatch-interleaving");
  await cli("update-state", busDir, "--budget", JSON.stringify({ maxDelegates: 1 }));
  const original = fs.writeFileSync;
  let injected = false;
  try {
    // 明确指定交错次序。另一张票先拿到真实文件锁，在本次请求获得锁前写完。
    fs.writeFileSync = (file, ...args) => {
      if (!injected && file === statePath + ".lock") {
        injected = true;
        withRunStateLock(busDir, (state, commit) => { countDelegateDispatch(state, "first"); commit(); });
      }
      return original(file, ...args);
    };
    const r = await run(["resolve-model", "--bus", busDir, "--harness", "pi", "--role", "coder", "--delegate-id", "second", "--allow-standalone"], { env });
    assert(injected);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stderr).code, "BUDGET_EXHAUSTED");
  } finally { fs.writeFileSync = original; }
  assert.deepEqual(JSON.parse(read(statePath)).countedDelegateIds, ["first"]);
  assert.deepEqual(fs.readdirSync(path.join(busDir, "artifacts")), []);
  assert.equal((await resolve(busDir, "coder", "--delegate-id", "first")).budget.delegatesDispatched, 1);
});

test("工作树派发与选模共享最后一个名额，拒绝时不建工作树，创建失败只退自己的次数", async () => {
  const slug = "dispatch-worktree";
  const { busDir, statePath } = await init(slug);
  await cli("update-state", busDir, "--budget", JSON.stringify({ maxDelegates: 1 }));
  const wt = (id) => run(["worktree-create", repo, slug, "lane", "HEAD", "--bus", busDir, "--delegate-id", id], { env });
  const original = fs.writeFileSync;
  let injected = false;
  const lane = path.join(busDir, "worktrees", "lane");
  try {
    fs.writeFileSync = (file, ...args) => {
      if (!injected && file === statePath + ".lock") {
        injected = true;
        withRunStateLock(busDir, (state, commit) => { countDelegateDispatch(state, "first"); commit(); });
      }
      return original(file, ...args);
    };
    const r = await wt("second");
    assert(injected);
    assert.equal(r.code, 1);
    assert.equal(JSON.parse(r.stderr).code, "BUDGET_EXHAUSTED");
    assert.equal(fs.existsSync(lane), false);
  } finally { fs.writeFileSync = original; }
  await cli("update-state", busDir, "--budget", JSON.stringify({ maxDelegates: 2 }));
  fs.mkdirSync(lane, { recursive: true });
  fs.writeFileSync(path.join(lane, "draft.txt"), "原稿");
  fs.writeFileSync(lane + ".zee-lock.json", JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
  for (const id of ["second", "first"]) {
    const denied = await wt(id);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /锁定/);
    assert.deepEqual(JSON.parse(read(statePath)).countedDelegateIds, ["first"]);
    assert.equal(read(path.join(lane, "draft.txt")), "原稿");
  }
});
