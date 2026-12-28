import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../skills/zee/scripts/zee-tool.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir, initFastGitRepo } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const tmp = fastMkdtemp("zee-feedback-");
const file = "src/小 程序.mjs";
const original = Array.from({ length: 120 }, (_, i) => "// line " + (i + 1)).join("\r\n") + "\r\n";
const root = initFastGitRepo("zee-feedback-project-", { [file]: original });
const env = { ...process.env, ZEE_RUNS_ROOT: path.join(tmp, "runs"), ZEE_CONFIG_PATH: path.join(tmp, "missing.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
test.after(() => { fastRmDir(root); fastRmDir(tmp); });
const read = (name) => fs.readFileSync(name, "utf8");
function write(name, body) {
  const to = path.join(root, name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, body);
}
const invoke = (...args) => run(args, { env });
async function cli(...args) {
  const r = await invoke(...args);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
const put = (bus, u, ...args) => cli("update-state", bus, "--unit-upsert", JSON.stringify(u), ...args);
const start = async (slug) => {
  const { busDir } = await cli("init-run", root, slug, "--conversation-id", "none");
  await put(busDir, { id: "U", role: "coder", files: [file] });
  return busDir;
};
const resolve = bus => cli("resolve-model", "--bus", bus, "--role", "coder", "--unit", "U", "--harness", "codex", "--allow-standalone");
const verify = (attempt, outcome) => JSON.stringify({ unitId: "U", attempt, outcome });
const probe = (name = "receipt") => invoke("local-check", "--repo", root, "--case", name);
const plan = (o) => write(".agents/zee-probes.json", JSON.stringify(o));
const example = { input: ["HEAD_SHA：[MISSING] 归档没有当前 HEAD。"], expected: true, actual: false };

test("返工从真实观测中选最短完整样例，绑定稿件与编号，重复回报不替换旧证据", async () => {
  write(file, original);
  const bus = await start("brief");
  const failure = { file, line: 8, check: "回执", artifact: "artifacts/trace.json", examples: [{ ...example, input: ["long ".repeat(55)] }, example] };
  const u = { id: "U", status: "failed", attempt: 1, failure };
  const first = await put(bus, u, "--verification", verify(1, "FAIL"));
  assert.deepEqual(first.state.units[0].repair.example, example);
  const repeat = await put(bus, { ...u, failure: { example: { input: [], expected: 2, actual: 1 } } }, "--verification", verify(1, "FAIL"));
  assert.equal(repeat.ignoredResults[0].reason, "duplicate");
  await put(bus, { id: "U", status: "pending" });
  const text = read((await resolve(bus)).briefFile);
  assert(text.includes(JSON.stringify(example)) && text.includes("artifacts/trace.json") && text.includes(file + ":8"));
  assert(!text.includes("long long"));
  write(file, original + "// 变动");
  const stale = await resolve(bus);
  assert(!read(stale.briefFile).includes(JSON.stringify(example)));
  assert(!stale.repair?.example);
  const fixed = await put(bus, { id: "U", status: "done", attempt: 2 }, "--verification", verify(2, "PASS"));
  assert.equal(fixed.state.units[0].repair, undefined);
});

test("按改动范围回读真实 Git 文件，合并相邻范围，保留中文和当前行号", async () => {
  write(file, original.replace("line 7\r", "新行\r").replace("line 10\r", "改动\r").replace("line 119\r", "尾部\r"));
  const v = await cli("read-changes", "--repo", root, "--file", file, "--context", "2");
  assert.equal(v.status, "PASS");
  assert.deepEqual(v.ranges.map(x => [x.start, x.end]), [[5, 12], [117, 120]]);
  assert.equal(v.ranges[0].lines[2], "// 新行");
  assert.equal(v.ranges[1].lines[2], "// 尾部");
  assert(!JSON.stringify(v).includes("line 50"));
});

test("重读只提醒实际读过的同位置同内容，写后局部复用，隔离会话", async () => {
  const { createReadHistory } = await import("../skills/zee/scripts/lib/read-feedback.mjs");
  const history = createReadHistory();
  const rows = ["a", "b", "c"].map((text, i) => ({ file, line: i + 1, text }));
  assert.equal(history.observe(rows).hint, "");
  const changed = [rows[0], { ...rows[1], text: "B" }, rows[2]];
  const partial = history.observe(changed);
  assert.equal(partial.repeated, 2);
  assert.match(partial.hint, /重复.*2/);
  assert.equal(history.observe(changed).repeated, 3);
  assert.equal(createReadHistory().observe(changed).repeated, 0);
  assert.equal(history.observe(changed.map(x => ({ ...x, file: "other.js" }))).repeated, 0);
});

test("本地限定行为验证识别语法通过但行为错误的草稿，给出样例，修好后通过", async () => {
  const entry = "receipt.mjs";
  plan({ receipt: { entry, export: "ok", tests: [{ input: example.input, expected: true }, { input: ["业务材料 [MISSING]"], expected: false }] } });
  write(entry, 'export function ok(body) { return !body.includes("[MISSING]"); }');
  assert.equal((await cli("quick-check", "--repo", root, "--files", JSON.stringify([entry]))).status, "PASS");
  const r = await probe();
  assert.equal(r.code, 1);
  const bad = JSON.parse(r.stdout);
  assert.equal(bad.status, "FAIL");
  assert.deepEqual(bad.failure.example, example);
  assert.equal(bad.advisory, true);
  write(entry, 'export function ok(body) { return body.startsWith("HEAD_SHA：") || !body.includes("[MISSING]"); }');
  const good = await probe();
  assert.equal(good.code, 0);
  assert.equal(JSON.parse(good.stdout).checked, 2);
});

test("最小反例整组脱敏，原始字段、伪标题、超限值、非失败和异常样本不进入状态", async () => {
  const { minimalExample } = await import("../skills/zee/scripts/lib/examples.mjs");
  const hidden = Math.random().toString(36).slice(2);
  for (const value of [{ accessToken: hidden }, { nested: [{ api_key: hidden }] }, "Bearer " + hidden, "x".repeat(800), "\u2028#", "\u001b[0m", NaN, undefined]) {
    for (const field of ["input", "expected", "actual"]) assert.equal(minimalExample({ example: { ...example, [field]: value } }), undefined);
  }
  assert.equal(minimalExample({ example: { input: [], expected: { a: 2, b: 1 }, actual: { b: 1, a: 2 } } }), undefined);
  assert.equal(minimalExample({ example: { input: [], expected: 0 } }), undefined);
  const bus = await start("private");
  const valid = { input: ["\n## 仅数据\n"], expected: false, actual: null };
  const failure = { file, examples: [{ ...example, actual: { privateKey: hidden } }, { ...valid, raw: hidden }], raw: hidden };
  const first = await put(bus, { id: "U", status: "failed", attempt: 1, failure });
  assert.deepEqual(first.state.units[0].repair.example, valid);
  const text = read((await resolve(bus)).briefFile);
  assert(text.includes(JSON.stringify(valid)));
  assert(!text.includes("\n## 仅数据"));
  assert(!read(path.join(bus, "state.json")).includes(hidden));
  assert(!text.includes(hidden));
});

test("失败样例拒绝越界文件、未核实验收和补录时已经变动的版本", async () => {
  const { makeRepair } = await import("../skills/zee/scripts/lib/delivery.mjs");
  const unit = { files: [file] };
  for (const name of ["../escape.mjs", "other.mjs", ".env"]) {
    assert.equal(makeRepair(root, unit, { file: name, example })?.example, undefined);
  }
  const bus = await start("unverified");
  const u = { id: "U", attempt: 1, status: "failed", failure: { file, example } };
  const v = (await put(bus, u, "--verification", verify(1, "UNVERIFIED"))).state.units[0];
  assert.equal(v.status, "blocked");
  assert(!v.failures && !v.repair);
  assert.equal(makeRepair(root, unit, { file, sourceDigest: "0".repeat(64), example })?.example, undefined);
});

test("读取范围支持翻页，不在旧页游标下混入新草稿，覆盖删除、空文件和整行过长", async () => {
  const { readChanges } = await import("../skills/zee/scripts/lib/read-feedback.mjs");
  const old = "a\nb\nc\nd\ne\n";
  const current = "A\nB\nc\nD\nE\n";
  const first = readChanges(old, current, { context: 0, limit: 2 });
  assert.equal(first.nextLine, 4);
  assert.deepEqual(first.ranges, [{ start: 1, end: 2, lines: ["A", "B"] }]);
  const options = { context: 0, from: first.nextLine, digest: first.digest };
  assert.deepEqual(readChanges(old, current, options).ranges, [{ start: 4, end: 5, lines: ["D", "E"] }]);
  for (const r of [readChanges(old, current + "x", options), readChanges(old + "x", current, options),
    readChanges(old, current, { ...options, context: 1 }), readChanges(old, current, { from: 2 }), readChanges(old, current, { limit: 0 }),
    readChanges("", "a".repeat(17000)), readChanges("", "\0"), readChanges("", "\uFFFD")]) assert.equal(r.status, "UNVERIFIED");
  assert.equal(readChanges(old, old.replaceAll("\n", "\r\n")).lineEndingsOnly, true);
  assert.equal(readChanges(old, old).changed, false);
  assert.equal(readChanges(old, "").deleted, 5);
  assert.deepEqual(readChanges("a\nb\nc", "a\nc", { context: 0 }).ranges[0], { start: 2, end: 2, lines: ["c"] });
  assert.equal(readChanges("", "a").ranges[0].start, 1);
  const same = Array(1200).fill("// same");
  const b = [...same]; b[1190] = "x"; b[7] = "y";
  const result = readChanges(same.join("\n"), b.join("\n"));
  assert(result.changed && (result.nextLine || result.ranges.some(r => r.lines.includes("x"))));
});

test("命令行只读选定的仓内文本，危险路径、敏感行和异常编码不返回正文", async () => {
  const get = f => invoke("read-changes", "--repo", root, "--file", f);
  const hidden = Math.random().toString(36).slice(2);
  write("private.js", "const accessToken = " + JSON.stringify(hidden));
  write("bad.bin", Buffer.from([0xff, 0xfe]));
  write("added.txt", "正本\n");
  for (const unsafe of ["../xx", ".git/HEAD", ".env", "private.js", "bad.bin", "missing.js", "aaa:other", "a/../added.txt"]) {
    const r = await get(unsafe);
    assert.equal(r.code, 2, unsafe);
    assert.equal(JSON.parse(r.stdout).status, "UNVERIFIED");
    assert(!r.stdout.includes(hidden));
  }
  assert.equal(JSON.parse((await get("added.txt")).stdout).change, "added");
  fs.unlinkSync(path.join(root, file));
  const gone = JSON.parse((await get(file)).stdout);
  assert.equal(gone.change, "deleted");
  assert.deepEqual(gone.ranges, []);
  write(file, original);
});

test("读取历史只存当前会话，单次批内不算重读，截断提示、失败写入和相同文本的错位不混算", async () => {
  const { createWorkerFeedback } = await import("../skills/zee/scripts/lib/project-changes.mjs");
  const { createReadHistory } = await import("../skills/zee/scripts/lib/read-feedback.mjs");
  const h = createReadHistory(), row = { file, line: 1, text: "x" };
  assert.equal(h.observe([row, row]).repeated, 0);
  assert.equal(h.observe([{ ...row, line: 2 }]).repeated, 0);
  h.clear();
  assert.equal(h.observe([row]).repeated, 0);
  const f = createWorkerFeedback(), ctx = id => ({ cwd: root, sessionManager: { getSessionId: () => id } });
  const event = { toolName: "read", input: { path: file }, content: [{ type: "text", text: "x\ny\n\n[Showing lines 1-2 of 55. Use offset=3 to continue.]" }] };
  assert.equal(f.result(event, ctx("a")), "");
  assert.match(f.result(event, ctx("a")), /2\/2/);
  assert.equal(f.result(event, ctx("b")), "");
  assert.equal(f.result({ ...event, content: [{ type: "image" }] }, ctx("b")), "");
  const e = { toolName: "write", input: { path: file }, toolCallId: "x" };
  f.beforeWrite(e, ctx("b"));
  assert.equal(f.result({ ...e, isError: true }, ctx("b")), "");
  write(file, original + "// more\n");
  assert.equal(f.result(e, ctx("b")), "");
});

test("本地清单不可由工具指定，错误计划、命令、越界依赖和缺失案例均不运行", async () => {
  const { isProtectedGateOrRiskPath } = await import("../skills/zee/scripts/lib/guard-core.mjs");
  assert.equal(isProtectedGateOrRiskPath(".agents/zee-probes.json", root)?.protected, true);
  const basic = { entry: "safe.mjs", export: "ok", tests: [{ input: [], expected: 1 }] };
  write("safe.mjs", "export const ok=()=>1;");
  for (const mod of [{ entry: "../safe.mjs" }, { files: ["./bad.mjs"] }, { command: "noop" }, { tests: [] }, { tests: [{ input: [1] }] },
    { tests: [{ input: [], expected: 1, fn: "noop" }] }, { tests: new Array(9).fill(basic.tests[0]) }, { export: "ok;other()" }]) {
    plan({ receipt: { ...basic, ...mod } });
    const r = await probe();
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).status, "UNVERIFIED");
  }
  for (const name of ["absent", "constructor", "../safe.mjs", "toString"]) assert.equal((await probe(name)).code, 2);
  assert.notEqual((await invoke("local-check", "--repo", root, "--case", "receipt", "--command", "anything")).code, 0);
});

test("仅显式列出的同目录纯模块可联动，拒绝环境访问、异步、死循环和非 JSON 结果", async () => {
  const entry = "logic.mjs", helper = "part.mjs";
  const testPlan = { entry, files: [helper], export: "sum", tests: [{ input: [4], expected: 5 }, { input: [0], expected: 1 }] };
  plan({ receipt: testPlan });
  write(helper, "export const one=1;");
  write(entry, 'import {one} from "./part.mjs";let n=0;export const sum=v=>v+one+(n++);');
  const r = await probe();
  assert.equal(r.code, 0, r.stdout);
  plan({ receipt: { ...testPlan, files: [] } });
  assert.equal((await probe()).code, 2);
  for (const body of [
    'import fs from "node:fs";export const sum=()=>fs.readdirSync(".");',
    'import http from "node:http";export const sum=()=>http;',
    'import cp from "node:child_process";export const sum=()=>cp;',
    "export const sum=()=>process.env;", "export const sum=()=>fetch('invalid');",
    "export const sum=()=>{for(;;){}};", "export const sum=()=>undefined;", "export const sum=()=>NaN;",
    "export const sum=async v=>v+1;", "export const sum=()=>({get n(){return 5}});", "export const sum=()=>new Date();",
  ]) {
    write(entry, body);
    const bad = await probe();
    assert.equal(bad.code, 2, body);
    const doc = JSON.parse(bad.stdout);
    assert.equal(doc.status, "UNVERIFIED");
    assert(!doc.failure && doc.advisory);
  }
});

test("行为探针不能签发正式通过，结果过期或未观测必须暂停", async () => {
  const { checkBehavior } = await import("../skills/zee/scripts/lib/local-check.mjs");
  const probePlan = { entry: "draft.mjs", export: "f", tests: [{ input: [2], expected: 3 }] };
  let count = 0;
  const out = checkBehavior(probePlan, "sum", () => ({ text: "export const f=x=>x+" + (++count) + ";" }));
  assert.equal(out.reason, "source_changed");
  const good = checkBehavior(probePlan, "sum", () => ({ text: "export const f=x=>x+1;" }));
  assert.equal(good.status, "PASS");
  const bus = await start("advisory");
  const before = read(path.join(bus, "state.json"));
  const r = await invoke("update-state", bus, "--unit-upsert", JSON.stringify({ id: "U", attempt: 1, status: "done" }),
    "--verification", JSON.stringify({ ...good, unitId: "U", attempt: 1, outcome: "PASS" }));
  assert.notEqual(r.code, 0);
  assert.equal(read(path.join(bus, "state.json")), before);
});

test("多文件行为样例在关联文件变化后不再出现在简报中，不能借样例访问未分配文件", async () => {
  const { makeRepair, repairLine, currentRepair } = await import("../skills/zee/scripts/lib/delivery.mjs");
  const entry = "entry.mjs", helper = "helper.mjs";
  write(helper, "export const value = 2;");
  write(entry, 'import {value} from "./helper.mjs"; export function readValue(){return value;}');
  plan({ receipt: { entry, files: [helper], export: "readValue", tests: [{ input: [], expected: 1 }] } });
  const { failure } = JSON.parse((await probe()).stdout);
  const unit = { status: "failed", files: [entry, helper] };
  assert.equal(makeRepair(root, { files: [entry] }, failure).example, undefined);
  unit.repair = makeRepair(root, unit, failure);
  assert.match(repairLine(unit, root), /"actual":2/);
  write(helper, "export const value = 1;");
  assert(!currentRepair(unit, root).example);
  assert(!repairLine(unit, root).includes("actual"));
  assert(!makeRepair(root, unit, failure).example);
});

test("变更读取、行为清单和待测模块均拒绝链接，不影响外部文件", async () => {
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "source.mjs"), "export const test=()=>42;");
  const link = path.join(root, "elsewhere");
  fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const testPlan = { entry: "elsewhere/source.mjs", export: "test", tests: [{ input: [], expected: 42 }] };
  try {
    plan({ receipt: testPlan });
    for (const r of [await probe(), await invoke("read-changes", "--repo", root, "--file", testPlan.entry)]) {
      assert.equal(r.code, 2);
      assert(!r.stdout.includes("42"));
    }
    const config = path.join(root, ".agents");
    fs.renameSync(config, path.join(root, ".agents-hold"));
    fs.writeFileSync(path.join(outside, "zee-probes.json"), "{}");
    fs.symlinkSync(outside, config, process.platform === "win32" ? "junction" : "dir");
    try { assert.equal(JSON.parse((await probe()).stdout).reason, "catalog_unavailable"); }
    finally { fs.unlinkSync(config); fs.renameSync(path.join(root, ".agents-hold"), config); }
  } finally { fs.unlinkSync(link); }
  assert.equal(read(path.join(outside, "source.mjs")), "export const test=()=>42;");
});

test("审查回归：凭据开关、跨行赋值即使上下文设为零也不能泄漏", async () => {
  const { minimalExample } = await import("../skills/zee/scripts/lib/examples.mjs");
  const hidden = Math.random().toString(36).slice(2);
  for (const input of [["--password", hidden], ["--api-key " + hidden], ["--access_token=" + hidden]]) {
    assert.equal(minimalExample({ example: { input, actual: false, expected: true } }), undefined);
  }
  const f = "split.mjs";
  write(f, 'const password =\n' + JSON.stringify(hidden) + ';\n');
  const r = await invoke("read-changes", "--repo", root, "--file", f, "--limit", "1", "--context", "0");
  assert.equal(r.code, 2);
  const { readChanges } = await import("../skills/zee/scripts/lib/read-feedback.mjs");
  const stamp = readChanges("", read(path.join(root, f)), { context: 0 }).digest;
  const page = await invoke("read-changes", "--repo", root, "--file", f, "--from", "2", "--digest", stamp, "--context", "0");
  assert(!page.stdout.includes(hidden));
  assert.equal(page.code, 2);
});

test("审查回归：同一输入的两个互斥期望不能给草稿判错", async () => {
  const entry = "inconsistent.mjs";
  write(entry, "export function add(v){return v.a+v.b;}");
  plan({ receipt: { entry, export: "add", tests: [
    { input: [{ a: 2, b: 1 }], expected: 3 }, { input: [{ b: 1, a: 2 }], expected: 5 },
  ] } });
  const r = await probe();
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.stdout).reason, "contradictory_examples");
});

test("审查回归：过期失败不能冒用当前行、扣账或部分落盘", async () => {
  const bus = await start("stale-fail");
  const before = read(path.join(bus, "state.json"));
  const wrong = "0".repeat(64);
  for (const refs of [{ sourceDigest: wrong }, { relatedDigests: { [file]: wrong } }]) {
    const u = { id: "U", attempt: 1, status: "failed", failure: { file, line: 5, example, ...refs } };
    const r = await invoke("update-state", bus, "--units", JSON.stringify([{ id: "other", status: "done" }, u]));
    assert.notEqual(r.code, 0);
    assert.equal(JSON.parse(r.stderr).code, "DELIVERY_CHANGED");
    assert.equal(read(path.join(bus, "state.json")), before);
  }
});

test("审查回归：Windows 路径大小写不同不能将已有文件整份当作新增", async () => {
  write(file, original.replace("line 20\r", "变更\r"));
  const alias = process.platform === "win32" ? file.toUpperCase() : file;
  const r = await invoke("read-changes", "--repo", root, "--file", alias, "--context", "0");
  assert.equal(r.code, 0, r.stdout);
  const result = JSON.parse(r.stdout);
  assert.equal(result.change, "modified");
  assert.deepEqual(result.ranges, [{ start: 20, end: 20, lines: ["// 变更"] }]);
});

test("审查回归：仅修改公开清单也会撤下旧样例，不能用过期期望追责", async () => {
  const { makeRepair, currentRepair, repairLine } = await import("../skills/zee/scripts/lib/delivery.mjs");
  const entry = "sum.mjs", configure = expected => plan({ receipt: { entry, export: "sum", tests: [{ input: [2], expected }] } });
  write(entry, "export const sum=x=>x+1;");
  configure(5);
  const { failure } = JSON.parse((await probe()).stdout);
  const unit = { status: "failed", files: [entry] };
  unit.repair = makeRepair(root, unit, failure);
  assert.equal(currentRepair(unit, root).example.expected, 5);
  configure(3);
  assert.equal((await probe()).code, 0);
  assert(!currentRepair(unit, root).example);
  assert(!makeRepair(root, unit, failure).example);
  assert(!repairLine(unit, root).includes('"expected":5'));
});

test("回读与本地检查拒绝指向其他名字的硬链接，返工片段不带出其正文", async () => {
  const { makeRepair, repairLine } = await import("../skills/zee/scripts/lib/delivery.mjs");
  const src = path.join(tmp, "shared.mjs"), alias = "hardlink.mjs";
  fs.writeFileSync(src, "export const unrelated=()=>2;");
  fs.linkSync(src, path.join(root, alias));
  try {
    const r = await invoke("read-changes", "--repo", root, "--file", alias);
    assert.equal(r.code, 2);
    assert(!r.stdout.includes("unrelated"));
    plan({ receipt: { entry: alias, export: "unrelated", tests: [{ input: [], expected: 1 }] } });
    assert.equal((await probe()).code, 2);
    const u = { files: [alias], status: "failed" };
    u.repair = makeRepair(root, u, { file: alias, line: 1, example });
    assert(!repairLine(u, root).includes("unrelated"));
    assert(!u.repair.example);
  } finally { fs.unlinkSync(path.join(root, alias)); }
  assert.equal(read(src), "export const unrelated=()=>2;");
});

test("二审回归：同一输入的矛盾样例在生成简报和记账前拒收，整批状态不动", async () => {
  const { minimalExample } = await import("../skills/zee/scripts/lib/examples.mjs");
  const bus = await start("conflicting");
  const before = read(path.join(bus, "state.json"));
  for (const [first, second] of [
    [{ input: [2], expected: 3, actual: 3 }, { input: [2], expected: 5, actual: 3 }],
    [{ input: [{ a: 2, b: 1 }], expected: 3, actual: 4 }, { input: [{ b: 1, a: 2 }], expected: 5, actual: 4 }],
    [{ input: [2], expected: true, actual: 1 }, { input: [2], expected: true, actual: 2 }],
  ]) {
    for (const failure of [{ file, examples: [first, second] }, { file, example: second, examples: [first] }]) {
      const u = { id: "U", attempt: 1, resultId: "check", status: "failed", failure };
      const r = await invoke("update-state", bus, "--units", JSON.stringify([{ id: "other", status: "done" }, u]));
      assert.notEqual(r.code, 0);
      assert.equal(JSON.parse(r.stderr).code, "CONFLICTING_EXAMPLES");
      assert.equal(read(path.join(bus, "state.json")), before);
      assert.equal(minimalExample(failure), undefined);
    }
  }
  const valid = { input: [2], expected: 3, actual: 4 };
  const v = await put(bus, { id: "U", attempt: 1, resultId: "check", status: "failed", failure: { file, examples: [valid, valid] } });
  assert.equal(v.state.units[0].failures, 1);
  assert.deepEqual(v.state.units[0].repair.example, valid);
});
