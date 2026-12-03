import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const AGY_GUARD = path.join(REPO_ROOT, "scripts", "agy-guard.mjs");
const ZEE_TOOL = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");

function runHook(payload, { env = {} } = {}) {
  const res = spawnSync(process.execPath, [AGY_GUARD], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  assert.equal(res.status, 0, `agy-guard 非法退出: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || "{}");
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
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");

    const denyRes = runHook({
      hookEventName: "PreToolUse",
      cwd: repo,
      toolCall: { name: "run_command", args: { CommandLine: "npm publish" } },
    });
    assert.equal(denyRes.decision, "deny");

    const askRes = runHook(
      {
        hookEventName: "PreToolUse",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } },
      },
      { env: { CI: "", NON_INTERACTIVE: "", HEADLESS: "" } },
    );
    assert.equal(askRes.decision, "force_ask");

    const headlessRes = runHook(
      {
        hookEventName: "PreToolUse",
        cwd: repo,
        toolCall: { name: "run_command", args: { CommandLine: "git push --force origin main" } },
      },
      { env: { CI: "1" } },
    );
    assert.equal(headlessRes.decision, "deny");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Stop Hook 在 night running 且完全空闲时阻止静默断尾，非同会话或完成后放行", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-stop-"));
  const cid = `cid-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let busDir = "";
  try {
    const init = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "night-eval", "--mode", "night", "--conversation-id", cid], {
        encoding: "utf8",
      }),
    );
    busDir = init.busDir;
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", busDir, "--status", "running", "--mode", "night"], {
      encoding: "utf8",
    });

    const blocked = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: cid,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(blocked.decision, "continue");
    assert.match(blocked.reason, /night-eval/);

    assert.deepEqual(
      runHook({
        hookEventName: "Stop",
        cwd: repo,
        conversationId: "other-conversation",
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );

    execFileSync(process.execPath, [ZEE_TOOL, "update-state", busDir, "--status", "completed"], { encoding: "utf8" });
    assert.deepEqual(
      runHook({
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );

    // 超过 24h 的陈旧 running night 总线应放行，不再永久卡死 Stop
    const sp = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(sp, "utf8"));
    st.status = "running";
    st.updatedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sp, JSON.stringify(st, null, 2), "utf8");
    assert.deepEqual(
      runHook({
        hookEventName: "Stop",
        cwd: repo,
        conversationId: cid,
        fullyIdle: true,
        continuationActive: false,
      }),
      {},
    );
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("v5.2.0 Stop Hook 四大边界：严防 null 跨会话劫持、多轮续命与无进展止损、子目录溯源与不被 completed 遮蔽", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-stop-v52-"));
  const subDir = path.join(repo, "packages", "web");
  fs.mkdirSync(subDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const cid = `cid-v52-${Date.now()}`;
  let repoRunsParent = "";
  try {
    // 1. conversationId=null 的夜跑记录，绝不能跨会话劫持带 conversationId 的无关窗口
    const noCid = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "night-no-cid", "--mode", "night", "--conversation-id", "none"], {
        encoding: "utf8",
      }),
    );
    repoRunsParent = path.dirname(noCid.busDir);
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", noCid.busDir, "--status", "running", "--mode", "night"], { encoding: "utf8" });

    assert.deepEqual(
      runHook({
        hookEventName: "Stop",
        cwd: repo,
        conversationId: "unrelated-window-id",
        fullyIdle: true,
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL",
      }),
      {},
      "conversationId=null 的夜跑总线不得跨会话劫持带 ID 的普通会话",
    );

    // 2. 子目录 cwd 溯源仓根 + 存在更新的 completed 总线不遮蔽活跃 running 总线
    const activeRun = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "night-active", "--mode", "night", "--conversation-id", cid], {
        encoding: "utf8",
      }),
    );
    execFileSync(
      process.execPath,
      [ZEE_TOOL, "update-state", activeRun.busDir, "--status", "running", "--mode", "night", "--unit-upsert", JSON.stringify({ id: "U1", status: "pending" })],
      { encoding: "utf8" },
    );
    const doneRun = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "night-newer-done", "--mode", "night", "--conversation-id", cid], {
        encoding: "utf8",
      }),
    );
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", doneRun.busDir, "--status", "completed", "--mode", "night"], {
      encoding: "utf8",
    });

    // continuationActive=true 且位于子目录 packages/web，依然正确续命并提示待完成单元 U1
    const cont1 = runHook({
      hookEventName: "Stop",
      cwd: subDir,
      conversationId: cid,
      executionNum: 1,
      fullyIdle: true,
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(cont1.decision, "continue");
    assert.match(cont1.reason, /night-active/);
    assert.match(cont1.reason, /U1/);

    // 3. 连续无进展熔断（外部副作用指纹）：即使空刷 update-state 改变 updatedAt，无真实副作用变化连续 2 次也必须放行止损
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", activeRun.busDir, "--status", "running"], { encoding: "utf8" });
    const cont2 = runHook({
      hookEventName: "Stop",
      cwd: subDir,
      conversationId: cid,
      executionNum: 2,
      fullyIdle: true,
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(cont2.decision, "continue");
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", activeRun.busDir, "--status", "running"], { encoding: "utf8" });
    const stagnantStop = runHook({
      hookEventName: "Stop",
      cwd: subDir,
      conversationId: cid,
      executionNum: 3,
      fullyIdle: true,
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(stagnantStop, {}, "空刷 updatedAt 但无外部副作用推进连续 2 次唤醒必须放行止损");

    // 4. 发生真实副作用（写入决策行）后重置停滞计数，恢复续命
    execFileSync(
      process.execPath,
      [ZEE_TOOL, "log-decision", activeRun.busDir, "--unit", "U1", "--phase", "exec", "--decision", "progress", "--why", "real", "--result", "pass"],
      { encoding: "utf8" },
    );
    const resumed = runHook({
      hookEventName: "Stop",
      cwd: subDir,
      conversationId: cid,
      executionNum: 4,
      fullyIdle: true,
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(resumed.decision, "continue", "真实副作用产出后应重置停滞计数并继续守夜");

    // 超过最大续命次数直接放行
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", activeRun.busDir, "--status", "running"], { encoding: "utf8" });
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
        { env: { ZEE_MAX_NIGHT_CONTINUATIONS: "8" } },
      ),
      {},
    );
  } finally {
    if (repoRunsParent) fs.rmSync(repoRunsParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("v5.4.0 Stop Hook：ANTIGRAVITY_CONVERSATION_ID 自动绑定、纯日志单次豁免、上限/全阻塞转 handoff 与 planned/门禁单次收口提醒", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-agy-v54-"));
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
  let runsParent = "";
  try {
    // 1. 未显式传 --conversation-id 时，优先按 ANTIGRAVITY_CONVERSATION_ID（高于 T3CODE_THREAD_ID）自动绑定并唤醒 Stop
    const initNight = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "night-auto-cid", "--mode", "night"], {
        encoding: "utf8",
        env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: autoCid, T3CODE_THREAD_ID: "t3-other-thread" },
      }),
    );
    runsParent = path.dirname(initNight.busDir);
    assert.equal(initNight.conversationId, autoCid);

    execFileSync(
      process.execPath,
      [ZEE_TOOL, "update-state", initNight.busDir, "--status", "running", "--unit-upsert", JSON.stringify({ id: "U1", status: "pending" })],
      { encoding: "utf8", env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: autoCid } },
    );

    const stop1 = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: autoCid,
      executionNum: 0,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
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
      { env: { ZEE_MAX_NIGHT_CONTINUATIONS: "3" } },
    );
    assert.deepEqual(stopMax, {});
    const afterMaxState = JSON.parse(fs.readFileSync(path.join(initNight.busDir, "state.json"), "utf8"));
    assert.equal(afterMaxState.status, "handoff");
    assert.equal(afterMaxState.stopReason, "max_continuations_reached");
    assert.equal(fs.existsSync(path.join(initNight.busDir, "events.jsonl")), true);

    const afterHandoffTurn = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: autoCid,
      executionNum: 0,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(afterHandoffTurn, {}, "转入 handoff 后新普通对话回合不得再被幽灵 running 劫持");

    // 3. planned 只读态出现越权脏文件时单次提醒（!continuationActive），同一脏集第二次不再死循环
    const planCid = `agy-plan-${Date.now()}`;
    const planInit = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "init-run", repo, "plan-guard", "--conversation-id", planCid], { encoding: "utf8" }),
    );
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", planInit.busDir, "--status", "planned"], { encoding: "utf8" });
    fs.writeFileSync(path.join(repo, "src", "illegal-in-plan.js"), "export const bad = true;\n", "utf8");

    const planWarn1 = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: planCid,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(planWarn1.decision, "continue");
    assert.match(planWarn1.reason, /planned.*illegal-in-plan\.js/);

    const planWarn2 = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: planCid,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(planWarn2, {}, "同一越权脏集仅单次提醒，避免卡死退出");
    fs.rmSync(path.join(repo, "src", "illegal-in-plan.js"), { force: true });

    // 4. running/completed 收口时检出未会签 riskPaths 或测试聚焦标记单次提醒
    execFileSync(process.execPath, [ZEE_TOOL, "update-state", planInit.busDir, "--status", "running"], { encoding: "utf8" });
    fs.writeFileSync(path.join(repo, "src", "core-risk.js"), "export const v = 2;\n", "utf8");
    const riskWarn = runHook({
      hookEventName: "Stop",
      cwd: repo,
      conversationId: planCid,
      fullyIdle: true,
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.equal(riskWarn.decision, "continue");
    assert.match(riskWarn.reason, /riskPath:src\/core-risk\.js/);
  } finally {
    if (runsParent) fs.rmSync(runsParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
