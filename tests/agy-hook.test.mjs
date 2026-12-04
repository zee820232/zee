import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repoKeyFor } from "../skills/zee/scripts/lib/repo-utils.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGY_GUARD = path.join(REPO_ROOT, "scripts", "agy-guard.mjs");
const ZEE_TOOL = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");

function makeTempRunsRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-runs-"));
}

function runHook(payload, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [AGY_GUARD], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `agy-guard 非法退出: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
}

function runZeeTool(args, { env = {} } = {}) {
  return execFileSync(process.execPath, [ZEE_TOOL, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("PreToolUse 安全命令返回空对象 {}，非 run_command 与未知事件直接透传", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-safe-"));
  try {
    assert.deepEqual(
      runHook({ hookEventName: "PreToolUse", cwd: repo, toolCall: { name: "read_file", args: { Path: "a.txt" } } }),
      {},
    );
    assert.deepEqual(
      runHook({ hookEventName: "PreToolUse", cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "git status" } } }),
      {},
    );
    // 未知事件（如 PostToolUse）绝不误路由进 PreToolUse 拦截
    assert.deepEqual(
      runHook({ hookEventName: "PostToolUse", cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } } }),
      {},
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("PreToolUse 拦截破坏性命令（交互态 force_ask，无头/过夜态 deny）与 denyCommands", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-guard-"));
  const runsRoot = makeTempRunsRoot();
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");

    const denyRes = runHook(
      {
        hookEventName: "PreToolUse",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "npm publish" } },
      },
      { env: { ZEE_RUNS_ROOT: runsRoot } },
    );
    assert.equal(denyRes.decision, "deny");

    const askRes = runHook(
      {
        hookEventName: "PreToolUse",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } },
      },
      { env: { CI: "", NON_INTERACTIVE: "", HEADLESS: "", ZEE_RUNS_ROOT: runsRoot } },
    );
    assert.equal(askRes.decision, "force_ask");

    const headlessRes = runHook(
      {
        hookEventName: "PreToolUse",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } },
      },
      { env: { CI: "1", ZEE_RUNS_ROOT: runsRoot } },
    );
    assert.equal(headlessRes.decision, "deny");
  } finally {
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Stop Hook 在 night running 且完全空闲时阻止静默断尾，非同会话或完成后放行", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-stop-"));
  const runsRoot = makeTempRunsRoot();
  const isoEnv = { ZEE_RUNS_ROOT: runsRoot };
  const cid = `cid-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let busDir = "";
  try {
    const init = JSON.parse(
      runZeeTool(["init-run", repo, "night-eval", "--mode", "night", "--conversation-id", cid], { env: isoEnv }),
    );
    busDir = init.busDir;
    runZeeTool(["update-state", busDir, "--status", "running", "--mode", "night"], { env: isoEnv });

    const blocked = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(blocked.decision, "continue");
    assert.match(blocked.reason, /night-eval/);

    assert.deepEqual(
      runHook(
        {
          hookEventName: "Stop",
          cwd: repo,
          conversationId: "other-conversation",
          fullyIdle: true,
          continuationActive: false,
        },
        { env: isoEnv },
      ),
      {},
    );

    runZeeTool(["update-state", busDir, "--status", "completed"], { env: isoEnv });
    assert.deepEqual(
      runHook(
        {
          hookEventName: "Stop",
          cwd: repo,
          conversationId: cid,
          fullyIdle: true,
          continuationActive: false,
        },
        { env: isoEnv },
      ),
      {},
    );

    // 超过 24h 的陈旧 running night 总线应放行，不再永久卡死 Stop
    const sp = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(sp, "utf8"));
    st.status = "running";
    st.updatedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sp, JSON.stringify(st, null, 2), "utf8");
    assert.deepEqual(
      runHook(
        {
          hookEventName: "Stop",
          cwd: repo,
          conversationId: cid,
          fullyIdle: true,
          continuationActive: false,
        },
        { env: isoEnv },
      ),
      {},
    );
  } finally {
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("v5.2.0 Stop Hook 四大边界：严防 null 跨会话劫持、多轮续命与无进展止损、子目录溯源与不被 completed 遮蔽", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-stop-v52-"));
  const runsRoot = makeTempRunsRoot();
  const isoEnv = { ZEE_RUNS_ROOT: runsRoot };
  const subDir = path.join(repo, "packages", "web");
  fs.mkdirSync(subDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const cid = `cid-v52-${Date.now()}`;
  try {
    // 1. conversationId=null 的夜跑记录，绝不能跨会话劫持带 conversationId 的无关窗口
    const noCid = JSON.parse(
      runZeeTool(["init-run", repo, "night-no-cid", "--mode", "night", "--conversation-id", "none"], { env: isoEnv }),
    );
    runZeeTool(["update-state", noCid.busDir, "--status", "running", "--mode", "night"], { env: isoEnv });

    assert.deepEqual(
      runHook(
        {
          hookEventName: "Stop",
          cwd: repo,
          conversationId: "unrelated-window-id",
          fullyIdle: true,
          continuationActive: false,
          terminationReason: "NO_TOOL_CALL",
        },
        { env: isoEnv },
      ),
      {},
      "conversationId=null 的夜跑总线不得跨会话劫持带 ID 的普通会话",
    );

    // 2. 子目录 cwd 溯源仓根 + 存在更新的 completed 总线不遮蔽活跃 running 总线
    const activeRun = JSON.parse(
      runZeeTool(["init-run", repo, "night-active", "--mode", "night", "--conversation-id", cid], { env: isoEnv }),
    );
    runZeeTool(
      ["update-state", activeRun.busDir, "--status", "running", "--mode", "night", "--unit-upsert", JSON.stringify({ id: "U1", status: "pending" })],
      { env: isoEnv },
    );
    const doneRun = JSON.parse(
      runZeeTool(["init-run", repo, "night-newer-done", "--mode", "night", "--conversation-id", cid], { env: isoEnv }),
    );
    runZeeTool(["update-state", doneRun.busDir, "--status", "completed", "--mode", "night"], { env: isoEnv });

    // continuationActive=true 且位于子目录 packages/web，依然正确续命并提示待完成单元 U1
    const cont1 = runHook(
      {
        hookEventName: "Stop",
        cwd: subDir,
        workspacePaths: [repo, `${repo}/`, subDir],
        conversationId: cid,
        executionNum: 1,
        fullyIdle: true,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(cont1.decision, "continue");
    assert.match(cont1.reason, /night-active/);
    assert.match(cont1.reason, /U1/);

    // 3. 连续无进展熔断（外部副作用指纹）：即使空刷 update-state 改变 updatedAt，无真实副作用变化连续 2 次也必须放行止损
    runZeeTool(["update-state", activeRun.busDir, "--status", "running"], { env: isoEnv });
    const cont2 = runHook(
      {
        hookEventName: "Stop",
        cwd: subDir,
        conversationId: cid,
        executionNum: 2,
        fullyIdle: true,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(cont2.decision, "continue");
    runZeeTool(["update-state", activeRun.busDir, "--status", "running"], { env: isoEnv });
    const stagnantStop = runHook(
      {
        hookEventName: "Stop",
        cwd: subDir,
        conversationId: cid,
        executionNum: 3,
        fullyIdle: true,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(stagnantStop, {}, "空刷 updatedAt 但无外部副作用推进连续 2 次唤醒必须放行止损");

    // 4. 发生真实副作用（写入决策行）后重置停滞计数，恢复续命
    runZeeTool(
      ["log-decision", activeRun.busDir, "--unit", "U1", "--phase", "exec", "--decision", "progress", "--why", "real", "--result", "pass"],
      { env: isoEnv },
    );
    const resumed = runHook(
      {
        hookEventName: "Stop",
        cwd: subDir,
        conversationId: cid,
        executionNum: 4,
        fullyIdle: true,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(resumed.decision, "continue", "真实副作用产出后应重置停滞计数并继续守夜");

    // 超过最大续命次数直接放行
    runZeeTool(["update-state", activeRun.busDir, "--status", "running"], { env: isoEnv });
    assert.deepEqual(
      runHook(
        {
          hookEventName: "Stop",
          cwd: repo,
          conversationId: cid,
          executionNum: 8,
          fullyIdle: true,
          continuationActive: true,
          terminationReason: "NO_TOOL_CALL",
        },
        { env: { ...isoEnv, ZEE_MAX_NIGHT_CONTINUATIONS: "8" } },
      ),
      {},
    );
  } finally {
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("v5.4.0 Stop Hook：ANTIGRAVITY_CONVERSATION_ID 自动绑定、纯日志单次豁免、上限/全阻塞转 handoff 与 planned/门禁单次收口提醒", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-v54-"));
  const runsRoot = makeTempRunsRoot();
  const isoEnv = { ZEE_RUNS_ROOT: runsRoot };
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
  fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".agents", "zee.project.json"),
    JSON.stringify({ denyCommands: ["npm publish"], riskPaths: ["src/core-risk.js"] }),
    "utf8",
  );
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "core-risk.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

  const autoCid = `agy-auto-${Date.now()}`;
  try {
    // 1. 未显式传 --conversation-id 时，优先按 ANTIGRAVITY_CONVERSATION_ID（高于 T3CODE_THREAD_ID）自动绑定并唤醒 Stop
    const initNight = JSON.parse(
      runZeeTool(["init-run", repo, "night-auto-cid", "--mode", "night"], {
        env: { ...isoEnv, ANTIGRAVITY_CONVERSATION_ID: autoCid, T3CODE_THREAD_ID: "t3-other-thread" },
      }),
    );
    assert.equal(initNight.conversationId, autoCid);

    runZeeTool(
      ["update-state", initNight.busDir, "--status", "running", "--unit-upsert", JSON.stringify({ id: "U1", status: "pending" })],
      { env: { ...isoEnv, ANTIGRAVITY_CONVERSATION_ID: autoCid } },
    );

    const stop1 = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: autoCid,
        executionNum: 0,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(stop1.decision, "continue");

    // 2. 达到 maxContinuations 时原子将 state.json 置为 handoff 并写 events.jsonl，后续 executionNum=0 不再幽灵劫持
    const stopMax = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: autoCid,
        executionNum: 3,
        fullyIdle: true,
        continuationActive: true,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: { ...isoEnv, ZEE_MAX_NIGHT_CONTINUATIONS: "3" } },
    );
    assert.deepEqual(stopMax, {});
    const afterMaxState = JSON.parse(fs.readFileSync(path.join(initNight.busDir, "state.json"), "utf8"));
    assert.equal(afterMaxState.status, "handoff");
    assert.equal(afterMaxState.stopReason, "max_continuations_reached");
    assert.equal(fs.existsSync(path.join(initNight.busDir, "events.jsonl")), true);

    const afterHandoffTurn = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: autoCid,
        executionNum: 0,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(afterHandoffTurn, {}, "转入 handoff 后新普通对话回合不得再被幽灵 running 劫持");

    // 3. planned 只读态出现越权脏文件时单次提醒（!continuationActive），同一脏集第二次不再死循环
    const planCid = `agy-plan-${Date.now()}`;
    const planInit = JSON.parse(
      runZeeTool(["init-run", repo, "plan-guard", "--conversation-id", planCid], { env: isoEnv }),
    );
    runZeeTool(["update-state", planInit.busDir, "--status", "planned"], { env: isoEnv });
    fs.writeFileSync(path.join(repo, "src", "illegal-in-plan.js"), "export const bad = true;\n", "utf8");

    const planWarn1 = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: planCid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(planWarn1.decision, "continue");
    assert.match(planWarn1.reason, /planned.*illegal-in-plan\.js/);

    const planWarn2 = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: planCid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(planWarn2, {}, "同一越权脏集仅单次提醒，避免卡死退出");
    fs.rmSync(path.join(repo, "src", "illegal-in-plan.js"), { force: true });

    // 4. running/completed 收口时检出未会签 riskPaths 或测试聚焦标记单次提醒
    runZeeTool(["update-state", planInit.busDir, "--status", "running"], { env: isoEnv });
    fs.writeFileSync(path.join(repo, "src", "core-risk.js"), "export const v = 2;\n", "utf8");
    const riskWarn = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: planCid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(riskWarn.decision, "continue");
    assert.match(riskWarn.reason, /riskPath:src\/core-risk\.js/);
  } finally {
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Batch R4: 基线脏文件含 test.skip 不误报门禁篡改、非 idle Stop 快速短路与 decisions.tsv 尾部 8KB 会签检查", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-r4-"));
  const runsRoot = makeTempRunsRoot();
  const isoEnv = { ZEE_RUNS_ROOT: runsRoot };
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({ riskPaths: ["src/core-risk.js"] }),
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "legacy.test.js"), "test('a', () => {});\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "feature.js"), "export const x = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "core-risk.js"), "export const r = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 1. 运行前基线脏文件已含 test.skip
    fs.writeFileSync(path.join(repo, "src", "legacy.test.js"), "test.skip('legacy', () => {});\n", "utf8");

    const cid = `agy-r4-${Date.now()}`;
    const busDir = path.join(runsRoot, repoKeyFor(repo), "r4-baseline-check");
    fs.mkdirSync(busDir, { recursive: true });
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(busDir, "state.json"),
      JSON.stringify({
        slug: "r4-baseline-check",
        repoRoot: repo,
        mode: "standard",
        status: "running",
        conversationId: cid,
        baselineDirtyFiles: ["src/legacy.test.js"],
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
      "utf8",
    );

    // 2. 新增干净改动（已跟踪 feature.js + 未跟踪 clean-new.js）绝不应因基线 legacy.test.js 的 test.skip 误报
    fs.writeFileSync(path.join(repo, "src", "feature.js"), "export const x = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "clean-new.js"), "export const clean = true;\n", "utf8");

    const cleanRes = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        workspacePaths: [repo, `${repo}/`],
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(cleanRes, {}, "基线脏文件中的 test.skip 不得触发误报门禁篡改告警");

    // 3. 当非基线新改文件真正引入 test.only 时，必须准确检出
    fs.writeFileSync(path.join(repo, "src", "feature.js"), "test.only('cheat', () => {});\n", "utf8");
    const tamperRes = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(tamperRes.decision, "continue");
    assert.match(tamperRes.reason, /test-gaming:test\.only @ src\/feature\.js/);
    assert.doesNotMatch(tamperRes.reason, /legacy\.test\.js/);

    // 恢复 feature.js，测试 decisions.tsv 尾部 8KB 读取
    fs.writeFileSync(path.join(repo, "src", "feature.js"), "export const x = 2;\n", "utf8");
    fs.rmSync(path.join(busDir, ".stop-gate-reminded.json"), { force: true });
    fs.writeFileSync(path.join(repo, "src", "core-risk.js"), "export const r = 2;\n", "utf8");

    const padding = `${"2026-12-03T00:00:00Z\tU1\texec\tstep\tok\tev\tpass\n".repeat(300)}`;
    assert.ok(Buffer.byteLength(padding, "utf8") > 12 * 1024);

    // 仅头部（>12KB 之前）含 GATE_CHANGE_RATIONALE -> 超出尾部 8KB 窗口，不豁免
    fs.writeFileSync(
      path.join(busDir, "decisions.tsv"),
      `ts\tunit\tphase\tdecision\twhy\tevidence\tresult\n2026-12-03T00:00:00Z\tU0\tgate\tGATE_CHANGE_RATIONALE\told\t-\tpass\n${padding}`,
      "utf8",
    );
    const oldRationaleRes = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.equal(oldRationaleRes.decision, "continue");
    assert.match(oldRationaleRes.reason, /riskPath:src\/core-risk\.js/);

    // 尾部 8KB 内追加 GATE_CHANGE_RATIONALE -> 识别会签，放行
    fs.rmSync(path.join(busDir, ".stop-gate-reminded.json"), { force: true });
    fs.appendFileSync(
      path.join(busDir, "decisions.tsv"),
      "2026-12-03T00:10:00Z\tU2\tgate\tGATE_CHANGE_RATIONALE\tapproved\tcross-family\tpass\n",
      "utf8",
    );
    const tailRationaleRes = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(tailRationaleRes, {}, "decisions.tsv 尾部 8KB 含 GATE_CHANGE_RATIONALE 应放行");

    // 4. fullyIdle !== true 在动态 import 前快速短路返回 {}，即使存在活跃 night running 总线也不写 .stop-guard.json
    const nightBus = path.join(runsRoot, repoKeyFor(repo), "r4-night-fastbail");
    fs.mkdirSync(nightBus, { recursive: true });
    fs.writeFileSync(
      path.join(nightBus, "state.json"),
      JSON.stringify({
        slug: "r4-night-fastbail",
        repoRoot: repo,
        mode: "night",
        status: "running",
        conversationId: cid,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
      "utf8",
    );
    const nonIdleRes = runHook(
      {
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: false,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      },
      { env: isoEnv },
    );
    assert.deepEqual(nonIdleRes, {});
    assert.equal(fs.existsSync(path.join(nightBus, ".stop-guard.json")), false);
  } finally {
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Stop Hook 请求缺少 conversationId 时不接管其他会话的夜间运行", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-nocid-"));
  const runsRoot = makeTempRunsRoot();
  const isoEnv = { ZEE_RUNS_ROOT: runsRoot, ANTIGRAVITY_CONVERSATION_ID: "", PI_SESSION_ID: "", T3CODE_THREAD_ID: "" };
  execFileSync("git", ["init", "-q"], { cwd: repo });
  try {
    const foreign = JSON.parse(
      runZeeTool(["init-run", repo, "night-foreign", "--mode", "night", "--conversation-id", "session-A"], { env: isoEnv }),
    );
    runZeeTool(["update-state", foreign.busDir, "--status", "running", "--mode", "night"], { env: isoEnv });
    const statePath = path.join(foreign.busDir, "state.json");
    const stopPayload = {
      hookEventName: "Stop",
      cwd: repo,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
      executionNum: 8,
    };

    // 1. 请求没有会话 ID、环境里也没有：不得改写 session-A 的运行
    assert.deepEqual(runHook(stopPayload, { env: isoEnv }), {});
    const after = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(after.status, "running", "其他会话的夜间运行不得被转成 handoff");
    assert.equal(after.stopReason ?? null, null);

    // 2. 请求没有会话 ID，但宿主环境变量给出 session-A：按同一会话处理
    const sameSession = runHook({ ...stopPayload, executionNum: 0 }, { env: { ...isoEnv, ANTIGRAVITY_CONVERSATION_ID: "session-A" } });
    assert.equal(sameSession.decision, "continue");

    // 3. 没有绑定会话的夜间运行仍由不带会话 ID 的请求接管
    runZeeTool(["update-state", foreign.busDir, "--status", "completed"], { env: isoEnv });
    const unbound = JSON.parse(
      runZeeTool(["init-run", repo, "night-unbound", "--mode", "night", "--conversation-id", "none"], { env: isoEnv }),
    );
    runZeeTool(["update-state", unbound.busDir, "--status", "running", "--mode", "night"], { env: isoEnv });
    assert.equal(runHook({ ...stopPayload, executionNum: 0 }, { env: isoEnv }).decision, "continue");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(runsRoot, { recursive: true, force: true });
  }
});
