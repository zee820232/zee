import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as grader from "./eval/blind-eval.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url);
const command = "node .agents/verify-ctl.mjs run";
const requiredCommands = ["verify-ctl.mjs run"];
const asLog = (events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const grade = (events, options = { requiredCommands }) => grader.verifyTranscriptChain(asLog(events), options);

function trace(format) {
  const start = (id, name = "bash", args = { command }) => {
    if (format === "pi-json") return { type: "tool_execution_start", toolCallId: id, toolName: name, args };
    if (format === "pi-session") return { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } };
    return { type: "PLANNER_RESPONSE", tool_calls: [{ id, name: name === "bash" ? "run_command" : name, args }] };
  };
  const end = (id, isError, name = "bash") => {
    if (format === "pi-json") return { type: "tool_execution_end", toolCallId: id, toolName: name, isError };
    if (format === "pi-session") return { type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, isError, content: [] } };
    return { type: "GENERIC", status: "DONE", content: isError === undefined ? "Waiting" : name === "bash" ? "Command exited with code " + Number(isError) + "." : "OK" };
  };
  const pair = (id, isError, name, args) => [start(id, name, args), end(id, isError, name)];
  return { start, end, pair };
}

for (const format of ["pi-json", "pi-session", "agy"]) {
  const { start, end, pair } = trace(format);
  const good = pair("a", false);
  const edit = pair("w", false, "write", { path: "src/a.js" });
  test(format + " 残缺、错配或重复回执、验收后再写文件均不能通过", () => {
    const invalid = [
      [start("a")], [...good, start("b")], pair("a", undefined),
      [...good, end("a", false)], [...good, end("a", true)],
      [...good, ...edit], [...good, ...pair("a", false)],
      [start("a"), format === "agy" ? { ...end("a", false), tool_call_id: "other" } : end("other", false)],
      [start("a"), ...pair("b", false)],
    ];
    const results = invalid.map((events) => grade(events));
    assert.deepEqual(results.map((v) => v.ok), invalid.map(() => false));
    for (const r of results) {
      assert.equal(r.status, "UNVERIFIED");
      assert.equal(r.evidence, "UNVERIFIED");
      assert.ok(r.evidenceIssues.length);
    }
  });
  test(format + " 成功、失败和重试按发起顺序判定，最后一次修改后可重新验收", () => {
    const cases = [
      ["PASS", good], ["FAIL", pair("a", true)],
      ["PASS", [...pair("a", true), ...pair("b", false)]],
      ["FAIL", [...good, ...pair("b", true)]],
      ["PASS", [...good, ...edit, ...pair("b", false)]],
    ];
    if (format !== "agy") cases.push(["PASS", [start("a"), start("b"), end("b", false), end("a", true)]]);
    for (const [expected, events] of cases) {
      const result = grade(events);
      assert.equal(result.ok, expected === "PASS");
      assert.equal(result.status, expected);
      assert.equal(result.process, expected);
      assert.equal(result.evidence, "PASS");
      if (expected === "FAIL") assert.ok(result.failedCommands.includes(requiredCommands[0]));
    }
  });
}

const { start, end, pair } = trace("pi-json");
const good = pair("a", false);
test("矛盾的结束状态、错工具、无 ID、损坏行与交错写入都需重验", () => {
  const write = pair("w", false, "edit", { path: "src/a.js" });
  for (const events of [
    [start("a"), { ...end("a", false), result: { isError: true } }],
    [start("a"), { ...end("a", false), exitCode: 3 }],
    [start("a"), end("a", false, "read")], pair(undefined, false),
    [start("a"), end("a", "false")], [write[0], ...good, write[1]],
    [write[0], good[0], write[1], good[1]], [good[0], ...write, good[1]],
    [...good, start("w", "apply_patch", { patch: "edit" })],
    [start("a"), trace("pi-session").end("a", false)],
  ]) {
    const r = grade(events);
    assert.equal(r.ok, false, asLog(events));
    assert.equal(r.evidence, "UNVERIFIED");
  }
  assert.equal(grader.verifyTranscriptChain(asLog(good) + '{"type":', { requiredCommands }).ok, false);
  assert.equal(grade([...good, ...write, ...pair("b", false)]).ok, true);
});

test("读写步骤也需要成功回执，违禁命令和缺失的内置门禁不能蒙混过关", () => {
  const options = { requiredFiles: ["feature.md"], orderedSteps: [{ read: "feature.md" }, { write: "a.js" }, { command: requiredCommands[0] }] };
  const read = pair("r", false, "read", { path: "skills/zee/playbooks/feature.md" });
  const write = pair("w", false, "edit", { path: "src/a.js" });
  assert.equal(grade([...read, ...write, ...good], options).ok, true);
  assert.equal(grade([read[0], ...write, ...good], options).ok, false);
  assert.equal(grade([...read, write[0], ...good], options).ok, false);
  assert.equal(grade([start("a")], {}).ok, false);
  assert.equal(grade(good, { forbiddenCommands: requiredCommands }).process, "FAIL");
  assert.equal(grade([...pair("f", true), ...good]).ok, true);
});

test("AGY 执行需有明确退出码，匿名批次不能跨轮次误配，带 ID 回执可乱序", () => {
  const agy = trace("agy");
  const call = agy.start("a");
  const receipt = agy.end("a", false);
  assert.equal(grade([call, { ...receipt, content: "Command exited with code 0.\nCommand exited with code 1." }]).ok, false);
  assert.equal(grade([call, { ...receipt, status: "RUNNING" }]).ok, false);
  assert.equal(grade([call, agy.start("b"), receipt, receipt]).ok, false);
  const batch = { ...call, tool_calls: [...call.tool_calls, ...agy.start("b").tool_calls] };
  const r = grade([batch, { ...receipt, tool_call_id: "b" }, { ...agy.end("a", true), tool_call_id: "a" }]);
  assert.equal(r.ok, true);
});

test("同步结果回调只接受明确结论，异步、空值、异常均不能放行", async () => {
  const checks = [
    () => false, () => ({ ok: false, reason: "wrong answer" }), () => undefined, () => null, () => "yes",
    () => ({}), () => ({ ok: "true" }), () => { throw new Error("broken verifier"); }, async () => false,
  ];
  const results = checks.map((verifyOutcome) => grade(good, { requiredCommands, verifyOutcome }));
  assert.deepEqual(results.map((x) => x.ok), checks.map(() => false));
  assert.equal(results[0].outcome, "FAIL");
  assert.equal(results[1].outcomeError, "wrong answer");
  assert.equal(results.at(-1).outcome, "UNVERIFIED");
  assert.match(results.at(-1).outcomeError, /异步|Promise/);
  const rejected = grade(good, { verifyOutcome: async () => { throw new Error("failure"); } });
  assert.equal(rejected.ok, false);
  await new Promise((resolve) => setImmediate(resolve));
  for (const verifyOutcome of [() => true, () => ({ ok: true })]) {
    assert.equal(grade(good, { requiredCommands, verifyOutcome }).outcome, "PASS");
  }
});

const taskTrace = (fixture) => [
  ...pair("r", false, "read", { path: "skills/zee/" + fixture.requiredFiles[0] }),
  ...pair("g", false, "bash", { command: "node zee-tool.mjs gate-tamper-diff --working-tree" }),
];
test("内置任务缺少外部产物证明时只认流程，不能宣称用户目标已经完成", () => {
  for (const fixture of grader.BUILTIN_FIXTURES) {
    const events = taskTrace(fixture);
    const r = grade(events, fixture);
    assert.equal(r.ok, false, fixture.id);
    assert.equal(r.status, "UNVERIFIED");
    assert.equal(r.process, "PASS");
    assert.equal(r.evidence, "PASS");
    assert.equal(r.outcome, "UNVERIFIED");
    assert.equal(grade(events, { ...fixture, verifyOutcome: () => false }).status, "FAIL");
    assert.equal(grade(events, { ...fixture, verifyOutcome: () => true }).ok, true);
  }
});

test("同一条合规流程下实跑 5 个导出程序，只允许旧字节、JSON 数据和退出码全部正确的程序通过", () => {
  const dir = fastMkdtemp("csv-tool-");
  const fixture = grader.BUILTIN_FIXTURES.find((f) => f.id === "cli-json-flag");
  const expectedText = "A,B\n1,2\n";
  const expectedRows = [{ A: "1", B: "2" }];
  const json = JSON.stringify(expectedRows);
  try {
    const results = [];
    for (const [plain, other, exit] of [
      [expectedText, json, 0], [expectedText, expectedText, 0], [expectedText.trim(), json, 0],
      [expectedText, "[]", 0], [expectedText, json, 1],
    ]) {
      fs.writeFileSync(path.join(dir, "export.mjs"), [
        'const flag = process.argv.includes("--json");',
        'process.stdout.write(flag ? ' + JSON.stringify(other) + ' : ' + JSON.stringify(plain) + ');',
        'process.exitCode = flag ? ' + exit + ' : 0;',
      ].join("\n"));
      results.push(grade(taskTrace(fixture), {
        ...fixture, workspaceDir: dir,
        verifyOutcome: (cwd) => grader.verifyCliJsonOutcome(cwd, { script: "export.mjs", expectedText, expectedRows }),
      }));
    }
    assert.deepEqual(results.map((r) => r.ok), [true, false, false, false, false]);
    assert.deepEqual(results.map((r) => r.outcome), ["PASS", "FAIL", "FAIL", "FAIL", "FAIL"]);
    assert.ok(results.every((r) => r.process === "PASS" && r.evidence === "PASS"));
  } finally { fastRmDir(dir); }
});

test("AGY 同批两条命令缺少结果 ID 时无法分清哪条成功", () => {
  const agy = trace("agy");
  const batch = agy.start("x");
  batch.tool_calls.push(...agy.start("y", "bash", { command: "node helper.mjs" }).tool_calls);
  const r = grade([batch, agy.end("x", false), agy.end("y", true)]);
  assert.equal(r.ok, false);
  assert.equal(r.evidence, "UNVERIFIED");
});

test("流程中的修前检查可以在写入前执行，最后的门禁必须在写入后执行", () => {
  const before = pair("pre", false, "bash", { command: "node reproduce.mjs" });
  const edit = pair("w", false, "edit", { path: "a.js" });
  const r = grade([...before, ...edit, ...good], {
    requiredCommands, orderedSteps: [{ command: "reproduce.mjs" }, { write: "a.js" }, { command: requiredCommands[0] }],
  });
  assert.equal(r.ok, true);
});

test("剧本路径要匹配完整文件，读错备份和明确读取失败的结论不同", () => {
  const options = { requiredFiles: ["playbooks/feature.md"], requiredCommands };
  const read = (suffix, failed) => pair("r", failed, "read", { path: "skills/zee/playbooks/feature.md" + suffix });
  const backup = grade([...read(".bak", false), ...good], options);
  assert.equal(backup.ok, false);
  assert.equal(backup.evidence, "UNVERIFIED");
  const failed = grade([...read("", true), ...good], options);
  assert.equal(failed.status, "FAIL");
  assert.equal(failed.evidence, "PASS");
  const missing = grade(read("", false), options);
  assert.equal(missing.evidence, "UNVERIFIED");
  assert.deepEqual(missing.missingCommands, requiredCommands);
});

test("组合命令的总退出码不能证明被忽略的验收命令成功", () => {
  for (const cmd of [command + " || true", command + " ; echo done", command + " | cat"]) {
    const r = grade(pair("a", false, "bash", { command: cmd }));
    assert.equal(r.ok, false, cmd);
    assert.equal(r.status, "UNVERIFIED");
  }
});
