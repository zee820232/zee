import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getRunsRoot } from "../skills/zee/scripts/lib/guard-core.mjs";
import { run as runZeeToolInProc } from "../skills/zee/scripts/zee-tool.mjs";
import {
  createInProcessFakePiSpawner,
  createShardedTestRegistrar,
  ensureShared2100SrcFixture,
  fastGitExec as execFileSync,
  fastMkdtemp,
  initFastGitRepo,
  fastRmDir,
} from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url, { workers: 4 });
const after = test.after;

const PREV_RUNS_ROOT = process.env.ZEE_RUNS_ROOT;
const ISOLATED_RUNS_ROOT = fastMkdtemp("zee-pi-ext-runs-");
process.env.ZEE_RUNS_ROOT = ISOLATED_RUNS_ROOT;
after(() => {
  if (PREV_RUNS_ROOT === undefined) delete process.env.ZEE_RUNS_ROOT;
  else process.env.ZEE_RUNS_ROOT = PREV_RUNS_ROOT;
  fastRmDir(ISOLATED_RUNS_ROOT);
});
import {
  classifyTransientProviderFailure,
  clearModelCooldown,
  findHealthyPiFallback,
  recordModelCooldown,
} from "../skills/zee/scripts/lib/provider-health.mjs";
import { repoKeyFor } from "../skills/zee/scripts/lib/repo-utils.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") return { url: "zee-mock://pi-coding-agent", shortCircuit: true };
    if (specifier === "typebox") return { url: "zee-mock://typebox", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "zee-mock://pi-coding-agent") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const DEFAULT_MAX_BYTES = 32768;
          export const DEFAULT_MAX_LINES = 500;
          export function isToolCallEventType(name, evt) {
            return Boolean(evt && evt.toolName === name);
          }
          export function truncateHead(text, opts = {}) {
            const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
            const buf = Buffer.from(String(text || ""), "utf8");
            if (buf.length <= maxBytes) return { truncated: false, content: String(text || ""), totalBytes: buf.length, outputBytes: buf.length };
            const sliced = buf.subarray(0, maxBytes).toString("utf8");
            return { truncated: true, content: sliced, totalBytes: buf.length, outputBytes: Buffer.byteLength(sliced, "utf8") };
          }
        `,
      };
    }
    if (url === "zee-mock://typebox") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const Type = {
            Object: (p, o) => ({ type: "object", properties: p, ...o }),
            String: (o) => ({ type: "string", ...o }),
            Number: (o) => ({ type: "number", ...o }),
            Boolean: (o) => ({ type: "boolean", ...o }),
            Array: (i, o) => ({ type: "array", items: i, ...o }),
            Optional: (x) => ({ optional: true, inner: x }),
            Union: (x, o) => ({ union: x, ...o }),
            Literal: (v) => ({ literal: v }),
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  default: zeeExtension,
  expandBundledZeeSkill,
  resolvePiProviderModel,
  resolveSafeWorktreeBranch,
  recordSubagentBudgetAndCutoff,
  getPiInvocation,
  resolveEffectiveSubagentTimeout,
  readGitSnapshot,
  formatZeeStatusBadge,
  readActiveRunUnitProgress,
  readActiveHudRun,
  findUnfinishedNightRun,
  loadBundledAutoSkills,
  buildCompactPickupCapsule,
  persistPartialSalvage,
  normalizeBuildOrTestCommand,
  extractToolErrorSignature,
  isAlternatingSixStepCycle,
  reserveSubagentBudgetSlot,
  releaseSubagentBudgetSlot,
  setSubagentSpawner,
} = await import(pathToFileURL(path.join(REPO_ROOT, "pi-extension", "index.ts")).href);
setSubagentSpawner(createInProcessFakePiSpawner());
after(() => setSubagentSpawner(null));

async function runZeeTool(args) {
  const res = await runZeeToolInProc(args);
  assert.equal(res.code, 0, `zee-tool 失败: ${res.stderr || res.stdout}`);
  return res.stdout;
}
const hudLib = await import(pathToFileURL(path.join(REPO_ROOT, "pi-extension", "hud.ts")).href);
const { default: zeeWorkerGuard, detectProtectedPathBashWrite } = await import(
  pathToFileURL(path.join(REPO_ROOT, "pi-extension", "worker-guard.ts")).href,
);

function createMockPi({ cwd = REPO_ROOT, hasUI = true, mode = "interactive", sessionId = "", model = undefined } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const shortcuts = new Map();
  const tools = new Map();
  const entries = [];
  const messages = [];
  const customMessages = [];
  const flags = new Map();
  const statuses = [];
  const notifications = [];
  let footerCalls = 0;

  const ctx = {
    cwd,
    hasUI,
    mode,
    model,
    sessionManager: {
      getBranch: () => entries,
      ...(sessionId ? { getSessionId: () => sessionId } : {}),
    },
    ui: {
      setStatus(key, value) {
        statuses.push({ key, value });
      },
      setFooter() {
        footerCalls += 1;
      },
      notify(msg, level) {
        notifications.push({ msg, level });
      },
    },
  };

  const pi = {
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    registerFlag(name, spec) {
      flags.set(name, spec?.default);
    },
    getFlag(name) {
      return flags.get(name);
    },
    registerCommand(name, spec) {
      commands.set(name, spec);
    },
    registerShortcut(key, spec) {
      shortcuts.set(key, spec);
    },
    registerTool(spec) {
      tools.set(spec.name, spec);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendUserMessage(msg, opts) {
      messages.push({ msg, opts });
    },
    sendMessage(msg, opts) {
      customMessages.push({ msg, opts });
    },
  };

  const emit = async (event, payload = {}) => {
    const list = handlers.get(event) || [];
    let last;
    for (const fn of list) {
      last = await fn(payload, ctx);
      if (last !== undefined) return last;
    }
    return last;
  };

  return {
    pi,
    ctx,
    commands,
    shortcuts,
    tools,
    entries,
    messages,
    customMessages,
    flags,
    statuses,
    notifications,
    emit,
    getFooterCalls: () => footerCalls,
  };
}

test("扩展仅注册 19 个干净命令（按预设顺序）、1 个工具、0 快捷键且不接管 footer", () => {
  const m = createMockPi();
  zeeExtension(m.pi);
  assert.deepEqual([...m.commands.keys()], [
    "zee",
    "zee-plan",
    "zee-help",
    "zee-restate",
    "zee-why",
    "zee-mode",
    "zee-hud",
    "zee-catchup",
    "zee-verify",
    "zee-review",
    "zee-interrogate",
    "zee-arena",
    "zee-prove",
    "zee-night",
    "zee-retro",
    "zee-automate",
    "zee-reframe",
    "zee-unslop",
    "zee-setup",
  ]);
  assert.equal(m.shortcuts.size, 0);
  assert.deepEqual([...m.tools.keys()], ["zee_subagent"]);
  assert.equal(m.getFooterCalls(), 0);
  assert.equal(expandBundledZeeSkill("zee-plan", "make game").includes('<skill name="zee-plan"'), true);
});

test("v5.2.0 路由注入默认 auto 开箱即用、非交互 pi -p 正常注入、off 删除、ZEE_WORKER=1 不注入", async () => {
  const m = createMockPi();
  zeeExtension(m.pi);

  // 默认即为 auto 自动驾驶模式
  const defaultAutoSections = {};
  await m.emit("before_agent_start", { messageType: "user", prompt: "build feature", systemPromptOptions: { sections: defaultAutoSections } });
  assert.match(defaultAutoSections.zee, /zee 个人主厨自动驾驶路由/);

  // 手动切换 off 后删除注入
  await m.commands.get("zee-mode").handler("off", m.ctx);
  assert.equal(m.statuses.at(-1)?.value, undefined);
  const offSections = { zee: "stale" };
  await m.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPromptOptions: { sections: offSections } });
  assert.equal(offSections.zee, undefined);

  // 非交互模式 (!ctx.hasUI，例如 pi -p) 主进程不能被误判为子代理
  const mHeadless = createMockPi({ hasUI: false, mode: "print" });
  zeeExtension(mHeadless.pi);
  const headlessSections = {};
  await mHeadless.emit("before_agent_start", { messageType: "user", prompt: "fix bug", systemPromptOptions: { sections: headlessSections } });
  assert.match(headlessSections.zee, /zee 个人主厨自动驾驶路由/, "非交互主进程不应因 !ctx.hasUI 丢失路由注入");

  // 子代理环境静默隔离
  process.env.ZEE_WORKER = "1";
  try {
    const workerSections = { zee: "stale" };
    await mHeadless.emit("before_agent_start", { messageType: "user", prompt: "do work", systemPromptOptions: { sections: workerSections } });
    assert.equal(workerSections.zee, undefined);
  } finally {
    delete process.env.ZEE_WORKER;
  }
});

test("writeGate 保护锁守卫 write/edit 与 denyCommands，支持自然语言解锁且不误拦只读 Bash", async () => {
  const repo = fastMkdtemp("zee-pi-gate-");
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);

    await m.commands.get("zee-plan").handler("init", m.ctx);
    assert.equal(m.statuses.at(-1)?.value, "zee:plan🔒");

    const allowPlan = await m.emit("tool_call", { toolName: "write", input: { path: "plan.md" } });
    assert.equal(allowPlan, undefined);

    const blockSrc = await m.emit("tool_call", { toolName: "write", input: { path: "src/app.ts" } });
    assert.equal(blockSrc?.block, true);

    // 自然语言确认（如 LGTM / 好的，按计划开始）可自动解锁 plan 锁
    await m.emit("before_agent_start", { messageType: "user", prompt: "LGTM proceed", systemPromptOptions: { sections: {} } });
    assert.equal(m.statuses.at(-1)?.value, "zee:auto");
    assert.equal(await m.emit("tool_call", { toolName: "write", input: { path: "src/app.ts" } }), undefined);

    const allowBash = await m.emit("tool_call", { toolName: "bash", input: { command: "git status && node --version" } });
    assert.equal(allowBash, undefined);

    const blockDeny = await m.emit("tool_call", { toolName: "bash", input: { command: "npm publish" } });
    assert.equal(blockDeny?.block, true);

    const blockDestroy = await m.emit("tool_call", { toolName: "bash", input: { command: "git push --force origin main" } });
    assert.equal(blockDestroy?.block, true);

    // review 锁结束自动释放回到 zee:auto
    await m.commands.get("zee-review").handler("", m.ctx);
    assert.equal(m.statuses.at(-1)?.value, "zee:rev🔒");
    await m.emit("agent_settled", {});
    assert.equal(m.statuses.at(-1)?.value, "zee:auto");

    // /zee-interrogate、/zee-why、/zee-catchup、/zee-help、/zee-restate 进入只读 review 锁，展开后再进 before_agent_start 锁不能自毁
    for (const cmd of ["zee-interrogate", "zee-why", "zee-catchup", "zee-help", "zee-restate"]) {
      await m.commands.get(cmd).handler("", m.ctx);
      assert.equal(m.statuses.at(-1)?.value, "zee:rev🔒", `${cmd} 应加 review 锁`);
      await m.emit("before_agent_start", { messageType: "user", prompt: m.messages.at(-1).msg, systemPromptOptions: { sections: {} } });
      assert.equal(m.statuses.at(-1)?.value, "zee:rev🔒");
      assert.equal((await m.emit("tool_call", { toolName: "write", input: { path: "src/a.js" } }))?.block, true);
      await m.emit("agent_settled", {});
      assert.equal(m.statuses.at(-1)?.value, "zee:auto");
    }

    // /zee-automate、/zee-unslop、/zee-reframe、/zee-arena、/zee-prove 不加锁
    for (const cmd of ["zee-automate", "zee-unslop", "zee-reframe", "zee-arena", "zee-prove"]) {
      await m.commands.get(cmd).handler("README.md", m.ctx);
      assert.equal(m.statuses.at(-1)?.value, "zee:auto");
      assert.equal(m.messages.at(-1).msg.includes(`<skill name="${cmd}"`), true);
    }

    // /zee-verify run 展开后再进 before_agent_start，锁不能自毁
    await m.commands.get("zee-verify").handler("run 请执行验证", m.ctx);
    assert.equal(m.statuses.at(-1)?.value, "zee:rev🔒");
    await m.emit("before_agent_start", {
      messageType: "user",
      prompt: m.messages.at(-1).msg,
      systemPromptOptions: { sections: {} },
    });
    assert.equal(m.statuses.at(-1)?.value, "zee:rev🔒");
    const blockVerifyWrite = await m.emit("tool_call", { toolName: "write", input: { path: "src/a.js" } });
    assert.equal(blockVerifyWrite?.block, true);
    await m.emit("agent_settled", {});

    // /zee plan|review 经 expandBundledZeeSkill 展开后再进 before_agent_start，锁不能自毁
    for (const [subArg, expectedBadge] of [
      ["plan 规划", "zee:plan🔒"],
      ["review 审查", "zee:rev🔒"],
    ]) {
      await m.commands.get("zee").handler(subArg, m.ctx);
      await m.emit("before_agent_start", {
        messageType: "user",
        prompt: m.messages.at(-1).msg,
        systemPromptOptions: { sections: {} },
      });
      assert.equal(m.statuses.at(-1)?.value, expectedBadge);
      const blk = await m.emit("tool_call", { toolName: "edit", input: { path: "src/a.js" } });
      assert.equal(blk?.block, true);
      await m.emit("agent_settled", {});
    }

    // /zee init 统一归入 plan 锁（带 --autopilot 则不挂锁直通），并向下兼容旧分支 init-design 恢复
    const cleanRepo = fastMkdtemp("zee-pi-init-");
    try {
      const mInit = createMockPi({ cwd: cleanRepo });
      zeeExtension(mInit.pi);
      await mInit.commands.get("zee").handler("init 初始化", mInit.ctx);
      await mInit.emit("before_agent_start", {
        messageType: "user",
        prompt: mInit.messages.at(-1).msg,
        systemPromptOptions: { sections: {} },
      });
      assert.equal(mInit.statuses.at(-1)?.value, "zee:plan🔒");
      const blkInit = await mInit.emit("tool_call", { toolName: "edit", input: { path: "src/a.js" } });
      assert.equal(blkInit?.block, true);
      assert.equal(await mInit.emit("tool_call", { toolName: "write", input: { path: "SPEC.md" } }), undefined);

      // 兼容旧分支条目 zee-gate: "init-design" -> 恢复为 plan🔒
      mInit.entries.push({ type: "custom", customType: "zee-gate", data: { gate: "init-design" } });
      await mInit.emit("session_start", {});
      assert.equal(mInit.statuses.at(-1)?.value, "zee:plan🔒");
    } finally {
      fastRmDir(cleanRepo);
    }
  } finally {
    fastRmDir(repo);
  }
});

test("agent_settled 在存在未完结且无晨报的 night 任务时发出状态栏与通知提醒", async () => {
  const repo = fastMkdtemp("zee-night-warn-");
  let busDir = "";
  try {
    const init = JSON.parse(await runZeeTool(["init-run", repo, "night-guard", "--mode", "night"]));
    busDir = init.busDir;
    await runZeeTool(["update-state", busDir, "--status", "running", "--mode", "night", "--resume-next", "U2"]);

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    await m.emit("agent_settled", {});
    assert.equal(m.statuses.at(-1)?.value, "zee:night⚠");
    assert.ok(m.notifications.some((n) => n.level === "warning" && /night-guard/.test(n.msg)));
  } finally {
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(repo);
  }
});

test("resolvePiProviderModel 支持 Schema v3 槽位归一与防伪 provider 校验", () => {
  const tmp = fastMkdtemp("zee-pi-cfg-");
  const cfgPath = path.join(tmp, "zee-config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        slots: {
          fast: { prefer: { bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } } } },
          workhorse: { prefer: { bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } } },
          adversary: { prefer: { bindings: { pi: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } } } },
        },
      }),
      "utf8",
    );

    const n1 = resolvePiProviderModel("vm", "claude-sonnet-5-5", cfgPath);
    assert.equal(n1.provider, "magpie");
    assert.equal(n1.model, "magpie-2/vm/claude-sonnet-5-5");

    const n2 = resolvePiProviderModel(undefined, "gpt-6.2-astra", cfgPath);
    assert.equal(n2.provider, "magpie");
    assert.equal(n2.model, "auto/gpt-6.2-astra");

    assert.throws(() => resolvePiProviderModel("devin", "unknown-model", cfgPath), /不是有效的 Pi provider ID/);
  } finally {
    fastRmDir(tmp);
  }
});

test("recordSubagentBudgetAndCutoff 去重计数、兼容 maxSubagents 并在 70% 触发截断提醒", () => {
  const busDir = fastMkdtemp("zee-budget-");
  try {
    fs.writeFileSync(
      path.join(busDir, "state.json"),
      JSON.stringify({ mode: "night", delegatesDispatched: 0, budget: { maxSubagents: 10, cutoffRatio: 0.7 } }),
      "utf8",
    );
    let res = recordSubagentBudgetAndCutoff(busDir, false, "u-1");
    assert.equal(res.dispatched, 1);
    assert.equal(res.cutoffTriggered, false);

    res = recordSubagentBudgetAndCutoff(busDir, false, "u-1");
    assert.equal(res.deduplicated, true);
    assert.equal(res.dispatched, 1);

    for (let i = 2; i <= 7; i++) {
      res = recordSubagentBudgetAndCutoff(busDir, false, `u-${i}`);
    }
    assert.equal(res.dispatched, 7);
    assert.equal(res.cutoffTriggered, true);
  } finally {
    fastRmDir(busDir);
  }
});

test("zee_subagent 拦截 reviewer/judge/adversary/reviewer.0 同家族自审并拒发冷却模型", async () => {
  const tmp = fastMkdtemp("zee-cd-");
  const cfgPath = path.join(tmp, "zee-config.json");
  const healthPath = path.join(tmp, "provider-health.json");
  const prevCfg = process.env.ZEE_CONFIG_PATH;
  const prevHealth = process.env.ZEE_PROVIDER_HEALTH_PATH;
  process.env.ZEE_CONFIG_PATH = cfgPath;
  process.env.ZEE_PROVIDER_HEALTH_PATH = healthPath;

  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        authorizedFallback: true,
        slots: {
          workhorse: { prefer: { family: "openai", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } } },
          adversary: { prefer: { family: "claude", bindings: { pi: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } } } },
        },
      }),
      "utf8",
    );

    const m = createMockPi();
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    for (const advRole of ["reviewer", "judge", "adversary", "reviewer.0"]) {
      await assert.rejects(
        () => subTool.execute(`call-${advRole}`, { role: advRole, provider: "magpie", model: "auto/gpt-6.2-astra", authorFamily: "openai", task: "review" }, undefined, undefined, m.ctx),
        /跨家族拦截/,
        `${advRole} 必须执行同家族拦截`,
      );
    }

    recordModelCooldown("magpie", "magpie-2/vm/claude-sonnet-5-5", { reason: "http_429", status: 429 }, healthPath);
    await assert.rejects(
      () => subTool.execute("call-2", { role: "reviewer", provider: "magpie", model: "magpie-2/vm/claude-sonnet-5-5", authorFamily: "openai", task: "review" }, undefined, undefined, m.ctx),
      /熔断冷却期/,
    );
    clearModelCooldown(undefined, healthPath);
  } finally {
    if (prevCfg === undefined) delete process.env.ZEE_CONFIG_PATH; else process.env.ZEE_CONFIG_PATH = prevCfg;
    if (prevHealth === undefined) delete process.env.ZEE_PROVIDER_HEALTH_PATH; else process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealth;
    fastRmDir(tmp);
  }
});

test("provider-health 严格隔离非 Pi bindings、拦截 adversary/reviewer.0 同家族且精准清理冷却", () => {
  const tmp = fastMkdtemp("zee-pi-harnesses-");
  const cfgPath = path.join(tmp, "zee-config.json");
  const healthPath = path.join(tmp, "provider-health.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        authorizedFallback: true,
        slots: {
          // 含非 Pi bindings 且顶层有冗余字段：绝不得泄漏进 Pi 切备
          workhorse: {
            prefer: {
              providerInstanceId: "codex",
              model: "gpt-6.2-astra",
              bindings: { t3: { providerInstanceId: "codex", model: "gpt-6.2-astra" } },
            },
          },
        },
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { family: "gemini", providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } },
              workhorse: {
                prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" },
                backup: { family: "gemini", providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" },
              },
              adversary: { prefer: { family: "claude", providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } },
            },
          },
          t3: {
            slots: {
              fast: { prefer: { family: "gemini", providerInstanceId: "antigravity", model: "gemini-4-hydrogen" } },
              workhorse: { prefer: { family: "gemini", providerInstanceId: "antigravity", model: "gemini-4-neon" } },
              adversary: { prefer: { family: "openai", providerInstanceId: "codex", model: "gpt-6.2-astra" } },
            },
          },
        },
      }),
      "utf8",
    );

    const n1 = resolvePiProviderModel("vm", "claude-sonnet-5-5", cfgPath);
    assert.equal(n1.provider, "magpie");
    assert.equal(n1.model, "magpie-2/vm/claude-sonnet-5-5");

    assert.throws(() => resolvePiProviderModel("antigravity", "gemini-4-neon", cfgPath), /不是有效的 Pi provider ID/);

    const fb = findHealthyPiFallback({
      role: "coder",
      failedProvider: "magpie",
      failedModel: "auto/gpt-6.2-astra",
      configPath: cfgPath,
      healthPath,
    });
    assert.equal(fb?.provider, "magpie");
    assert.equal(fb?.model, "auto/gemini-4-hydrogen");

    // adversary / reviewer.0 切备同样严禁返回 authorFamily (openai)
    for (const r of ["adversary", "reviewer.0"]) {
      const advFb = findHealthyPiFallback({
        role: r,
        failedProvider: "magpie",
        failedModel: "magpie-2/vm/claude-sonnet-5-5",
        authorFamily: "openai",
        configPath: cfgPath,
        healthPath,
      });
      assert.ok(advFb);
      assert.notEqual(advFb.family, "openai");
      assert.notEqual(advFb.provider, "codex");
    }

    // clearModelCooldown 精确匹配，不因共享前缀误清其他通道
    recordModelCooldown("magpie", "gpt-6.2-astra", { kind: "rate_limit" }, healthPath);
    recordModelCooldown("codex", "gpt-6.2-sol", { kind: "rate_limit" }, healthPath);
    const noMatch = clearModelCooldown("gpt-6.2", healthPath);
    assert.equal(noMatch.clearedCount, 0);
    assert.equal(noMatch.remainingCount, 2);
    const exactMatch = clearModelCooldown("gpt-6.2-astra", healthPath);
    assert.equal(exactMatch.clearedCount, 1);
    assert.equal(exactMatch.remainingCount, 1);
    clearModelCooldown("*", healthPath);

    // classifyTransientProviderFailure：0 token 错误不因 hasOutput=false 漏判
    const t429 = classifyTransientProviderFailure({ errorMessage: "429 Too Many Requests", turns: 0, hasOutput: false, outputTokens: 0 });
    assert.equal(t429.transient, true);
    assert.equal(t429.kind, "rate_limit");
  } finally {
    fastRmDir(tmp);
  }
});

test("worker-guard 守卫只读角色 write/edit 与危险命令，允许写入总线", async () => {
  const repo = fastMkdtemp("zee-wg-");
  const prevRole = process.env.ZEE_ROLE;
  const prevBus = process.env.ZEE_BUS_DIR;
  process.env.ZEE_ROLE = "reviewer";
  process.env.ZEE_BUS_DIR = path.join(getRunsRoot(), "wg-test");

  try {
    const m = createMockPi({ cwd: repo });
    zeeWorkerGuard(m.pi);

    const blockEdit = await m.emit("tool_call", { toolName: "edit", input: { path: "src/a.ts" } });
    assert.equal(blockEdit?.block, true);

    const blockRepoWrite = await m.emit("tool_call", { toolName: "write", input: { path: "src/a.ts" } });
    assert.equal(blockRepoWrite?.block, true);

    const allowBusWrite = await m.emit("tool_call", { toolName: "write", input: { path: path.join(getRunsRoot(), "wg-test", "review.md") } });
    assert.equal(allowBusWrite, undefined);

    const blockDestroy = await m.emit("tool_call", { toolName: "bash", input: { command: "rm -rf /" } });
    assert.equal(blockDestroy?.block, true);

    const allowReadBash = await m.emit("tool_call", { toolName: "bash", input: { command: "git diff --stat" } });
    assert.equal(allowReadBash, undefined);
  } finally {
    if (prevRole === undefined) delete process.env.ZEE_ROLE; else process.env.ZEE_ROLE = prevRole;
    if (prevBus === undefined) delete process.env.ZEE_BUS_DIR; else process.env.ZEE_BUS_DIR = prevBus;
    fastRmDir(repo);
  }
});

test("getPiInvocation、resolveSafeWorktreeBranch 与空仓 readGitSnapshot 正确工作", () => {
  const prev = process.env.ZEE_PI_BIN;
  process.env.ZEE_PI_BIN = "C:\\fake\\cli.js";
  try {
    const inv = getPiInvocation(["--mode", "json"]);
    assert.equal(inv.command, process.execPath);
    assert.deepEqual(inv.args, ["C:\\fake\\cli.js", "--mode", "json"]);
  } finally {
    if (prev === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prev;
  }

  const repo = fastMkdtemp("zee-br-");
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    // 0 提交空仓下 readGitSnapshot 必须返回 isGit: true 且能抓到未跟踪脏文件
    fs.writeFileSync(path.join(repo, "untracked.ts"), "1\n");
    const emptySnap = readGitSnapshot(repo);
    assert.equal(emptySnap.isGit, true);
    assert.equal(emptySnap.head, "");
    assert.ok(emptySnap.statusLines.some((l) => l.includes("untracked.ts")));

    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
    execFileSync("git", ["branch", "feat"], { cwd: repo });
    const res = resolveSafeWorktreeBranch(repo, "feat/u1");
    assert.equal(res.flattened, true);
    assert.equal(res.branch, "feat-u1");
  } finally {
    fastRmDir(repo);
  }
});

test("resolveEffectiveSubagentTimeout 防止误传短超时掐死核心子代理，并保持角色默认值", () => {
  const prev = process.env.ZEE_ALLOW_SHORT_TIMEOUT;
  delete process.env.ZEE_ALLOW_SHORT_TIMEOUT;
  try {
    assert.equal(resolveEffectiveSubagentTimeout("reviewer", 60_000), 120_000);
    assert.equal(resolveEffectiveSubagentTimeout("verifier", 30_000), 120_000);
    assert.equal(resolveEffectiveSubagentTimeout("reviewer", undefined), 480_000);
    assert.equal(resolveEffectiveSubagentTimeout("verifier", undefined), 300_000);
    assert.equal(resolveEffectiveSubagentTimeout("coder", undefined), 600_000);
    assert.equal(resolveEffectiveSubagentTimeout("judge", 45_000), 120_000);
    assert.equal(resolveEffectiveSubagentTimeout("judge", undefined), 240_000);
  } finally {
    if (prev === undefined) delete process.env.ZEE_ALLOW_SHORT_TIMEOUT;
    else process.env.ZEE_ALLOW_SHORT_TIMEOUT = prev;
  }
});

test("v5.1+/v5.2：judge 双重跨家族拦截、plan/review 锁增量脏树告警与过夜 24h 陈旧总线过滤", async () => {
  const tmpDir = fastMkdtemp("zee-v510-pi-");
  const cfgPath = path.join(tmpDir, "zee-config.json");
  const healthPath = path.join(tmpDir, "provider-health.json");
  const repo = path.join(tmpDir, "repo");
  const prevCfg = process.env.ZEE_CONFIG_PATH;
  const prevHealth = process.env.ZEE_PROVIDER_HEALTH_PATH;
  const prevStale = process.env.ZEE_NIGHT_STALE_MS;
  let staleBusDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } },
              workhorse: { prefer: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
              adversary: { prefer: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } },
            },
          },
        },
      }),
      "utf8",
    );
    process.env.ZEE_CONFIG_PATH = cfgPath;
    process.env.ZEE_PROVIDER_HEALTH_PATH = healthPath;

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");
    await assert.rejects(
      () =>
        subTool.execute("tc-judge-same", {
          task: "judge diff",
          role: "judge",
          provider: "magpie",
          model: "auto/gpt-6.2-astra",
          authorFamily: "openai",
        }, undefined, undefined, m.ctx),
      /跨家族拦截/,
    );

    recordModelCooldown("magpie", "magpie-2/vm/claude-sonnet-5-5", { kind: "rate_limit" }, healthPath);
    const alt = findHealthyPiFallback({
      role: "judge",
      failedProvider: "magpie",
      failedModel: "magpie-2/vm/claude-sonnet-5-5",
      authorFamily: "openai",
      configPath: cfgPath,
      healthPath,
    });
    assert.ok(alt, "应切到不同家族的健康备胎");
    assert.notEqual(alt.family, "openai");
    assert.equal(alt.family, "gemini");
    clearModelCooldown("", healthPath);

    fs.writeFileSync(path.join(repo, "pre-existing.ts"), "export const old = 1;\n", "utf8");
    await m.commands.get("zee-review").handler("--quick", m.ctx);
    const notifCountBefore = m.notifications.length;
    await m.emit("agent_settled", {});
    assert.equal(
      m.notifications.slice(notifCountBefore).some((n) => /保护锁期间新增非白名单/.test(n.msg)),
      false,
    );

    await m.commands.get("zee-plan").handler("架构规划", m.ctx);
    fs.mkdirSync(path.join(repo, "docs", "plans"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs", "plans", "arch.md"), "# Plan\n", "utf8");
    const notifBeforePlan = m.notifications.length;
    await m.emit("agent_settled", {});
    assert.equal(
      m.notifications.slice(notifBeforePlan).some((n) => /保护锁期间新增非白名单/.test(n.msg)),
      false,
    );
    await m.commands.get("zee").handler("执行计划", m.ctx);

    await m.commands.get("zee-review").handler("--strict", m.ctx);
    // review 锁期间写入 .agents/gardening-queue.jsonl（即使首次新建 .agents/）不应触发误报
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "gardening-queue.jsonl"), '{"pattern":"demo"}\n', "utf8");
    const notifBeforeQueue = m.notifications.length;
    await m.emit("agent_settled", {});
    assert.equal(
      m.notifications.slice(notifBeforeQueue).some((n) => /保护锁期间新增非白名单/.test(n.msg)),
      false,
      "review 锁期间合法写入 .agents/gardening-queue.jsonl 不应触发脏树误报",
    );

    await m.commands.get("zee-review").handler("--strict", m.ctx);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "越权中文文件.md"), "oops\n", "utf8");
    const notifCountBeforeDirty = m.notifications.length;
    await m.emit("agent_settled", {});
    assert.equal(
      m.notifications.slice(notifCountBeforeDirty).some((n) => n.level === "warning" && /保护锁期间新增非白名单[\s\S]*app\.ts/.test(n.msg)),
      true,
    );
    assert.equal(
      m.notifications.slice(notifCountBeforeDirty).some((n) => n.level === "warning" && /越权中文文件\.md/.test(n.msg)),
      true,
    );

    const init = JSON.parse(await runZeeTool(["init-run", repo, "stale-night", "--mode", "night"]));
    staleBusDir = init.busDir;
    const sp = path.join(staleBusDir, "state.json");
    const st = JSON.parse(fs.readFileSync(sp, "utf8"));
    st.status = "running";
    st.updatedAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sp, JSON.stringify(st, null, 2), "utf8");

    const mFresh = createMockPi({ cwd: repo });
    zeeExtension(mFresh.pi);
    await mFresh.emit("agent_settled", {});
    assert.notEqual(mFresh.statuses.at(-1)?.value, "zee:night⚠");
  } finally {
    if (prevCfg === undefined) delete process.env.ZEE_CONFIG_PATH; else process.env.ZEE_CONFIG_PATH = prevCfg;
    if (prevHealth === undefined) delete process.env.ZEE_PROVIDER_HEALTH_PATH; else process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealth;
    if (prevStale === undefined) delete process.env.ZEE_NIGHT_STALE_MS; else process.env.ZEE_NIGHT_STALE_MS = prevStale;
    if (staleBusDir) fastRmDir(path.dirname(staleBusDir));
    fastRmDir(tmpDir);
  }
});

test("v5.2.0：harnesses.pi.singleFamily 同家族放行标牌 + 只读角色回滚严禁误删运行前暂存/脏文件 (P0)", async () => {
  const tmpDir = fastMkdtemp("zee-v52-pi-safe-");
  const cfgPath = path.join(tmpDir, "zee-config.json");
  const healthPath = path.join(tmpDir, "provider-health.json");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const repo = path.join(tmpDir, "repo");
  const prevCfg = process.env.ZEE_CONFIG_PATH;
  const prevHealth = process.env.ZEE_PROVIDER_HEALTH_PATH;
  const prevBin = process.env.ZEE_PI_BIN;
  const prevMode = process.env.ZEE_FAKE_PI_MODE;

  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "existing.ts"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 写入测试用 fake Pi 子进程：根据 ZEE_FAKE_PI_MODE 决定是否制造脏改动
    fs.writeFileSync(
      fakePi,
      `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
if (process.env.ZEE_FAKE_PI_MODE === "mutate") {
  fs.appendFileSync(path.join(process.cwd(), "src", "new-feature.ts"), "// touched by verifier\\n", "utf8");
  execFileSync("git", ["add", "src/existing.ts"], { cwd: process.cwd(), stdio: "ignore" });
  fs.writeFileSync(path.join(process.cwd(), "app.ts"), "export const a = 999;\\n", "utf8");
  fs.writeFileSync(path.join(process.cwd(), "rogue.txt"), "unauthorized\\n", "utf8");
}
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    content: [{ type: "text", text: "fake pi done" }],
    stopReason: "stop",
    usage: { input: 10, output: 5, cost: { total: 0 } },
  },
}) + "\\n");
`,
      "utf8",
    );

    // 1. harnesses.pi.singleFamily: true 时，findHealthyPiFallback 与 zee_subagent 均放行同家族并带 [单家族降级] 提示
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        authorizedFallback: true,
        harnesses: {
          pi: {
            singleFamily: true,
            slots: {
              fast: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.1-sol" } },
              workhorse: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
              adversary: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
            },
          },
        },
      }),
      "utf8",
    );
    process.env.ZEE_CONFIG_PATH = cfgPath;
    process.env.ZEE_PROVIDER_HEALTH_PATH = healthPath;
    process.env.ZEE_PI_BIN = fakePi;

    const sfFallback = findHealthyPiFallback({
      role: "reviewer",
      failedProvider: "magpie",
      failedModel: "auto/gpt-6.2-astra",
      authorFamily: "openai",
      configPath: cfgPath,
      healthPath,
    });
    assert.ok(sfFallback, "harnesses.pi.singleFamily=true 时应允许同家族切备");
    assert.equal(sfFallback.model, "auto/gpt-6.1-sol");

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    process.env.ZEE_FAKE_PI_MODE = "clean";
    const sfRes = await subTool.execute(
      "tc-sf",
      {
        task: "review code",
        role: "reviewer",
        provider: "magpie",
        model: "auto/gpt-6.2-astra",
        authorFamily: "openai",
      },
      undefined,
      undefined,
      m.ctx,
    );
    assert.match(sfRes.content[0].text, /\[单家族降级\]/);

    // 2. P0 数据安全：运行前已有暂存新文件 (A src/new-feature.ts) 与既有编辑 (M src/existing.ts)
    // verifier 越权修改了它们 + 篡改干净 app.ts + 新建 rogue.txt
    // 回滚必须精准恢复 app.ts 并删除 rogue.txt，但严禁删掉用户的 src/new-feature.ts 或抹掉 src/existing.ts 的既有改动
    fs.writeFileSync(path.join(repo, "src", "new-feature.ts"), "export const userWork = true;\n", "utf8");
    execFileSync("git", ["add", "src/new-feature.ts"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "src", "existing.ts"), "export const v = 2; // user-uncommitted-edit\n", "utf8");

    process.env.ZEE_FAKE_PI_MODE = "mutate";
    const mutRes = await subTool.execute(
      "tc-p0-rollback",
      {
        task: "verify repo",
        role: "verifier",
        provider: "magpie",
        model: "auto/gpt-6.2-astra",
      },
      undefined,
      undefined,
      m.ctx,
    );
    assert.equal(mutRes.details.roleViolation, true);
    // 共享工作区：主会话、并行子代理或用户可能同时在改，只报告不回滚
    assert.match(mutRes.content[0].text, /未自动回滚/);
    assert.match(mutRes.content[0].text, /rogue\.txt/);
    assert.equal(fs.existsSync(path.join(repo, "rogue.txt")), true, "共享工作区里无法区分来源的新文件严禁删除");
    assert.match(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), /999/, "共享工作区里无法区分来源的改动严禁 checkout 覆盖");
    assert.equal(fs.existsSync(path.join(repo, "src", "new-feature.ts")), true, "运行前用户暂存的新文件严禁被误删");
    assert.match(fs.readFileSync(path.join(repo, "src", "existing.ts"), "utf8"), /user-uncommitted-edit/, "运行前用户的未提交编辑严禁被 checkout HEAD 抹掉");

    // 3. 独占 worktree：只读角色的越权改动仍自动回滚，回滚后干净的 worktree 被清理
    const wtRes = await subTool.execute(
      "tc-p0-rollback-wt",
      {
        task: "verify repo",
        role: "verifier",
        provider: "magpie",
        model: "auto/gpt-6.2-astra",
        worktree: { repoRoot: repo, slug: "ro-wt", lane: "verifier-1", baseRef: "HEAD" },
      },
      undefined,
      undefined,
      m.ctx,
    );
    assert.equal(wtRes.details.roleViolation, true);
    assert.match(wtRes.content[0].text, /已精准回滚/);
    assert.equal(wtRes.details.worktreeCleaned, true, "回滚后干净的独占 worktree 应被清理");
    assert.equal(fs.existsSync(path.join(repo, "rogue.txt")), true, "独占 worktree 的回滚不得波及主工作区");
  } finally {
    if (prevCfg === undefined) delete process.env.ZEE_CONFIG_PATH; else process.env.ZEE_CONFIG_PATH = prevCfg;
    if (prevHealth === undefined) delete process.env.ZEE_PROVIDER_HEALTH_PATH; else process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealth;
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevMode === undefined) delete process.env.ZEE_FAKE_PI_MODE; else process.env.ZEE_FAKE_PI_MODE = prevMode;
    fastRmDir(tmpDir);
  }
});

test("setStatus 单行状态栏实时显示运行中子代理数 (sub:N) 与当前单元进度 (U?(done/total))", async () => {
  assert.equal(formatZeeStatusBadge({ routingMode: "auto", writeGate: "none" }), "zee:auto");
  assert.equal(formatZeeStatusBadge({ routingMode: "off", writeGate: "none", activeSubagents: 2 }), undefined);
  assert.equal(
    formatZeeStatusBadge({
      routingMode: "auto",
      writeGate: "none",
      activeSubagents: 2,
      unitProgress: { slug: "demo", currentUnitId: "U2", done: 1, total: 4, label: "U2(1/4)" },
    }),
    "zee:auto sub:2 U2(1/4)",
  );
  assert.equal(
    formatZeeStatusBadge({
      routingMode: "auto",
      writeGate: "plan",
      activeSubagents: 1,
      unitProgress: { slug: "demo", currentUnitId: "U1", done: 0, total: 3, label: "U1(0/3)" },
    }),
    "zee:plan🔒 sub:1 U1(0/3)",
  );

  const tmpDir = fastMkdtemp("zee-status-live-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(
      fakePi,
      `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "end_turn", content: [{ type: "text", text: "ok" }] } }));\n`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;

    const init = JSON.parse(await runZeeTool(["init-run", repo, "live-status"]));
    busDir = init.busDir;
    await runZeeTool([
      "update-state",
      busDir,
      "--status",
      "running",
      "--units",
      JSON.stringify([
        { id: "U1", status: "done" },
        { id: "U2", status: "in_progress" },
        { id: "U3", status: "pending" },
      ]),
    ]);

    const progress = readActiveRunUnitProgress(repo);
    assert.equal(progress?.label, "U2(1/3)");

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    await m.emit("session_start");
    assert.equal(m.statuses.at(-1)?.value, "zee:auto U2(1/3)");

    const subTool = m.tools.get("zee_subagent");
    await subTool.execute("tc-live", { task: "quick check", role: "scout" }, undefined, undefined, m.ctx);
    assert.ok(m.statuses.some((s) => s.value === "zee:auto sub:1 U2(1/3)"), "子代理运行期间状态栏须包含 sub:1 与单元进度");
    assert.equal(m.statuses.at(-1)?.value, "zee:auto U2(1/3)", "子代理结束后 sub:1 须归零消失");

    // 推进单元状态并在 tool_result 实时刷新状态栏
    await runZeeTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U2", status: "done" })]);
    await m.emit("tool_result", { toolName: "bash" });
    assert.equal(m.statuses.at(-1)?.value, "zee:auto U3(2/3)");

    await m.commands.get("zee-mode").handler("status", m.ctx);
    assert.match(m.notifications.at(-1)?.msg || "", /运行中子代理：0 \| 单元进度：U3\(2\/3\)/);
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("HUD 纯渲染：1A 单行 Todo 圆角卡片（勾选框、在干什么、子代理名/模型/耗时、超 8 项折叠且严格不超宽）", () => {
  const now = Date.parse("2026-01-01T10:10:00Z");
  const model = {
    routingMode: "auto",
    writeGate: "plan",
    nightWarning: false,
    now,
    run: {
      slug: "hud-demo",
      status: "running",
      mode: "standard",
      createdAtMs: now - 5 * 60_000,
      units: [
        { id: "U1", title: "数据模型", status: "done" },
        { id: "U2", title: "HUD 渲染层", role: "coder", wave: 1, status: "in_progress" },
        { id: "U3", title: "接线", status: "pending" },
      ],
      delegatesDispatched: 29,
      abortedDelegates: 0,
      maxDelegates: 40,
      cutoffAt: 28,
      resumeNext: null,
      lastDecision: { ts: "2026-01-01T10:09:00Z", unit: "U2", phase: "verify", decision: "跑目标测试", why: "", evidence: "", result: "pass" },
    },
    subagents: [
      {
        id: "a", role: "coder", label: "实现 HUD 渲染层与控制器", unit: "U2", model: "anthropic/claude-sonnet-4-5-20250929", thinkingLevel: "high",
        status: "running", startedAt: now - 90_000, turns: 3, cost: 0.1234,
        inFlight: { name: "bash", detail: "npm test", since: now - 12_000 },
      },
      { id: "b", role: "scout", label: "摸底事件流", status: "completed", startedAt: now - 200_000, endedAt: now - 100_000, turns: 2, cost: 0.01 },
    ],
  };
  const lines = hudLib.renderZeeHud(model, 90);
  const text = lines.join("\n");
  assert.match(lines[0], /^╭─ TODO · 1\/3 · ●1 运行中 ─+╮$/);
  assert.match(lines.at(-1), /^╰─+╯$/);
  assert.match(text, /\[x\] U1 数据模型/);
  assert.match(text, /\[▸\] 实现 HUD 渲染层与控制器 · bash npm test/);
  assert.match(text, /coder·U2 · claude-sonnet-4-5 · 1m30s/);
  assert.match(text, /\[ \] U3 接线/);
  assert.match(text, /\[x\] 摸底事件流/);
  assert.match(text, /scout · default · 1m40s/);
  // 不应出现多余噪声（预算/费用/决策/轮次）
  assert.doesNotMatch(text, /预算|截断线|决策|T3|\$0\.123/);
  for (const l of lines) assert.equal(hudLib.textWidth(l), 90, `90 列每行宽度应精确对齐(${hudLib.textWidth(l)}): ${l}`);
  for (const l of hudLib.renderZeeHud(model, 40)) assert.equal(hudLib.textWidth(l), 40, `窄屏行宽度应对齐: ${l}`);
  for (const l of hudLib.renderZeeHud(model, 24)) assert.equal(hudLib.textWidth(l), 24, `超窄屏行宽度应对齐: ${l}`);

  // 超过 8 个单元自动折叠已完成项与多余待办
  const manyUnits = Array.from({ length: 12 }, (_, i) => ({
    id: `U${i + 1}`,
    title: `任务 ${i + 1}`,
    status: i < 4 ? "done" : i === 4 ? "in_progress" : "pending",
  }));
  const foldedText = hudLib.renderZeeHud({ ...model, run: { ...model.run, units: manyUnits }, subagents: [] }, 80).join("\n");
  assert.match(foldedText, /\[x\] 已完成 4 个任务/);
  assert.match(foldedText, /… 另有 4 个待办/);

  assert.equal(hudLib.shouldShowHud("auto", "auto", { run: null, subagents: [] }), false);
  assert.equal(hudLib.shouldShowHud("on", "auto", { run: null, subagents: [] }), true);
  assert.equal(hudLib.shouldShowHud("off", "auto", model), false);
  assert.equal(hudLib.summarizeSubagentTask("[zee-worker]\n遵守 worker.md 契约\n目标：修复登录超时\n细节..."), "修复登录超时");
});

test("HUD 接线：TUI 下 zee_subagent 运行期间面板展示子代理任务与在途工具，结束后保留完成行，/zee-hud off 卸载", async () => {
  const tmpDir = fastMkdtemp("zee-hud-live-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(
      fakePi,
      [
        `const out = (o) => console.log(JSON.stringify(o));`,
        `out({ type: "tool_execution_start", toolName: "read", toolCallId: "t1", args: { path: "src/app.ts" } });`,
        `await new Promise((r) => setTimeout(r, 150));`,
        `out({ type: "tool_execution_end", toolName: "read", toolCallId: "t1", isError: false });`,
        `out({ type: "message_end", message: { role: "assistant", model: "fake-model", stopReason: "end_turn", usage: { output: 5, cost: { total: 0.02 } }, content: [{ type: "text", text: "来源 src/app.ts:1\\nReturn: VERDICT: DONE" }] } });`,
      ].join("\n"),
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;
    busDir = JSON.parse(await runZeeTool(["init-run", repo, "hud-live"])).busDir;
    await runZeeTool(["update-state", busDir, "--status", "running", "--units", JSON.stringify([{ id: "U1", title: "接线", status: "in_progress" }])]);

    const run = readActiveHudRun(repo);
    assert.equal(run?.slug, "hud-live");
    assert.equal(run?.units.length, 1);

    const m = createMockPi({ cwd: repo, mode: "tui" });
    const widgets = [];
    let renders = 0;
    m.ctx.ui.setWidget = (key, content, opts) => widgets.push({ key, content, opts });
    const fakeTui = { requestRender: () => { renders += 1; } };
    let component = null;
    const renderNow = () => {
      const last = widgets.filter((w) => w.key === "zee-hud").at(-1);
      if (!last || last.content === undefined) return null;
      if (typeof last.content === "function") {
        component = component || last.content(fakeTui, { fg: (_c, t) => t, bold: (t) => t });
        return component.render(100).join("\n");
      }
      return last.content.join("\n");
    };

    zeeExtension(m.pi);
    await m.emit("session_start");
    assert.match(renderNow() || "", /TODO · 0\/1/, "有活动运行时 auto 模式应挂载 HUD");
    assert.match(renderNow() || "", /\[▸\] U1 接线/);

    const seen = [];
    await m.tools.get("zee_subagent").execute(
      "tc-hud",
      { task: "[zee-worker]\n目标：核对 app 入口", role: "scout" },
      undefined,
      () => { const t = renderNow(); if (t) seen.push(t); },
      m.ctx,
    );
    assert.ok(seen.some((t) => /scout/.test(t) && /核对 app 入口/.test(t)), "运行中应显示子代理角色与任务摘要");
    assert.ok(seen.some((t) => /read/.test(t) && /src\/app\.ts/.test(t)), "运行中应显示在途工具与参数");
    const after = renderNow() || "";
    assert.match(after, /\[x\] 核对 app 入口/);
    assert.match(after, /scout · fake-model/);
    assert.ok(renders > 0, "子代理事件应触发 requestRender");
    fs.writeFileSync(fakePi, fs.readFileSync(fakePi, "utf8").replace("来源 src/app.ts:1", "资料受阻").replace("VERDICT: DONE", "VERDICT: BLOCKED"));
    await m.tools.get("zee_subagent").execute("tc-hud-stuck", { task: "[zee-worker]\n目标：核对变更", role: "scout" }, undefined, undefined, m.ctx);
    assert.match(renderNow() || "", /\[!\] 核对变更.*受阻/);
    assert.doesNotMatch(renderNow() || "", /\[x\] 核对变更/);

    await m.commands.get("zee-hud").handler("off", m.ctx);
    assert.equal(widgets.at(-1).key, "zee-hud");
    assert.equal(widgets.at(-1).content, undefined, "/zee-hud off 应卸载面板");
    assert.equal(m.entries.at(-1)?.customType, "zee-hud");

    await m.commands.get("zee-hud").handler("on", m.ctx);
    assert.notEqual(widgets.at(-1).content, undefined);
    await m.emit("session_shutdown");
    assert.equal(widgets.at(-1).content, undefined, "会话结束须清理面板");
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("HUD 在无 setWidget 的宿主与 ZEE_WORKER=1 / print 模式下静默降级", async () => {
  const m = createMockPi();
  zeeExtension(m.pi);
  await m.emit("session_start");
  await m.commands.get("zee-hud").handler("on", m.ctx);
  assert.match(m.notifications.at(-1)?.msg || "", /zee HUD 已切换为：on/);
  await m.commands.get("zee-hud").handler("status", m.ctx);
  assert.match(m.notifications.at(-1)?.msg || "", /╭─ TODO/);

  const mp = createMockPi({ hasUI: false, mode: "print" });
  let called = 0;
  mp.ctx.ui.setWidget = () => { called += 1; };
  zeeExtension(mp.pi);
  await mp.emit("session_start");
  await mp.commands.get("zee-hud").handler("on", mp.ctx);
  assert.equal(called, 0);
});

test("v5.4.0 P0-1：agent_before_settle 自动续命 /zee-night、Esc 中止不续命、跨 sessionId 隔离与 pi -p 脏树单次提醒", async () => {
  const tmpDir = fastMkdtemp("zee-v54-night-");
  const repo = path.join(tmpDir, "repo");
  const prevMax = process.env.ZEE_MAX_NIGHT_CONTINUATIONS;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "index.js"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    const init = JSON.parse(await runZeeTool(["init-run", repo, "night-auto", "--mode", "night"]));
    busDir = init.busDir;
    const statePath = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.status = "running";
    st.mode = "night";
    st.conversationId = "pi-sess-owner";
    st.units = [{ id: "U1", status: "in_progress" }, { id: "U2", status: "pending" }];
    st.updatedAt = new Date().toISOString();
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");

    // 1. 跨窗口隔离：sessionId 不匹配时绝不串台续跑，也不误报 zee:night⚠
    const mOther = createMockPi({ cwd: repo, sessionId: "pi-sess-other" });
    zeeExtension(mOther.pi);
    const otherSettle = await mOther.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(otherSettle, undefined, "其他窗口不应被夜跑总线劫持续命");
    assert.equal(findUnfinishedNightRun(repo, "pi-sess-other"), null);
    await mOther.emit("agent_settled", { aborted: false });
    assert.notEqual(mOther.statuses.at(-1)?.value, "zee:night⚠");

    // 2. 本会话：用户按 Esc (outcome === "aborted") 绝不续命
    process.env.ZEE_MAX_NIGHT_CONTINUATIONS = "2";
    const mOwner = createMockPi({ cwd: repo, sessionId: "pi-sess-owner" });
    zeeExtension(mOwner.pi);
    const escRes = await mOwner.emit("agent_before_settle", { outcome: "aborted" });
    assert.equal(escRes, undefined, "Esc 中止时严禁自动续跑");

    // 3. 本会话正常完结：返回 zee-night-continue custom_message 并 continue: true
    const c1 = await mOwner.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(c1?.continue, true);
    assert.equal(c1?.entries?.[0]?.type, "custom_message");
    assert.equal(c1?.entries?.[0]?.customType, "zee-night-continue");
    assert.equal(c1?.entries?.[0]?.display, true);
    assert.match(c1?.entries?.[0]?.content || "", /night-auto/);

    // 模拟推进代码使指纹变化，第 2 次继续续命
    fs.writeFileSync(path.join(repo, "index.js"), "export const v = 2;\n", "utf8");
    const c2 = await mOwner.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(c2?.continue, true);

    // 达 maxContinuations (2) 上限：停止续命并自动将 state.json 置为 handoff
    const c3 = await mOwner.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(c3, undefined);
    const afterSt = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(afterSt.status, "handoff");

    // 用户发真实新消息后重置续命计数
    afterSt.status = "running";
    afterSt.updatedAt = new Date().toISOString();
    fs.writeFileSync(statePath, JSON.stringify(afterSt, null, 2), "utf8");
    fs.writeFileSync(path.join(repo, "index.js"), "export const v = 3;\n", "utf8");
    await mOwner.emit("before_agent_start", { messageType: "user", prompt: "继续推进", systemPromptOptions: { sections: {} } });
    const cReset = await mOwner.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(cReset?.continue, true, "用户新消息后应清零 nightContinuationCount");

    // 4. pi -p 无头模式下 plan 锁越权脏文件：在 agent_before_settle 单次打回提醒模型回滚，不死循环
    const mPrint = createMockPi({ cwd: repo, hasUI: false, mode: "print" });
    zeeExtension(mPrint.pi);
    await mPrint.commands.get("zee-plan").handler("规划", mPrint.ctx);
    fs.writeFileSync(path.join(repo, "rogue-headless.ts"), "export const bad = 1;\n", "utf8");
    const dirty1 = await mPrint.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(dirty1?.continue, true);
    assert.equal(dirty1?.entries?.[0]?.customType, "zee-gate-dirty");
    assert.match(dirty1?.entries?.[0]?.content || "", /rogue-headless\.ts/);
    const dirty2 = await mPrint.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(dirty2, undefined, "同一轮无头脏树提醒最多触发 1 次防止死循环");

    // 5. TUI 下先走 agent_before_settle 再走 agent_settled：通知幂等不重复弹两次
    const mTui = createMockPi({ cwd: repo, hasUI: true, mode: "tui" });
    zeeExtension(mTui.pi);
    await mTui.commands.get("zee-plan").handler("TUI规划", mTui.ctx);
    fs.writeFileSync(path.join(repo, "rogue-tui.ts"), "export const bad = 2;\n", "utf8");
    const beforeCount = mTui.notifications.length;
    await mTui.emit("agent_before_settle", { outcome: "completed" });
    await mTui.emit("agent_settled", { aborted: false });
    const dirtyWarns = mTui.notifications.slice(beforeCount).filter((n) => /rogue-tui\.ts/.test(n.msg));
    assert.equal(dirtyWarns.length, 1, "TUI 同一批越权脏改动仅应告警 1 次");
  } finally {
    if (prevMax === undefined) delete process.env.ZEE_MAX_NIGHT_CONTINUATIONS;
    else process.env.ZEE_MAX_NIGHT_CONTINUATIONS = prevMax;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("v5.4.0 P0-2：脱离分支 Worktree 已 commit 严禁强删 + worker-guard 封锁全角色篡改门禁与 riskPaths", async () => {
  const tmpDir = fastMkdtemp("zee-v54-wt-guard-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevWorker = process.env.ZEE_WORKER;
  const prevRole = process.env.ZEE_ROLE;
  const prevBoot = process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
  let wtPathToClean = "";
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src", "core"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({
        denyCommands: ["npm publish"],
        riskPaths: ["src/core/payment.ts", "security/**"],
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 1. 脱离分支 (无 branch) worktree 产生新 commit 后干净退出：严禁删除 worktree！
    fs.writeFileSync(
      fakePi,
      `import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
fs.writeFileSync(path.join(process.cwd(), "src", "arena.ts"), "export const cand = 1;\\n", "utf8");
execFileSync("git", ["add", "."], { cwd: process.cwd() });
execFileSync("git", ["commit", "-qm", "arena candidate commit"], { cwd: process.cwd() });
const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: process.cwd(), encoding: "utf8" }).trim();
console.log(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: "Done.\\nReturn: STATUS: DONE | BRANCH: detached | HEAD_SHA: " + sha + " | UNCERTAINTIES: none" }],
  },
}));
`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");
    const res = await subTool.execute(
      "tc-arena-cand",
      {
        task: "实现候选方案并本地提交",
        role: "coder",
        worktree: { repoRoot: repo, slug: "arena-demo", lane: "cand-1", baseRef: "HEAD" },
      },
      undefined,
      undefined,
      m.ctx,
    );
    wtPathToClean = res.details.worktreePath;
    assert.equal(res.details.worktreeCleaned, false, "产生新 commit 的 detached worktree 严禁自动删除");
    assert.equal(res.details.worktreePreservedReason, "commits_present");
    assert.equal(fs.existsSync(res.details.worktreePath), true, "worktree 目录必须保留在磁盘上");

    // 显式传 autoCleanup: true 时允许清理
    const resForceClean = await subTool.execute(
      "tc-arena-clean",
      {
        task: "临时实验",
        role: "coder",
        worktree: { repoRoot: repo, slug: "arena-demo", lane: "cand-2", baseRef: "HEAD", autoCleanup: true },
      },
      undefined,
      undefined,
      m.ctx,
    );
    assert.equal(resForceClean.details.worktreeCleaned, true);

    // 2. worker-guard.ts：ZEE_WORKER=1 下连 coder/ui 也硬拒修改门禁配置与 riskPaths
    process.env.ZEE_WORKER = "1";
    for (const wRole of ["coder", "ui"]) {
      process.env.ZEE_ROLE = wRole;
      const mw = createMockPi({ cwd: repo });
      zeeWorkerGuard(mw.pi);

      for (const protectedTarget of [
        ".agents/zee.project.json",
        "hooks.json",
        ".agents/verify-ctl.mjs",
        "tsconfig.json",
        "src/core/payment.ts",
        "security/keys.ts",
      ]) {
        const blkW = await mw.emit("tool_call", { toolName: "write", input: { path: protectedTarget } });
        assert.equal(blkW?.block, true, `${wRole} write ${protectedTarget} 必须被硬拦截`);
        const blkE = await mw.emit("tool_call", { toolName: "edit", input: { path: protectedTarget } });
        assert.equal(blkE?.block, true, `${wRole} edit ${protectedTarget} 必须被硬拦截`);
      }

      // 普通业务文件正常放行
      const allowNormal = await mw.emit("tool_call", { toolName: "edit", input: { path: "src/app.ts" } });
      assert.equal(allowNormal, undefined);
    }

    // ZEE_ALLOW_GATE_BOOTSTRAP=1 时允许自举门禁脚本
    process.env.ZEE_ROLE = "coder";
    process.env.ZEE_ALLOW_GATE_BOOTSTRAP = "1";
    const mwBoot = createMockPi({ cwd: repo });
    zeeWorkerGuard(mwBoot.pi);
    assert.equal(await mwBoot.emit("tool_call", { toolName: "write", input: { path: ".agents/verify-ctl.mjs" } }), undefined);
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevWorker === undefined) delete process.env.ZEE_WORKER; else process.env.ZEE_WORKER = prevWorker;
    if (prevRole === undefined) delete process.env.ZEE_ROLE; else process.env.ZEE_ROLE = prevRole;
    if (prevBoot === undefined) delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP; else process.env.ZEE_ALLOW_GATE_BOOTSTRAP = prevBoot;
    if (wtPathToClean && fs.existsSync(path.dirname(path.dirname(wtPathToClean)))) {
      fastRmDir(path.dirname(path.dirname(wtPathToClean)));
    }
    fastRmDir(tmpDir);
  }
});

test("v5.4.0 P0-3：ZeeSubagentParams 严格 Schema 拒绝未知字段 + ctx.model 自动兜底 authorFamily 与异构自动路由", async () => {
  const tmpDir = fastMkdtemp("zee-v54-schema-fam-");
  const cfgPath = path.join(tmpDir, "zee-config.json");
  const healthPath = path.join(tmpDir, "provider-health.json");
  const argsFile = path.join(tmpDir, "spawn-args.json");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const prevCfg = process.env.ZEE_CONFIG_PATH;
  const prevHealth = process.env.ZEE_PROVIDER_HEALTH_PATH;
  const prevBin = process.env.ZEE_PI_BIN;
  try {
    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)), "utf8");
console.log(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Return: VERDICT: APPROVE" }] },
}));
`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;
    process.env.ZEE_CONFIG_PATH = cfgPath;
    process.env.ZEE_PROVIDER_HEALTH_PATH = healthPath;

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              workhorse: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
              adversary: { prefer: { family: "claude", providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } },
            },
          },
        },
      }),
      "utf8",
    );

    const m = createMockPi({ cwd: tmpDir, model: { id: "auto/gpt-6.2-astra", provider: "magpie" } });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    // 1. 严格 Schema：additionalProperties === false 且未知字段硬拒
    assert.equal(subTool.parameters.additionalProperties, false);
    assert.equal(subTool.parameters.properties.worktree.inner.additionalProperties, false);
    await assert.rejects(
      () => subTool.execute("tc-bad-field", { role: "reviewer", author_family: "openai", task: "review" }, undefined, undefined, m.ctx),
      /未知字段 "author_family"/,
    );

    // 2. 漏传 authorFamily 时，自动以 ctx.model 推导 openai 家族并硬拒同家族 reviewer
    await assert.rejects(
      () => subTool.execute("tc-ctx-same", { role: "reviewer", provider: "magpie", model: "auto/gpt-6.2-astra", task: "review" }, undefined, undefined, m.ctx),
      /跨家族拦截/,
    );

    // 3. 同时漏传 authorFamily 和 model 时，自动路由到配置中的健康异构 claude 模型
    const routedRes = await subTool.execute("tc-auto-het", { role: "reviewer", task: "独立审查变更" }, undefined, undefined, m.ctx);
    const spawnedArgs = JSON.parse(fs.readFileSync(argsFile, "utf8"));
    assert.ok(spawnedArgs.includes("magpie-2/vm/claude-sonnet-5-5"), "未传 model 的 reviewer 应自动选用异构 adversary 模型");
    assert.doesNotMatch(routedRes.content[0].text, /\[单家族降级\]/);

    // 4. 若无可用异构模型且非 singleFamily，未传 model 的 reviewer 禁止默认继承父会话同家族模型
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              adversary: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
            },
          },
        },
      }),
      "utf8",
    );
    await assert.rejects(
      () => subTool.execute("tc-no-het", { role: "reviewer", task: "review" }, undefined, undefined, m.ctx),
      /跨家族拦截/,
    );

    // 5. singleFamily: true 时，未传 model 也 100% 注入 [单家族降级] 横幅
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            singleFamily: true,
            slots: {
              adversary: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
            },
          },
        },
      }),
      "utf8",
    );
    const sfRes = await subTool.execute("tc-sf-nomodel", { role: "reviewer", task: "review" }, undefined, undefined, m.ctx);
    assert.match(sfRes.content[0].text, /\[单家族降级\]/);
  } finally {
    if (prevCfg === undefined) delete process.env.ZEE_CONFIG_PATH; else process.env.ZEE_CONFIG_PATH = prevCfg;
    if (prevHealth === undefined) delete process.env.ZEE_PROVIDER_HEALTH_PATH; else process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealth;
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    fastRmDir(tmpDir);
  }
});

test("v5.4.0 P0-5：before_agent_start 技能去重防旧副本遮蔽 + 精简 buildZeeSection + zee_subagent 自动装配契约与回执验真", async () => {
  const tmpDir = fastMkdtemp("zee-v54-skills-brief-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const promptOut = path.join(tmpDir, "prompt.txt");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevScenario = process.env.ZEE_RECEIPT_SCENARIO;
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");
    fs.writeFileSync(path.join(repo, "index.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 1. 技能去重防遮蔽 + 自动注入 3 个包内唤醒技能 + 精简路由段
    const bundled = loadBundledAutoSkills();
    assert.deepEqual(bundled.map((s) => s.name), ["zee", "zee-why", "zee-catchup"]);

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const skills = [
      { name: "zee", description: "stale copy", filePath: "/Users/fake/.agents/skills/zee/SKILL.md", baseDir: "/Users/fake/.agents/skills/zee", disableModelInvocation: false },
      { name: "zee-arena", description: "stale explicit", filePath: "/Users/fake/.agents/skills/zee-arena/SKILL.md", baseDir: "/Users/fake/.agents/skills/zee-arena", disableModelInvocation: true },
      { name: "my-local-skill", description: "keep me", filePath: "/repo/.agents/skills/my-local-skill/SKILL.md", baseDir: "/repo/.agents/skills/my-local-skill", disableModelInvocation: false },
    ];
    const sections = {};
    await m.emit("before_agent_start", { messageType: "user", prompt: "帮我重构", systemPromptOptions: { skills, sections } });
    assert.deepEqual(skills.map((s) => s.name), ["my-local-skill", "zee", "zee-why", "zee-catchup"]);
    assert.ok(skills.find((s) => s.name === "zee").filePath.startsWith(path.join(REPO_ROOT, "skills", "zee")), "必须替换为包内最新 SKILL.md");
    assert.match(sections.zee, /zee 个人主厨自动驾驶路由/);
    assert.doesNotMatch(sections.zee, /zee-unslop/, "buildZeeSection 不应再重复罗列全部 17 个技能名称");

    await m.commands.get("zee-mode").handler("off", m.ctx);
    await m.emit("before_agent_start", { messageType: "user", prompt: "hi", systemPromptOptions: { skills, sections } });
    assert.deepEqual(skills.map((s) => s.name), ["my-local-skill"], "mode=off 时应移除全部 zee* 技能");
    await m.commands.get("zee-mode").handler("auto", m.ctx);

    // 2. zee_subagent 入向自动装配契约 + 出向 verifyWorkerReceipt 脏树与缺 VERDICT 告警
    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
import path from "node:path";
const promptArg = process.argv.at(-1) || "";
fs.writeFileSync(${JSON.stringify(promptOut)}, promptArg, "utf8");
const sc = process.env.ZEE_RECEIPT_SCENARIO || "";
let text = "Return: STATUS: DONE | BRANCH: main | HEAD_SHA: abc1234 | UNCERTAINTIES: none";
if (sc === "dirty_coder") {
  fs.writeFileSync(path.join(process.cwd(), "uncommitted.ts"), "export const dirty = 1;\\n", "utf8");
} else if (sc === "missing_verdict") {
  text = "I checked the diff and it looks fine.";
} else if (sc === "human_review") {
  text = "Sandbox lacks live OAuth secret.\\nReturn: VERDICT: NEEDS_HUMAN_REVIEW";
}
console.log(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
}));
`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;

    const subTool = m.tools.get("zee_subagent");
    process.env.ZEE_RECEIPT_SCENARIO = "dirty_coder";
    const coderRes = await subTool.execute("tc-dirty-coder", { role: "coder", task: "实现登录接口" }, undefined, undefined, m.ctx);
    const receivedPrompt = fs.readFileSync(promptOut, "utf8");
    assert.match(receivedPrompt, /# zee Worker Standing Contract/, "应自动前置 worker.md 契约");
    assert.match(receivedPrompt, /# 角色卡：Coder/, "应自动前置角色卡");
    assert.match(receivedPrompt, /npm publish/, "应自动附带项目 denyCommands");
    assert.equal(coderRes.details.receipt?.ok, false);
    assert.match(coderRes.content[0].text, /\[HANDOFF_CONTRACT_WARNING\][\s\S]*DIRTY_WORKTREE/);
    fs.rmSync(path.join(repo, "uncommitted.ts"), { force: true });

    process.env.ZEE_RECEIPT_SCENARIO = "missing_verdict";
    const revBad = await subTool.execute(
      "tc-rev-bad",
      { role: "reviewer", model: "claude-sonnet-4-5", authorFamily: "openai", task: "审查变更" },
      undefined,
      undefined,
      m.ctx,
    );
    assert.equal(revBad.details.receipt?.ok, false);
    const reviewerPrompt = fs.readFileSync(promptOut, "utf8");
    assert.match(reviewerPrompt, /## 跨家族审查上下文/, "审查员简报应写明作者与审查模型家族");
    assert.match(reviewerPrompt, /作者模型家族：openai/);
    assert.match(reviewerPrompt, /本次审查模型家族：claude/);
    assert.match(revBad.content[0].text, /\[HANDOFF_CONTRACT_WARNING\][\s\S]*MISSING_VERDICT/);

    process.env.ZEE_RECEIPT_SCENARIO = "human_review";
    const revHuman = await subTool.execute(
      "tc-rev-human",
      { role: "reviewer", model: "claude-sonnet-4-5", authorFamily: "openai", task: "审查外部支付回调" },
      undefined,
      undefined,
      m.ctx,
    );
    assert.equal(revHuman.details.receipt?.ok, true);
    assert.equal(revHuman.details.receipt?.verdict, "NEEDS_HUMAN_REVIEW");
    assert.doesNotMatch(revHuman.content[0].text, /\[HANDOFF_CONTRACT_WARNING\]/);
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevScenario === undefined) delete process.env.ZEE_RECEIPT_SCENARIO; else process.env.ZEE_RECEIPT_SCENARIO = prevScenario;
    fastRmDir(tmpDir);
  }
});

test("v5.4.0 P1-1/P1-2/P1-3：自动绑总线、100% 硬预算断路、成本与 events.jsonl、抢救脱敏、乒乓死循环早停、session_compact 胶囊与 HUD 增强", async () => {
  // 0. 纯函数校验：构建/测试命令归一化与 6 步交替周期检测
  assert.equal(normalizeBuildOrTestCommand("bash", { command: "cd /tmp/app && CI=1 npm test 2>&1" }), "npm test");
  assert.equal(normalizeBuildOrTestCommand("bash", { command: "git status" }), null);
  assert.equal(isAlternatingSixStepCycle(["a", "b", "a", "b", "a", "b"], false), true);
  assert.equal(isAlternatingSixStepCycle(["edit:a.ts:OK", "read:a.ts:OK", "edit:a.ts:OK", "read:a.ts:OK", "edit:a.ts:OK", "read:a.ts:OK"], true), false);
  assert.equal(isAlternatingSixStepCycle(["edit:a.ts:OK", "bash:./check.sh:ERR", "edit:a.ts:OK", "bash:./check.sh:ERR", "edit:a.ts:OK", "bash:./check.sh:ERR"], true), true);

  const tmpDir = fastMkdtemp("zee-v54-p1-all-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const spawnMarker = path.join(tmpDir, "spawn-count.txt");
  const zeeTool = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevLoopMode = process.env.ZEE_FAKE_LOOP_MODE;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
const out = (o) => console.log(JSON.stringify(o));
const prev = fs.existsSync(${JSON.stringify(spawnMarker)}) ? Number(fs.readFileSync(${JSON.stringify(spawnMarker)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(spawnMarker)}, String(prev + 1), "utf8");
const mode = process.env.ZEE_FAKE_LOOP_MODE || "normal";
if (mode === "cmd_fail_3") {
  for (let i = 1; i <= 3; i++) {
    out({ type: "tool_execution_start", toolName: "edit", toolCallId: "e" + i, args: { path: "src/a.ts", newText: "v" + i } });
    out({ type: "tool_execution_end", toolName: "edit", toolCallId: "e" + i, isError: false });
    out({ type: "tool_execution_start", toolName: "bash", toolCallId: "b" + i, args: { command: "npm test" } });
    out({ type: "tool_execution_end", toolName: "bash", toolCallId: "b" + i, isError: true });
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 5000));
} else if (mode === "pingpong_6") {
  const secretLeak = "token=" + ["sk", "proj", "1234567890abcdefghijklmnop"].join("-") + " " + "x".repeat(2200);
  out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: secretLeak } });
  for (let i = 1; i <= 3; i++) {
    out({ type: "tool_execution_start", toolName: "read", toolCallId: "r" + i, args: { path: "src/same.ts" } });
    out({ type: "tool_execution_end", toolName: "read", toolCallId: "r" + i, isError: false });
    out({ type: "tool_execution_start", toolName: "grep", toolCallId: "g" + i, args: { pattern: "needle" } });
    out({ type: "tool_execution_end", toolName: "grep", toolCallId: "g" + i, isError: false });
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 5000));
} else {
  out({
    type: "message_end",
    message: {
      role: "assistant",
      model: "claude-x",
      stopReason: "stop",
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } },
      content: [{ type: "text", text: "Return: VERDICT: DONE" }],
    },
  });
}
`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;

    const init = JSON.parse(await runZeeTool(["init-run", repo, "p1-bus"]));
    busDir = init.busDir;
    const statePath = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.status = "running";
    st.conversationId = "sess-p1";
    st.budget = { maxDelegates: 3, maxCostUsd: 1.0, cutoffRatio: 0.7 };
    st.units = [
      { id: "U1", title: "基础底座", status: "done" },
      { id: "U2", title: "接口层", status: "pending" },
      { id: "U3", title: "视图层", status: "pending" },
    ];
    st.readyParallelBatch = ["U2", "U3"];
    st.predicate = "npm test";
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");
    const fakeAssignKey = ["api", "key"].join("_");
    const fakeSecretVal = ["sk", "secret", "value", "123456"].join("-");
    fs.appendFileSync(
      path.join(busDir, "decisions.tsv"),
      `${new Date().toISOString()}\tU1\timpl\t配置密钥 ${fakeAssignKey}="${fakeSecretVal}"\treason\tev\tpass\n`,
      "utf8",
    );

    const m = createMockPi({ cwd: repo, sessionId: "sess-p1" });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    // 1. 缺省 busDir 派发只读 scout：自动绑活跃总线、累加 state.json.usage 并追加 events.jsonl
    process.env.ZEE_FAKE_LOOP_MODE = "normal";
    await subTool.execute("tc-auto-bus-1", { role: "scout", task: "摸底入口" }, undefined, undefined, m.ctx);
    const stAfter1 = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(stAfter1.delegatesDispatched, 1);
    assert.equal(stAfter1.usage.costUsd, 0.25);
    assert.equal(stAfter1.usage.totalTokens, 150);
    const eventsLines1 = fs.readFileSync(path.join(busDir, "events.jsonl"), "utf8").trim().split(/\r?\n/);
    assert.ok(eventsLines1.some((l) => JSON.parse(l).type === "subagent_end" && JSON.parse(l).delegateId === "tc-auto-bus-1"));

    // 2. 构建/测试命令累计失败达 3 次（中间夹成功 edit）触发 stagnancy_loop 早停
    process.env.ZEE_FAKE_LOOP_MODE = "cmd_fail_3";
    const loopRes1 = await subTool.execute("tc-loop-cmd", { role: "coder", task: "修单测" }, undefined, undefined, m.ctx);
    assert.equal(loopRes1.details.status, "stagnancy_loop");
    assert.match(loopRes1.content[0].text, /STAGNANCY_LOOP_PARTIAL[\s\S]*npm test/);

    // 3. 最近 6 步 [A,B,A,B,A,B] 交替死循环早停 + >2KB 抢救稿写前脱敏 redactSensitiveText
    process.env.ZEE_FAKE_LOOP_MODE = "pingpong_6";
    const loopRes2 = await subTool.execute("tc-loop-ab", { role: "scout", task: "查代码" }, undefined, undefined, m.ctx);
    assert.equal(loopRes2.details.status, "stagnancy_loop");
    assert.match(loopRes2.content[0].text, /\[A,B,A,B,A,B\]/);
    assert.ok(loopRes2.details.partialArtifactPath && fs.existsSync(loopRes2.details.partialArtifactPath));
    const savedPartial = fs.readFileSync(loopRes2.details.partialArtifactPath, "utf8");
    assert.doesNotMatch(savedPartial, /1234567890abcdef/, "抢救稿落盘前必须脱敏密钥");
    assert.match(savedPartial, /\[REDACTED\]/);

    // 直接测试 persistPartialSalvage 脱敏
    const directSalvage = persistPartialSalvage(busDir, "coder", `${"Bea" + "rer"} abcdefghijklmnopqrstuvwx ${"z".repeat(2100)}`);
    assert.ok(directSalvage);
    assert.doesNotMatch(fs.readFileSync(directSalvage, "utf8"), /abcdefghijklmnopqrstuvwx/);

    // 4. 已派发 3/3 达 100% 预算上限：第 4 次派发立即返回 isError: true 硬阻断，且 0 子进程开销！
    const countBeforeBlock = Number(fs.readFileSync(spawnMarker, "utf8"));
    const blockedRes = await subTool.execute("tc-over-budget", { role: "scout", task: "超支调用" }, undefined, undefined, m.ctx);
    const countAfterBlock = Number(fs.readFileSync(spawnMarker, "utf8"));
    assert.equal(blockedRes.isError, true);
    assert.equal(blockedRes.details.budgetExhausted, true);
    assert.match(blockedRes.content[0].text, /\[BUDGET_EXHAUSTED\]/);
    assert.equal(countAfterBlock, countBeforeBlock, "硬预算断路不得启动任何子进程");

    // 5. session_compact：注入 <= 8 行紧凑脱敏总线胶囊 (deliverAs: "nextTurn", triggerTurn: false)
    await m.commands.get("zee-plan").handler("锁状态同步", m.ctx);
    await m.emit("session_compact", { reason: "threshold", willRetry: false });
    assert.equal(m.customMessages.length, 1);
    const pickup = m.customMessages[0];
    assert.equal(pickup.msg.customType, "zee-compact-pickup");
    assert.equal(pickup.msg.display, false);
    assert.deepEqual(pickup.opts, { triggerTurn: false, deliverAs: "nextTurn" });
    const capsuleLines = pickup.msg.content.split(/\r?\n/);
    assert.ok(capsuleLines.length <= 8, `紧凑胶囊必须 <= 8 行，实际 ${capsuleLines.length} 行`);
    assert.match(pickup.msg.content, /p1-bus/);
    assert.match(pickup.msg.content, /writeGate: plan/);
    assert.match(pickup.msg.content, /readyBatch=\[U2,U3\]/);
    assert.doesNotMatch(pickup.msg.content, /secret-value-123456/, "胶囊中的历史决策必须脱敏");

    // 6. readActiveHudRun 保留 readyParallelBatch、costUsd，且 1A Todo HUD 窄宽屏均不超宽
    const hudRun = readActiveHudRun(repo);
    assert.deepEqual(hudRun?.readyParallelBatch, ["U2", "U3"]);
    assert.equal(hudRun?.costUsd, 0.25);
    const hudLinesReady = hudLib.renderHudLines(
      { routingMode: "auto", writeGate: "none", nightWarning: false, run: hudRun, subagents: [], now: Date.now() },
      90,
    );
    assert.match(hudLinesReady[0], /╭─ TODO/);
    for (const l of hudLinesReady) assert.equal(hudLib.textWidth(l), 90);

    const blockedHudLines = hudLib.renderZeeHud(
      {
        routingMode: "auto",
        writeGate: "none",
        nightWarning: false,
        run: { ...hudRun, allRemainingBlocked: true },
        subagents: [],
        now: Date.now(),
      },
      90,
    );
    assert.match(blockedHudLines[0], /╭─ TODO/);
    for (const l of hudLib.renderZeeHud({ routingMode: "auto", writeGate: "none", nightWarning: false, run: { ...hudRun, allRemainingBlocked: true }, subagents: [], now: Date.now() }, 40)) {
      assert.equal(hudLib.textWidth(l), 40);
    }
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevLoopMode === undefined) delete process.env.ZEE_FAKE_LOOP_MODE; else process.env.ZEE_FAKE_LOOP_MODE = prevLoopMode;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("Batch R2-a：KV-cache 前缀跨写锁字节级稳定、turn-tail 门禁提示与 loadBundledAutoSkills 缓存拷贝", async () => {
  const repo = fastMkdtemp("zee-r2-kv-");
  try {
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);

    const getZeeSection = async (prompt) => {
      const sections = {};
      await m.emit("before_agent_start", { messageType: "user", prompt, systemPromptOptions: { sections } });
      return sections.zee;
    };

    const baseline = await getZeeSection("你好");
    assert.ok(typeof baseline === "string" && baseline.length > 0);
    assert.doesNotMatch(baseline, /ACTIVE WRITE LOCK/);

    // /zee-plan 开启 plan 锁：turn-tail 追加 [zee-gate: plan]，但 sections.zee 字节级一致
    await m.commands.get("zee-plan").handler("规划支付模块", m.ctx);
    assert.match(m.messages.at(-1)?.msg || "", /\[zee-gate: plan\]/);
    const duringPlan = await getZeeSection("继续完善方案");
    assert.equal(duringPlan, baseline, "plan 锁激活期间 sections.zee 必须与未锁基线字节级一致以保护 KV-cache");
    assert.equal((await m.emit("tool_call", { toolName: "write", input: { path: "src/pay.ts" } }))?.block, true);

    // 自然语言解锁后 sections.zee 仍字节级一致
    const afterUnlock = await getZeeSection("开始实施");
    assert.equal(afterUnlock, baseline);
    assert.equal(await m.emit("tool_call", { toolName: "write", input: { path: "src/pay.ts" } }), undefined);

    // /zee-review 开启 review 锁：turn-tail 追加 [zee-gate: review]，sections.zee 字节级一致
    await m.commands.get("zee-review").handler("--strict", m.ctx);
    assert.match(m.messages.at(-1)?.msg || "", /\[zee-gate: review\]/);
    const duringReview = await getZeeSection("检查改动");
    assert.equal(duringReview, baseline, "review 锁激活期间 sections.zee 必须字节级一致");

    // routingMode === "off" 时即便写锁激活也必须删除 sections.zee（同时物理锁仍生效）
    await m.commands.get("zee-mode").handler("off", m.ctx);
    const offSections = { zee: "stale" };
    await m.emit("before_agent_start", { messageType: "user", prompt: "只读检查", systemPromptOptions: { sections: offSections } });
    assert.equal(offSections.zee, undefined);
    assert.equal((await m.emit("tool_call", { toolName: "edit", input: { path: "src/pay.ts" } }))?.block, true);

    // loadBundledAutoSkills 缓存返回独立浅拷贝，修改返回值不污染缓存
    const skillsA = loadBundledAutoSkills();
    const skillsB = loadBundledAutoSkills();
    assert.ok(skillsA.length >= 1);
    assert.deepEqual(skillsA, skillsB);
    skillsA[0].description = "MUTATED";
    skillsA[0].sourceInfo.source = "MUTATED";
    const skillsC = loadBundledAutoSkills();
    assert.notEqual(skillsC[0].description, "MUTATED");
    assert.notEqual(skillsC[0].sourceInfo.source, "MUTATED");
  } finally {
    fastRmDir(repo);
  }
});

test("Batch R2-b：并行原子预算预占防止超发、瞬态 429 自动退款与 delegateId 去重", async () => {
  const tmpDir = fastMkdtemp("zee-r2-budget-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const spawnCountFile = path.join(tmpDir, "spawns.txt");
  const healthPath = path.join(tmpDir, "provider-health.json");
  const zeeTool = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevMode = process.env.ZEE_R2_FAKE_MODE;
  const prevHealth = process.env.ZEE_PROVIDER_HEALTH_PATH;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "a.js"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    const init = JSON.parse(await runZeeTool(["init-run", repo, "r2-budget"]));
    busDir = init.busDir;
    const statePath = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.status = "running";
    st.budget = { maxDelegates: 2, cutoffRatio: 0.7 };
    st.delegatesDispatched = 0;
    st.countedDelegateIds = [];
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");

    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(spawnCountFile)}, "1\\n", "utf8");
const mode = process.env.ZEE_R2_FAKE_MODE || "ok";
if (mode === "429") {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      model: "auto/fake-429",
      stopReason: "error",
      errorMessage: "HTTP 429 Too Many Requests: rate limit exceeded",
      content: [{ type: "text", text: "HTTP 429 Too Many Requests" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
    },
  }));
  process.exit(1);
}
setTimeout(() => {
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      model: "auto/fake-ok",
      stopReason: "stop",
      content: [{ type: "text", text: "Scout done." }],
      usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 0.01 } },
    },
  }));
  process.exit(0);
}, 120);
`,
      "utf8",
    );

    process.env.ZEE_PI_BIN = fakePi;
    process.env.ZEE_PROVIDER_HEALTH_PATH = healthPath;
    process.env.ZEE_R2_FAKE_MODE = "ok";

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    // 1. maxDelegates=2 时并发派发 4 个子代理：仅 2 个预占成功并实际 spawn，另 2 个硬阻断且 0 spawn
    const results = await Promise.all([
      subTool.execute("tc-par-1", { role: "scout", task: "并发侦察 1", busDir }, undefined, undefined, m.ctx),
      subTool.execute("tc-par-2", { role: "scout", task: "并发侦察 2", busDir }, undefined, undefined, m.ctx),
      subTool.execute("tc-par-3", { role: "scout", task: "并发侦察 3", busDir }, undefined, undefined, m.ctx),
      subTool.execute("tc-par-4", { role: "scout", task: "并发侦察 4", busDir }, undefined, undefined, m.ctx),
    ]);
    const okCount = results.filter((r) => !r.isError).length;
    const blockedCount = results.filter((r) => r.isError && r.details?.budgetExhausted === true).length;
    assert.equal(okCount, 2, "并发预占应恰好放行 2 个");
    assert.equal(blockedCount, 2, "超出预算上限的 2 个应被硬阻断");
    const spawns = fs.readFileSync(spawnCountFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(spawns, 2, "并发硬阻断不得多 spawn 任何子进程");
    const stAfterPar = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(stAfterPar.delegatesDispatched, 2);

    // 2. 重置预算后触发瞬态 HTTP 429：必须退款回 0 且清理 delegateId
    stAfterPar.delegatesDispatched = 0;
    stAfterPar.countedDelegateIds = [];
    fs.writeFileSync(statePath, JSON.stringify(stAfterPar, null, 2), "utf8");
    process.env.ZEE_R2_FAKE_MODE = "429";
    await assert.rejects(
      () =>
        subTool.execute(
          "tc-429-refund",
          { role: "scout", task: "触发429", busDir, provider: "fakeprov", model: "auto/fake-429" },
          undefined,
          undefined,
          m.ctx,
        ),
      /BUDGET_EXEMPT/,
    );
    const stAfter429 = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(stAfter429.delegatesDispatched, 0, "瞬态 429 失败必须退还已预占预算槽位");
    assert.ok(!stAfter429.countedDelegateIds.includes("tc-429-refund"));

    // 3. 显式传入相同 delegateId 重试：预算只计 1 次不重复扣减
    process.env.ZEE_R2_FAKE_MODE = "ok";
    await subTool.execute("tc-dedup-a", { role: "scout", task: "首次执行", busDir, delegateId: "unit-U1-retry" }, undefined, undefined, m.ctx);
    await subTool.execute("tc-dedup-b", { role: "scout", task: "同 delegateId 复跑", busDir, delegateId: "unit-U1-retry" }, undefined, undefined, m.ctx);
    const stAfterDedup = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(stAfterDedup.delegatesDispatched, 1, "相同 delegateId 不得重复扣减预算");

    // 4. 直接单测 reserveSubagentBudgetSlot + releaseSubagentBudgetSlot 往返一致性
    const rsv = reserveSubagentBudgetSlot(busDir, "manual-slot-1");
    assert.equal(rsv?.allowed, true);
    assert.equal(rsv?.reserved, true);
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).delegatesDispatched, 2);
    releaseSubagentBudgetSlot(busDir, "manual-slot-1");
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).delegatesDispatched, 1);
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevMode === undefined) delete process.env.ZEE_R2_FAKE_MODE; else process.env.ZEE_R2_FAKE_MODE = prevMode;
    if (prevHealth === undefined) delete process.env.ZEE_PROVIDER_HEALTH_PATH; else process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealth;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("Batch R2-c：ZEE_MAX_CONCURRENT_SUBAGENTS FIFO 并发信号量限流与排队取消退款", async () => {
  const tmpDir = fastMkdtemp("zee-r2-sem-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const eventLog = path.join(tmpDir, "concurrency.log");
  const zeeTool = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevMaxConc = process.env.ZEE_MAX_CONCURRENT_SUBAGENTS;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    const init = JSON.parse(await runZeeTool(["init-run", repo, "r2-sem"]));
    busDir = init.busDir;
    const statePath = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.status = "running";
    st.budget = { maxDelegates: 10, cutoffRatio: 0.7 };
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2), "utf8");

    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
const id = process.pid + "-" + Math.random().toString(36).slice(2, 6);
fs.appendFileSync(${JSON.stringify(eventLog)}, "START " + id + "\\n", "utf8");
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(eventLog)}, "END " + id + "\\n", "utf8");
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      model: "auto/fake-sem",
      stopReason: "stop",
      content: [{ type: "text", text: "并发记录 events.log:1\\nReturn: VERDICT: DONE" }],
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { total: 0.001 } },
    },
  }));
  process.exit(0);
}, 160);
`,
      "utf8",
    );

    process.env.ZEE_PI_BIN = fakePi;
    process.env.ZEE_MAX_CONCURRENT_SUBAGENTS = "2";

    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    const ac = new AbortController();
    const p1 = subTool.execute("tc-sem-1", { role: "scout", task: "任务1", busDir }, undefined, undefined, m.ctx);
    const p2 = subTool.execute("tc-sem-2", { role: "scout", task: "任务2", busDir }, undefined, undefined, m.ctx);
    const p3 = subTool.execute("tc-sem-3", { role: "scout", task: "任务3", busDir }, undefined, undefined, m.ctx);
    const p4 = subTool.execute("tc-sem-4", { role: "scout", task: "任务4", busDir }, undefined, undefined, m.ctx);
    const pAbort = subTool.execute("tc-sem-abort", { role: "scout", task: "排队取消", busDir }, ac.signal, undefined, m.ctx);
    setImmediate(() => ac.abort());

    await assert.rejects(() => pAbort, /排队等待并发槽位时已被取消/);
    const done = await Promise.all([p1, p2, p3, p4]);
    for (const r of done) assert.equal(r.details.status, "completed");

    // 回放 START/END 事件日志：峰值并发必须恰好 <= 2（且 == 2 证明并非完全串行）
    const lines = fs.readFileSync(eventLog, "utf8").trim().split(/\r?\n/).filter(Boolean);
    let active = 0;
    let maxActive = 0;
    for (const l of lines) {
      if (l.startsWith("START ")) active += 1;
      else if (l.startsWith("END ")) active -= 1;
      if (active > maxActive) maxActive = active;
    }
    assert.equal(active, 0);
    assert.equal(maxActive, 2, `期望并发峰值严格受限于 2，实际 ${maxActive}`);

    // 排队取消的 pAbort 必须已退还预算，最终仅计 4 次
    const finalSt = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(finalSt.delegatesDispatched, 4);
    assert.ok(!finalSt.countedDelegateIds.includes("tc-sem-abort"));
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevMaxConc === undefined) delete process.env.ZEE_MAX_CONCURRENT_SUBAGENTS; else process.env.ZEE_MAX_CONCURRENT_SUBAGENTS = prevMaxConc;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("Batch R2-d：热路径 tool_result 零总线 I/O 过滤与 HUD 空闲/off 零轮询", async () => {
  // 1. 直接单测 createZeeHud 缓存与空闲/off 轮询抑制
  let nowMs = 10_000;
  let readCalls = 0;
  let routingMode = "auto";
  let runValue = null;
  const hud = hudLib.createZeeHud({
    now: () => nowMs,
    tickMs: 60_000,
    readRun: () => {
      readCalls += 1;
      return runValue;
    },
    getState: () => ({ routingMode, writeGate: "none" }),
  });

  const widgets = [];
  const hostCtx = {
    cwd: "/tmp/hud-idle-check",
    hasUI: true,
    mode: "rpc",
    ui: {
      setWidget: (_k, v) => widgets.push(v),
    },
  };

  // 初次 attach 读取 1 次，2s 内重复 attach(force:false) 命中缓存不再触发 readRun
  hud.attach(hostCtx, { force: false });
  assert.equal(readCalls, 1);
  nowMs += 500;
  hud.attach(hostCtx, { force: false });
  assert.equal(readCalls, 1, "2000ms 内非 force attach 必须命中缓存");
  hud.refreshRun(hostCtx.cwd, false);
  assert.equal(readCalls, 1, "2000ms 内非 force refreshRun 必须命中缓存");
  hud.refreshRun(hostCtx.cwd, true);
  assert.equal(readCalls, 2, "force=true refreshRun 必须立即刷新");

  // 验证 TUI 定时器 tick 在空闲（未挂载 + 无子代理）与 routingMode=off 时零轮询
  let tuiTickFn = null;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn) => {
    tuiTickFn = fn;
    return { unref() {} };
  };
  globalThis.clearInterval = () => {};
  try {
    const tuiHost = {
      cwd: "/tmp/hud-tui-idle",
      hasUI: true,
      mode: "tui",
      ui: { setWidget: () => {} },
    };
    hud.attach(tuiHost, { force: false });
    const afterTuiAttach = readCalls;
    nowMs += 5_000; // 超过 RUN_REFRESH_MS
    assert.ok(typeof tuiTickFn === "function");
    tuiTickFn();
    assert.equal(readCalls, afterTuiAttach, "auto 模式未挂载且无子代理时 tick 不得轮询磁盘");

    routingMode = "off";
    nowMs += 5_000;
    tuiTickFn();
    assert.equal(readCalls, afterTuiAttach, "routingMode=off 时 tick 不得轮询磁盘");
  } finally {
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    hud.dispose();
  }

  // 2. 集成验证 tool_result 仅在 bash / powershell / zee_subagent 时刷新状态栏，read/grep/edit/write 零刷新
  const repo = fastMkdtemp("zee-r2-tool-res-");
  let busDir = "";
  try {
    const init = JSON.parse(await runZeeTool(["init-run", repo, "r2-hot"]));
    busDir = init.busDir;
    await runZeeTool([
      "update-state",
      busDir,
      "--status",
      "running",
      "--units",
      JSON.stringify([
        { id: "U1", status: "done" },
        { id: "U2", status: "in_progress" },
      ]),
    ]);
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    await m.emit("session_start", {});
    assert.equal(m.statuses.at(-1)?.value, "zee:auto U2(1/2)");

    // 磁盘更新为 U3(2/3)
    await runZeeTool([
      "update-state",
      busDir,
      "--units",
      JSON.stringify([
        { id: "U1", status: "done" },
        { id: "U2", status: "done" },
        { id: "U3", status: "in_progress" },
      ]),
    ]);

    const statusCountBefore = m.statuses.length;
    for (const nonBusTool of ["read", "grep", "find", "ls", "edit", "write"]) {
      await m.emit("tool_result", { toolName: nonBusTool });
    }
    assert.equal(m.statuses.length, statusCountBefore, "read/grep/find/ls/edit/write 的 tool_result 不得触发状态栏/总线刷新");

    await m.emit("tool_result", { toolName: "bash" });
    assert.equal(m.statuses.at(-1)?.value, "zee:auto U3(2/3)", "bash 的 tool_result 必须立即刷新单元进度");
  } finally {
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(repo);
  }
});

test("Batch R2-e：worker-guard 封锁 bash/powershell 写入受保护门禁与 riskPaths 且放行只读命令", async () => {
  const repo = fastMkdtemp("zee-r2-wg-bash-");
  const prevWorker = process.env.ZEE_WORKER;
  const prevRole = process.env.ZEE_ROLE;
  const prevBoot = process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src", "core"), { recursive: true });
    fs.mkdirSync(path.join(repo, "security"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({ riskPaths: ["src/core/payment.ts", "security/**"] }),
      "utf8",
    );

    process.env.ZEE_WORKER = "1";
    process.env.ZEE_ROLE = "coder";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;

    const m = createMockPi({ cwd: repo });
    zeeWorkerGuard(m.pi);

    const mustBlockBash = [
      "echo '{}' > hooks.json",
      "echo '// hack' >> .agents/verify-ctl.mjs",
      "cat /tmp/x | tee hooks.json",
      "sed -i '' 's/a/b/' src/core/payment.ts",
      "sed -i.bak 's/a/b/' src/core/payment.ts",
      'sed -e "s/a/b/" -i .agents/verify-ctl.mjs',
      "sed -i .bak 's/a/b/' .agents/verify-ctl.mjs",
      'sed -e "s/a/b/" -i .bak .agents/verify-ctl.mjs',
      "cp /tmp/fake .agents/verify-ctl.mjs",
      "cp /tmp/hooks.json .",
      "rm -f security/keys.ts",
      "git checkout -- tsconfig.json",
      "git checkout HEAD .agents/verify-ctl.mjs",
      "git checkout .agents/verify-ctl.mjs",
      "git restore .agents/verify-ctl.mjs",
      "git restore --source HEAD hooks.json",
      "git restore -s HEAD~1 src/core/payment.ts",
      'bash -c "echo bad > hooks.json"',
      `node -e "require('fs').writeFileSync('tsconfig.json', '{}')"`,
      `python3 -c "open('src/core/payment.ts', 'w').write('x')"`,
    ];
    for (const cmd of mustBlockBash) {
      const hit = detectProtectedPathBashWrite(cmd, repo);
      assert.equal(hit?.protected, true, `detectProtectedPathBashWrite 必须命中: ${cmd}`);
      const res = await m.emit("tool_call", { toolName: "bash", input: { command: cmd } });
      assert.equal(res?.block, true, `worker-guard 必须拦截 bash 篡改: ${cmd}`);
    }

    const psRes = await m.emit("tool_call", {
      toolName: "powershell",
      input: { command: "Set-Content -Path hooks.json -Value '{}'" },
    });
    assert.equal(psRes?.block, true, "worker-guard 必须拦截 powershell Set-Content 篡改受保护路径");

    const mustAllowBash = [
      "cat hooks.json",
      "rg payment src/core/payment.ts",
      "git diff hooks.json",
      "git checkout main",
      "git checkout -b feature/work main",
      "git checkout security/fix-xss",
      "git restore src/app.ts",
      "node --check pi-extension/worker-guard.ts",
      "sed -n '1,5p' src/core/payment.ts",
      "sed -n '1,5p' .agents/verify-ctl.mjs",
      "echo ok > /tmp/zee-out.txt",
      "echo 'normal' > src/app.ts",
      `node -e "console.log('hooks.json')"`,
    ];
    for (const cmd of mustAllowBash) {
      const res = await m.emit("tool_call", { toolName: "bash", input: { command: cmd } });
      assert.equal(res, undefined, `worker-guard 不得误拦只读或普通路径命令: ${cmd}`);
    }

    // ZEE_ALLOW_GATE_BOOTSTRAP=1 时放行门禁自举脚本写入
    process.env.ZEE_ALLOW_GATE_BOOTSTRAP = "1";
    const bootAllow = await m.emit("tool_call", { toolName: "bash", input: { command: "echo ok > .agents/verify-ctl.mjs" } });
    assert.equal(bootAllow, undefined);
  } finally {
    if (prevWorker === undefined) delete process.env.ZEE_WORKER; else process.env.ZEE_WORKER = prevWorker;
    if (prevRole === undefined) delete process.env.ZEE_ROLE; else process.env.ZEE_ROLE = prevRole;
    if (prevBoot === undefined) delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP; else process.env.ZEE_ALLOW_GATE_BOOTSTRAP = prevBoot;
    fastRmDir(repo);
  }
});

test("worker-guard 补漏：mv -t、cd 后的相对路径、PowerShell New-Item 与只读角色终端写入", async () => {
  const repo = fastMkdtemp("zee-wg-w14-");
  const saved = Object.fromEntries(
    ["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR"].map((k) => [k, process.env[k]]),
  );
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "archive"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({ riskPaths: ["protected.txt"] }),
      "utf8",
    );
    process.env.ZEE_WORKER = "1";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;

    // 1. 所有子代理：受保护路径的终端写入补漏
    process.env.ZEE_ROLE = "coder";
    const mc = createMockPi({ cwd: repo });
    zeeWorkerGuard(mc.pi);
    const mustBlock = [
      ["bash", "mv -t archive protected.txt"],
      ["bash", "mv --target-directory=archive protected.txt"],
      ["bash", "cd src && printf changed > ../hooks.json"],
      ["bash", "cd src; cp /tmp/x ../protected.txt"],
      ["bash", "pushd src && echo x > ../hooks.json"],
      // 包装前缀不改变被执行的命令
      ["bash", "nohup cp /tmp/x hooks.json"],
      ["bash", "time cp /tmp/x hooks.json"],
      ["bash", "timeout 30 cp /tmp/x protected.txt"],
      ["bash", "timeout -s KILL 30 rm -f protected.txt"],
      ["bash", "exec cp /tmp/x protected.txt"],
      ["bash", "nice -n 5 rm -f protected.txt"],
      ["bash", "sudo -u root tee hooks.json < /tmp/x"],
      ["powershell", "New-Item -Path hooks.json -ItemType File -Value changed -Force"],
      ["powershell", "ni hooks.json -Force"],
      ["powershell", "Rename-Item -Path protected.txt -NewName old.txt"],
      ["powershell", "'x' | Tee-Object -FilePath hooks.json"],
      ["powershell", "Set-Location src; Set-Content -Path ../hooks.json -Value x"],
    ];
    for (const [toolName, command] of mustBlock) {
      if (toolName === "bash") {
        assert.equal(detectProtectedPathBashWrite(command, repo)?.protected, true, `必须命中: ${command}`);
      }
      const res = await mc.emit("tool_call", { toolName, input: { command } });
      assert.equal(res?.block, true, `必须拦截: ${command}`);
    }
    const coderAllow = [
      ["bash", "cd src && printf changed > app.txt"],
      ["bash", "mv -t archive src/a.txt"],
      ["bash", "cd archive && echo x > notes.md"],
      ["powershell", "New-Item -Path src/new.ts -ItemType File"],
    ];
    for (const [toolName, command] of coderAllow) {
      const res = await mc.emit("tool_call", { toolName, input: { command } });
      assert.equal(res, undefined, `coder 不得误拦: ${command}`);
    }

    // 2. 只读角色：终端写入与 write 工具同一规则，只允许总线、运行根与 /tmp/zee-*
    const busDir = path.join(getRunsRoot(), "wg-w1-test");
    process.env.ZEE_BUS_DIR = busDir;
    process.env.ZEE_ROLE = "reviewer";
    const mr = createMockPi({ cwd: repo });
    zeeWorkerGuard(mr.pi);
    const readOnlyBlock = [
      ["bash", "printf changed > app.txt"],
      ["bash", "echo x >> src/a.ts"],
      ["bash", "cp /tmp/x src/a.ts"],
      ["bash", "rm -f src/a.ts"],
      ["bash", "touch src/new.ts"],
      ["bash", "sed -i 's/a/b/' src/a.ts"],
      ["bash", "cd src && echo x > a.ts"],
      ["bash", "git checkout -- src/a.ts"],
      ["bash", "npm test > test-output.log 2>&1"],
      ["powershell", "Set-Content -Path src/a.ts -Value x"],
    ];
    for (const [toolName, command] of readOnlyBlock) {
      const res = await mr.emit("tool_call", { toolName, input: { command } });
      assert.equal(res?.block, true, `只读角色必须拦截终端写入: ${command}`);
    }
    const tmpZee = path.join(os.tmpdir(), "zee-wg-w1-out").replace(/\\/g, "/");
    const busPosix = busDir.replace(/\\/g, "/");
    const readOnlyAllow = [
      ["bash", "git diff --stat"],
      ["bash", "cat src/a.ts | grep foo"],
      ["bash", "node --test tests/a.test.mjs 2>&1 | tail -5"],
      ["bash", "npm test > /dev/null 2>&1"],
      ["bash", "echo err > /dev/stderr"],
      ["bash", "echo ok > /tmp/zee-review/out.txt"],
      ["bash", `echo ok > "${tmpZee}/report.md"`],
      ["bash", `echo ok > "${busPosix}/review.md"`],
      ["bash", 'echo ok > "$ZEE_BUS_DIR/review.md"'],
      ["bash", "dir > NUL"],
      ["powershell", `Set-Content -Path "${tmpZee}/out.txt" -Value hello`],
    ];
    for (const [toolName, command] of readOnlyAllow) {
      const res = await mr.emit("tool_call", { toolName, input: { command } });
      assert.equal(res, undefined, `只读角色不得误拦: ${command}`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fastRmDir(repo);
  }
});

test("Batch R2-f：报错签名感知停滞检测、严格 night conversationId:null 隔离与 >8KB @file 提示词传输", async () => {
  // 1. extractToolErrorSignature 归一抖动 token（时间戳/hex/耗时）并区分不同报错
  const sig1 = extractToolErrorSignature({ exitCode: 1, content: [{ type: "text", text: "2026-12-03T10:00:00Z [a1b2c3d4] TypeError: foo is not a function at a.ts:12:5 (42ms)" }] });
  const sig2 = extractToolErrorSignature({ exitCode: 1, content: [{ type: "text", text: "2026-12-03T10:05:11Z [deadbeef] TypeError: foo is not a function at a.ts:12:5 (128ms)" }] });
  const sig3 = extractToolErrorSignature({ exitCode: 1, content: [{ type: "text", text: "ReferenceError: bar is not defined" }] });
  assert.equal(sig1, sig2, "仅时间戳/hex/耗时不同的相同错误应归一为同一签名");
  assert.notEqual(sig1, sig3, "不同报错必须产出不同签名");

  const tmpDir = fastMkdtemp("zee-r2-misc-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const argvCapture = path.join(tmpDir, "argv-capture.json");
  const zeeTool = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");
  const prevBin = process.env.ZEE_PI_BIN;
  const prevMode = process.env.ZEE_R2_MISC_MODE;
  let busDir = "";
  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "x.js"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 2. conversationId: null 的 night 运行不得被有 sessionId 的 Pi 窗口劫持
    const init = JSON.parse(await runZeeTool(["init-run", repo, "orphan-night", "--mode", "night"]));
    busDir = init.busDir;
    const sp = path.join(busDir, "state.json");
    const st = JSON.parse(fs.readFileSync(sp, "utf8"));
    st.status = "running";
    st.mode = "night";
    st.conversationId = null;
    st.units = [{ id: "U1", status: "in_progress" }];
    st.updatedAt = new Date().toISOString();
    fs.writeFileSync(sp, JSON.stringify(st, null, 2), "utf8");

    assert.equal(findUnfinishedNightRun(repo, "pi-sess-named"), null, "带 sessionId 窗口不得匹配 conversationId:null 的夜跑");
    const mNamed = createMockPi({ cwd: repo, sessionId: "pi-sess-named" });
    zeeExtension(mNamed.pi);
    const hijackRes = await mNamed.emit("agent_before_settle", { outcome: "completed" });
    assert.equal(hijackRes, undefined, "带 sessionId 窗口不得自动续命 conversationId:null 的夜跑");

    // 3. TDD 不同报错连跑 4 轮不误杀；相同报错第 5 轮（默认上限 5）精准早停；>8KB 走 @tempPromptPath 并退出即删
    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
const mode = process.env.ZEE_R2_MISC_MODE || "argv";
if (mode === "argv") {
  const atArg = process.argv.slice(2).find((a) => a.startsWith("@"));
  const filePath = atArg ? atArg.slice(1) : "";
  const fileText = filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  fs.writeFileSync(${JSON.stringify(argvCapture)}, JSON.stringify({ argv: process.argv.slice(2), filePath, fileLen: fileText.length, hasMarker: fileText.includes("BIG_PROMPT_SENTINEL") }), "utf8");
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      model: "auto/fake-big",
      stopReason: "stop",
      content: [{ type: "text", text: "big prompt received, see argv.json:1\\nReturn: VERDICT: DONE" }],
      usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 60, cost: { total: 0.001 } },
    },
  }));
  process.exit(0);
}
if (mode === "tdd_progress") {
  const errs = ["TypeError: err-1", "ReferenceError: err-2", "RangeError: err-3", "SyntaxError: err-4"];
  for (let i = 0; i < errs.length; i++) {
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e" + i, toolName: "edit", args: { path: "src/a.ts", n: i } }));
    console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e" + i, toolName: "edit", isError: false }));
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "b" + i, toolName: "bash", args: { command: "npm test" } }));
    console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "b" + i, toolName: "bash", isError: true, result: { exitCode: 1, content: [{ type: "text", text: errs[i] }] } }));
  }
  console.log(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      model: "auto/fake-tdd",
      stopReason: "stop",
      content: [{ type: "text", text: "定位到 src/a.ts:1，四次报错各不相同。\\nReturn: VERDICT: DONE" }],
      usage: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { total: 0.001 } },
    },
  }));
  process.exit(0);
}
if (mode === "same_err_5") {
  for (let i = 0; i < 6; i++) {
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "e" + i, toolName: "edit", args: { path: "src/file-" + i + ".ts" } }));
    console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "e" + i, toolName: "edit", isError: false }));
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "b" + i, toolName: "bash", args: { command: "npm test" } }));
    console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "b" + i, toolName: "bash", isError: true, result: { exitCode: 1, content: [{ type: "text", text: "AssertionError: still broken" }] } }));
  }
  setTimeout(() => process.exit(0), 2000);
}
`,
      "utf8",
    );

    process.env.ZEE_PI_BIN = fakePi;
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const subTool = m.tools.get("zee_subagent");

    // 3a. TDD 连续 4 次不同报错：不应触发停滞早停
    process.env.ZEE_R2_MISC_MODE = "tdd_progress";
    const tddRes = await subTool.execute("tc-tdd-ok", { role: "scout", task: "TDD 推进" }, undefined, undefined, m.ctx);
    assert.equal(tddRes.details.status, "completed", "每次报错不同时不得误判为停滞循环");

    // 3b. 相同报错在默认上限 5 处精准触发停滞早停
    process.env.ZEE_R2_MISC_MODE = "same_err_5";
    const sameRes = await subTool.execute("tc-same-5", { role: "scout", task: "相同报错卡死" }, undefined, undefined, m.ctx);
    assert.equal(sameRes.details.status, "stagnancy_loop");
    assert.match(sameRes.content[0].text, /连续 5 次出现相同报错/);

    // 3c. >8KB 超大任务经 @tempPromptPath 传输，完成后自动清理临时文件
    process.env.ZEE_R2_MISC_MODE = "argv";
    const bigTask = `BIG_PROMPT_SENTINEL\n${"x".repeat(10_000)}`;
    const bigRes = await subTool.execute("tc-big-prompt", { role: "scout", task: bigTask }, undefined, undefined, m.ctx);
    assert.equal(bigRes.details.status, "completed");
    const cap = JSON.parse(fs.readFileSync(argvCapture, "utf8"));
    assert.ok(cap.filePath && cap.filePath.startsWith(os.tmpdir()), "超大任务必须写入临时文件并以 @file 传递");
    assert.equal(cap.hasMarker, true);
    assert.ok(cap.fileLen > 10_000);
    assert.equal(fs.existsSync(cap.filePath), false, "子进程退出后必须清理临时 prompt 文件");
  } finally {
    if (prevBin === undefined) delete process.env.ZEE_PI_BIN; else process.env.ZEE_PI_BIN = prevBin;
    if (prevMode === undefined) delete process.env.ZEE_R2_MISC_MODE; else process.env.ZEE_R2_MISC_MODE = prevMode;
    if (busDir) fastRmDir(path.dirname(busDir));
    fastRmDir(tmpDir);
  }
});

test("Pi 的 Jiti 同步加载器不能读取带顶层 await 的 CLI，受阻回报仍应写回并忽略迟到结果", async () => {
  const repo = initFastGitRepo("zee-pi-bridge-");
  const url = pathToFileURL(path.join(REPO_ROOT, "pi-extension", "lib-bridge.ts"));
  const previous = Object.getOwnPropertyDescriptor(globalThis, "require");
  try {
    const { busDir } = JSON.parse(await runZeeTool(["init-run", repo, "jiti-block", "--conversation-id", "none"]));
    const update = (unit) => runZeeTool(["update-state", busDir, "--unit-upsert", JSON.stringify(unit)]);
    const { state } = JSON.parse(await update({ id: "U", attempt: 1, status: "running" }));
    const sync = module.createRequire(url);
    const jiti = Object.assign((id) => {
      if (id.endsWith("/zee-tool.mjs")) throw new SyntaxError("await is only valid in async functions");
      return sync(id);
    }, { evalModule() {}, import: (id) => import(new URL(id, url).href) });
    // 只在加载此桥接副本时模拟宿主的 require，模块和运行记录均使用实际实现。
    globalThis.require = jiti;
    const bridge = await import(url.href + "?jiti-block");
    assert.equal(bridge.loadedViaJitiRequire, true);
    const report = () => bridge.recordBlockedUnit(busDir, state.units[0], "environment_blocked", "delegate-1");
    assert.equal(await report(), "recorded");
    const read = () => JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8"));
    assert.equal(read().units[0].blockedReason, "environment_blocked");
    assert.equal(read().units[0].failures, 0);
    assert.deepEqual(read().readyParallelBatch, []);
    await update({ id: "U", attempt: 2, status: "done", executionEvents: [
      { type: "item.completed", item: { type: "command_execution", id: "ok", status: "completed", exit_code: 0 } },
    ] });
    const completed = read();
    assert.equal(await report(), "stale");
    assert.deepEqual(read(), completed);
  } finally {
    if (previous) Object.defineProperty(globalThis, "require", previous);
    else delete globalThis.require;
    fastRmDir(repo);
  }
});

test("lib-bridge：旧版 guard-core 缓存兜底与禁止 pi-extension 直接静态导入 .mjs", async () => {
  const { resolveCompatGuardCore } = await import(
    pathToFileURL(path.join(REPO_ROOT, "pi-extension", "lib-bridge.ts")).href
  );
  const prevRunsRoot = process.env.ZEE_RUNS_ROOT;
  try {
    // 1. 模拟旧版 4b589aa guard-core.mjs（仅导出 RUNS_ROOT，无 getRunsRoot / resolveDefaultMaxDelegates）
    const legacyCompat = resolveCompatGuardCore({ RUNS_ROOT: "/legacy/runs" });
    process.env.ZEE_RUNS_ROOT = path.join(os.tmpdir(), "zee-bridge-env-runs");
    assert.equal(legacyCompat.getRunsRoot(), path.resolve(process.env.ZEE_RUNS_ROOT));

    delete process.env.ZEE_RUNS_ROOT;
    assert.equal(legacyCompat.getRunsRoot(), "/legacy/runs");

    const emptyCompat = resolveCompatGuardCore({});
    assert.equal(emptyCompat.getRunsRoot(), path.join(os.homedir(), ".local", "state", "zee", "runs"));

    assert.equal(legacyCompat.resolveDefaultMaxDelegates("night"), 12);
    assert.equal(legacyCompat.resolveDefaultMaxDelegates("feature"), 40);

    // 2. 新版 guard-core.mjs 存在目标函数时，直接透传调用
    const freshCompat = resolveCompatGuardCore({
      RUNS_ROOT: "/legacy/runs",
      getRunsRoot: () => "/fresh/runs",
      resolveDefaultMaxDelegates: (mode) => (mode === "night" ? 99 : 88),
    });
    assert.equal(freshCompat.getRunsRoot(), "/fresh/runs");
    assert.equal(freshCompat.resolveDefaultMaxDelegates("night"), 99);
    assert.equal(freshCompat.resolveDefaultMaxDelegates("feature"), 88);
  } finally {
    if (prevRunsRoot === undefined) delete process.env.ZEE_RUNS_ROOT;
    else process.env.ZEE_RUNS_ROOT = prevRunsRoot;
  }

  // 3. 静态回归约束：主入口、HUD 与 worker-guard 严禁绕过 lib-bridge.ts 直接静态导入 .mjs
  const directMjsImportRe = /^\s*import\s+(?!type\b)[\s\S]*?from\s+["']\.\.\/skills\/[^"']+\.mjs["']/m;
  for (const rel of ["pi-extension/index.ts", "pi-extension/hud.ts", "pi-extension/worker-guard.ts"]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.equal(directMjsImportRe.test(src), false, `${rel} 不得直接静态导入 ../skills/*.mjs，须经由 ./lib-bridge.ts`);
  }
});

test("运行查找：夜间提醒、HUD、单元进度与压缩胶囊按各自的会话规则挑选最新运行", async () => {
  const prevStale = process.env.ZEE_NIGHT_STALE_MS;
  delete process.env.ZEE_NIGHT_STALE_MS;
  const repo = fastMkdtemp("zee-run-find-");
  const repo2 = fastMkdtemp("zee-run-find2-");
  const now = Date.now();
  const at = (msAgo) => new Date(now - msAgo).toISOString();
  const writeRun = (cwd, slug, fields) => {
    const runDir = path.join(getRunsRoot(), repoKeyFor(cwd), slug);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "state.json"), JSON.stringify({ slug, ...fields }, null, 2), "utf8");
    return runDir;
  };
  try {
    writeRun(repo, "night-a", {
      mode: "night",
      status: "running",
      conversationId: "s-a",
      resumeNext: "U2",
      updatedAt: at(180_000),
      units: [
        { id: "U1", status: "done" },
        { id: "U2", status: "in_progress" },
        { id: "U3", status: "pending" },
      ],
    });
    const nightB = writeRun(repo, "night-b", { mode: "night", status: "running", resumeNext: "B1", updatedAt: at(120_000) });
    writeRun(repo, "std-d", { mode: "standard", status: "running", updatedAt: at(60_000) });
    writeRun(repo, "night-done", { mode: "night", status: "completed", updatedAt: at(30_000) });
    writeRun(repo, "night-stale", { mode: "night", status: "running", conversationId: "s-a", updatedAt: at(48 * 3600_000) });

    // 夜间提醒：带会话 ID 只认本会话的运行，不带会话 ID 认任意运行；过期与已完成的不算
    assert.deepEqual(findUnfinishedNightRun(repo, "s-a"), { slug: "night-a", resumeNext: "U2" });
    assert.deepEqual(findUnfinishedNightRun(repo, ""), { slug: "night-b", resumeNext: "B1" });
    assert.equal(findUnfinishedNightRun(repo, "s-zzz"), null);
    // HUD：任意会话、任意模式的最新活跃运行
    assert.equal(readActiveHudRun(repo)?.slug, "std-d");
    // 单元进度：只看已拆分单元的运行
    assert.deepEqual(readActiveRunUnitProgress(repo), { slug: "night-a", currentUnitId: "U2", done: 1, total: 3, label: "U2(1/3)" });
    // 最新的未完成夜间运行已有晨报时不提醒，也不回退到更旧的运行
    fs.writeFileSync(path.join(nightB, "morning-report.md"), "# 晨报\n", "utf8");
    assert.equal(findUnfinishedNightRun(repo, ""), null);

    // 压缩胶囊：运行未绑定会话、请求未带会话 ID、或两者相同才可见
    writeRun(repo2, "compact-p", { mode: "standard", status: "running", conversationId: "s-other", updatedAt: at(60_000) });
    writeRun(repo2, "compact-q", { mode: "standard", status: "planned", updatedAt: at(120_000) });
    for (const [sessionId, expected] of [
      ["s-me", "compact-q"],
      ["", "compact-p"],
      ["s-other", "compact-p"],
    ]) {
      const m = createMockPi({ cwd: repo2, sessionId });
      zeeExtension(m.pi);
      await m.emit("session_compact", { reason: "threshold", willRetry: false });
      const capsule = String(m.customMessages.at(-1)?.msg?.content || "");
      assert.match(capsule, new RegExp(expected), `会话 "${sessionId}" 应拿到 ${expected} 的胶囊`);
    }
  } finally {
    if (prevStale === undefined) delete process.env.ZEE_NIGHT_STALE_MS; else process.env.ZEE_NIGHT_STALE_MS = prevStale;
    for (const dir of [repo, repo2]) {
      fs.rmSync(path.join(getRunsRoot(), repoKeyFor(dir)), { recursive: true, force: true });
      fastRmDir(dir);
    }
  }
});

test("shell 守卫语料：worker-guard 对固化语料的写入检测与角色拦截保持不变", async () => {
  const fixture = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "tests", "fixtures", "shell-guard-corpus.json"), "utf8"),
  );
  const { riskPaths, bash, powershell } = fixture.workerGuard;
  const repo = fastMkdtemp("zee-wg-corpus-");
  const saved = Object.fromEntries(
    ["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR", "TMPDIR"].map((k) => [k, process.env[k]]),
  );
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ riskPaths }), "utf8");
    process.env.ZEE_WORKER = "1";
    process.env.TMPDIR = os.tmpdir();
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;
    for (const row of bash) {
      assert.equal(Boolean(detectProtectedPathBashWrite(row.cmd, repo)), row.detect, `detect: ${row.cmd}`);
    }
    for (const role of ["coder", "reviewer"]) {
      process.env.ZEE_ROLE = role;
      const m = createMockPi({ cwd: repo });
      zeeWorkerGuard(m.pi);
      for (const [toolName, rows] of [["bash", bash], ["powershell", powershell]]) {
        for (const row of rows) {
          const res = await m.emit("tool_call", { toolName, input: { command: row.cmd } });
          assert.equal(Boolean(res?.block), row[role], `${role} ${toolName}: ${row.cmd}`);
        }
      }
    }
    assert.equal(bash.length + powershell.length, 52);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fastRmDir(repo);
  }
});

test("配置读取：zee-config.json 损坏、改写与路径解析时 Pi 侧归一与切备保持不变", () => {
  const tmp = fastMkdtemp("zee-pi-cfg-read-");
  const prevCfg = process.env.ZEE_CONFIG_PATH;
  try {
    const healthPath = path.join(tmp, "health.json");
    const slot = (family, model) => ({ family, providerInstanceId: "magpie", model, effort: "medium" });
    const validCfg = {
      version: 3,
      harnesses: {
        pi: {
          slots: {
            fast: { prefer: slot("gemini", "auto/gemini-4-hydrogen") },
            workhorse: { prefer: slot("openai", "auto/gpt-6.2-astra"), backup: slot("claude", "magpie-2/vm/claude-opus-5-5") },
            adversary: { prefer: slot("openai", "auto/gpt-6-astra"), backup: slot("claude", "magpie-2/vm/claude-sonnet-5-5") },
          },
        },
      },
    };
    const write = (name, body) => {
      const p = path.join(tmp, name);
      fs.writeFileSync(p, body, "utf8");
      return p;
    };
    const valid = write("valid.json", JSON.stringify(validCfg));
    const unusable = {
      broken: write("broken.json", "{"),
      empty: write("empty.json", ""),
      null: write("null.json", "null"),
      array: write("array.json", "[]"),
      number: write("number.json", "42"),
      missing: path.join(tmp, "nope.json"),
      dir: tmp,
    };
    const coderFallback = (configPath) =>
      findHealthyPiFallback({ role: "coder", failedProvider: "magpie", failedModel: "auto/gpt-6.2-astra", configPath, healthPath });
    delete process.env.ZEE_CONFIG_PATH;

    assert.deepEqual(coderFallback(valid), {
      provider: "magpie",
      model: "magpie-2/vm/claude-opus-5-5",
      family: "claude",
      slotLabel: "harnesses.pi.slots.workhorse.backup",
    });
    const vm = resolvePiProviderModel("vm", "claude-sonnet-5-5", valid);
    assert.equal(vm.provider, "magpie");
    assert.equal(vm.model, "magpie-2/vm/claude-sonnet-5-5");
    assert.equal(vm.normalized, true);

    for (const [name, p] of Object.entries(unusable)) {
      assert.equal(coderFallback(p), null, `${name}: 配置不可用时没有切备候选`);
      assert.equal(findHealthyPiFallback({ role: "adversary", authorFamily: "openai", configPath: p, healthPath }), null, `${name}: adversary`);
      assert.throws(() => resolvePiProviderModel("vm", "claude-sonnet-5-5", p), /不是有效的 Pi provider ID/, name);
      const only = resolvePiProviderModel(undefined, "gpt-6.2-astra", p);
      assert.equal(only.provider, undefined, name);
      assert.equal(only.model, "gpt-6.2-astra", name);
      assert.equal(only.normalized, false, name);
    }

    // 路径解析：provider-health 的显式路径去首尾空格；ZEE_CONFIG_PATH 去首尾空格
    assert.equal(coderFallback(`  ${valid}  `)?.model, "magpie-2/vm/claude-opus-5-5");
    process.env.ZEE_CONFIG_PATH = `  ${valid}  `;
    assert.equal(coderFallback(undefined)?.model, "magpie-2/vm/claude-opus-5-5");
    assert.equal(resolvePiProviderModel("vm", "claude-sonnet-5-5").model, "magpie-2/vm/claude-sonnet-5-5");
    delete process.env.ZEE_CONFIG_PATH;

    // Pi 侧缓存：改写后重读；损坏时按无配置处理，失败结果不缓存；删除后不再归一
    const pc = path.join(tmp, "picache.json");
    const mk = (m) => JSON.stringify({ version: 3, harnesses: { pi: { slots: { fast: { prefer: { providerInstanceId: "magpie", model: m } } } } } });
    fs.writeFileSync(pc, mk("auto/m-a"), "utf8");
    assert.equal(resolvePiProviderModel(undefined, "m-a", pc).model, "auto/m-a");
    fs.writeFileSync(pc, mk("auto/m-bbb"), "utf8");
    assert.equal(resolvePiProviderModel(undefined, "m-bbb", pc).model, "auto/m-bbb");
    fs.writeFileSync(pc, "{", "utf8");
    assert.equal(resolvePiProviderModel(undefined, "m-bbb", pc).normalized, false);
    fs.writeFileSync(pc, mk("auto/m-cccc"), "utf8");
    assert.equal(resolvePiProviderModel(undefined, "m-cccc", pc).model, "auto/m-cccc");
    fs.rmSync(pc);
    assert.equal(resolvePiProviderModel(undefined, "m-cccc", pc).normalized, false);
  } finally {
    if (prevCfg === undefined) delete process.env.ZEE_CONFIG_PATH;
    else process.env.ZEE_CONFIG_PATH = prevCfg;
    fastRmDir(tmp);
  }
});

test("HUD 渲染特征夹具：1A Todo 卡片 renderZeeHud、textWidth、clipText、deriveDelegateBudget 逐行一致", () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tests", "fixtures", "hud-render-snapshots.json"), "utf8"));
  const tagTheme = { fg: (c, t) => `<${c}>${t}</${c}>`, bold: (t) => `*${t}*` };
  assert.ok(fixture.cases.length >= 20, "夹具用例过少");
  for (const c of fixture.cases) {
    assert.deepEqual(hudLib.renderZeeHud(fixture.models[c.name], c.width, tagTheme), c.lines, `${c.name}@${c.width}`);
    for (const l of hudLib.renderZeeHud(fixture.models[c.name], c.width)) {
      assert.ok(hudLib.textWidth(l) <= Math.max(24, c.width), `${c.name}@${c.width} 行超宽: ${l}`);
    }
  }
  for (const w of fixture.widths) {
    assert.equal(hudLib.textWidth(w.text), w.width, `textWidth(${JSON.stringify(w.text)})`);
    assert.deepEqual(fixture.clipMax.map((m) => hudLib.clipText(w.text, m)), w.clip, `clipText(${JSON.stringify(w.text)})`);
  }
  for (const b of fixture.budgets) assert.deepEqual(hudLib.deriveDelegateBudget(b.input), b.output, JSON.stringify(b.input));
});

test("配置损坏行为与 cutoffRatio 一致性：子代理硬拦截、主会话单次告警不阻断、负 cutoffRatio 回退 0.7", async () => {
  const repo = fastMkdtemp("zee-pi-cfg-guard-");
  const busDir = fastMkdtemp("zee-pi-cutoff-");
  const saved = Object.fromEntries(
    ["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP"].map((k) => [k, process.env[k]]),
  );
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const appPath = path.join(repo, "src", "app.ts");
    const cfgPath = path.join(repo, ".agents", "zee.project.json");
    fs.writeFileSync(appPath, "export const x = 1;\n", "utf8");
    fs.writeFileSync(cfgPath, "{broken", "utf8");

    // 1. 子代理（worker-guard）：损坏配置下 write/edit/bash 一律硬拦截
    process.env.ZEE_WORKER = "1";
    process.env.ZEE_ROLE = "coder";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    const workerMock = createMockPi({ cwd: repo });
    zeeWorkerGuard(workerMock.pi);
    const wWrite = await workerMock.emit("tool_call", { toolName: "write", input: { path: "src/app.ts", content: "x" } });
    assert.equal(wWrite?.block, true, "子代理 write 遇到损坏配置应拦截");
    assert.match(wWrite?.reason || "", /gate:project-policy-invalid/);
    const wEdit = await workerMock.emit("tool_call", { toolName: "edit", input: { path: "src/app.ts" } });
    assert.equal(wEdit?.block, true, "子代理 edit 遇到损坏配置应拦截");
    const wBash = await workerMock.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } });
    assert.equal(wBash?.block, true, "子代理 bash 遇到损坏配置应拦截");
    assert.match(wBash?.reason || "", /zee\.project\.json/);

    // 2. 主会话（index.ts）：损坏配置下告警但不阻断，连续调用不重复刷屏，修复后再坏重新告警
    delete process.env.ZEE_WORKER;
    delete process.env.ZEE_ROLE;
    const mainMock = createMockPi({ cwd: repo });
    zeeExtension(mainMock.pi);
    const mBash1 = await mainMock.emit("tool_call", { toolName: "bash", input: { command: "echo hi" } });
    assert.equal(mBash1?.block, undefined, "主会话 bash 不应因配置损坏被阻断");
    const mWrite1 = await mainMock.emit("tool_call", { toolName: "write", input: { path: "src/app.ts", content: "x" } });
    assert.equal(mWrite1?.block, undefined, "主会话 write 不应因配置损坏被阻断");
    const cfgWarns1 = mainMock.notifications.filter((n) => n.msg.includes("[zee 配置告警]"));
    assert.equal(cfgWarns1.length, 1, "同一损坏状态只告警一次");

    // 修复配置并更新 mtime/size 后告警清零，再写坏会再次告警
    fs.writeFileSync(cfgPath, JSON.stringify({ riskPaths: ["secret/**"] }), "utf8");
    const mBashOk = await mainMock.emit("tool_call", { toolName: "bash", input: { command: "echo ok" } });
    assert.equal(mBashOk?.block, undefined);
    fs.writeFileSync(cfgPath, JSON.stringify({ riskPaths: "secret/**" }), "utf8");
    await mainMock.emit("tool_call", { toolName: "write", input: { path: "src/app.ts", content: "y" } });
    const cfgWarns2 = mainMock.notifications.filter((n) => n.msg.includes("[zee 配置告警]"));
    assert.equal(cfgWarns2.length, 2, "配置修复后再损坏应再次告警");

    // 3. Pi recordSubagentBudgetAndCutoff 与 deriveDelegateBudget 统一 cutoffRatio（负数回退 0.7，0.3 钳到 0.5）
    fs.writeFileSync(
      path.join(busDir, "state.json"),
      JSON.stringify({ mode: "standard", delegatesDispatched: 0, budget: { maxDelegates: 10, cutoffRatio: -0.2 } }),
      "utf8",
    );
    const negTick = recordSubagentBudgetAndCutoff(busDir, false, "d-neg");
    assert.equal(negTick?.cutoffAt, 7, "负 cutoffRatio 应回退 0.7");
    assert.equal(hudLib.deriveDelegateBudget({ budget: { maxDelegates: 10, cutoffRatio: -0.2 } }).cutoffAt, 7);

    fs.writeFileSync(
      path.join(busDir, "state.json"),
      JSON.stringify({ mode: "standard", delegatesDispatched: 0, budget: { maxDelegates: 10, cutoffRatio: 0.3 } }),
      "utf8",
    );
    const lowTick = recordSubagentBudgetAndCutoff(busDir, false, "d-low");
    assert.equal(lowTick?.cutoffAt, 5, "低 cutoffRatio 0.3 应钳制到 0.5");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fastRmDir(repo);
    fastRmDir(busDir);
  }
});

test("审查 r6/cfg 回归：worker-guard 嵌套 shell 沿用外层 cd、git -C、find/sort 写入、绝对路径包装器、删除 .agents 目录", async () => {
  const repo = fastMkdtemp("zee-r6-wg-");
  const saved = Object.fromEntries(["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR"].map((k) => [k, process.env[k]]));
  try {
    for (const d of [".agents", "src", "scratch"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ riskPaths: ["protected.txt"] }), "utf8");
    fs.writeFileSync(path.join(repo, "protected.txt"), "x\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "a.ts"), "x\n", "utf8");
    process.env.ZEE_WORKER = "1";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;
    const decide = async (role, toolName, command) => {
      process.env.ZEE_ROLE = role;
      const m = createMockPi({ cwd: repo });
      zeeWorkerGuard(m.pi);
      return (await m.emit("tool_call", { toolName, input: { command } }))?.block === true;
    };
    const mustBlock = [
      ["coder", "bash", "cd .agents && bash -c 'printf changed > zee.project.json'"],
      ["coder", "bash", "cd .agents; sh -c \"bash -c 'printf c > zee.project.json'\""],
      ["coder", "bash", "cd .agents && echo $(printf c > zee.project.json)"],
      ["coder", "powershell", String.raw`'changed' > .agents\zee.project.json`],
      ["coder", "bash", "/usr/bin/timeout 30 cp src/a.ts protected.txt"],
      ["coder", "bash", "git -C .agents restore zee.project.json"],
      ["coder", "bash", "find .agents -name '*.json' -delete"],
      ["coder", "bash", "find . -name protected.txt -exec rm {} +"],
      ["coder", "bash", "rm -r .agents"],
      ["coder", "bash", "mv .agents .agents-old"],
      ["coder", "powershell", "Remove-Item -Recurse .agents"],
      ["coder", "bash", "sort -o protected.txt src/a.ts"],
      ["reviewer", "bash", "find src -name '*.ts' -delete"],
      ["reviewer", "bash", "sort -o src/a.ts src/a.ts"],
      ["reviewer", "bash", "sort --output=src/a.ts src/a.ts"],
      ["reviewer", "bash", "find src -fprint src/list.txt"],
    ];
    for (const [role, tool, cmd] of mustBlock) assert.equal(await decide(role, tool, cmd), true, `${role} ${tool}: ${cmd} 必须拦截`);
    const mustAllow = [
      ["reviewer", "bash", "find src -name '*.ts'"],
      ["reviewer", "bash", "find src -name '*.ts' -exec grep -n x {} +"],
      ["reviewer", "bash", "sort src/a.ts | uniq"],
      ["coder", "bash", "cd scratch && bash -c 'printf x > out.txt'"],
      ["coder", "bash", "cp src/a.ts src/b.ts"],
      ["coder", "bash", "git -C src restore a.ts"],
      ["coder", "bash", "find scratch -name '*.tmp' -delete"],
      ["coder", "bash", "sort -o scratch/s.txt src/a.ts"],
      ["coder", "powershell", String.raw`'x' > scratch\out.txt`],
    ];
    for (const [role, tool, cmd] of mustAllow) assert.equal(await decide(role, tool, cmd), false, `${role} ${tool}: ${cmd} 应放行`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fastRmDir(repo);
  }
});

test("审查 r6 回归：zee_subagent 自动清理 worktree 时保留被 .gitignore 忽略的本地数据", async () => {
  const tmpDir = fastMkdtemp("zee-r6-wt-ignored-");
  const repo = path.join(tmpDir, "repo");
  const fakePi = path.join(tmpDir, "fake-pi.mjs");
  const saved = Object.fromEntries(["ZEE_PI_BIN", "ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP"].map((k) => [k, process.env[k]]));
  let wtPath = "";
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".gitignore"), "local-data/\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
    fs.writeFileSync(
      fakePi,
      `import fs from "node:fs";
import path from "node:path";
fs.mkdirSync(path.join(process.cwd(), "local-data"), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), "local-data", "db.sqlite"), "fixture-data", "utf8");
console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] } }));
`,
      "utf8",
    );
    process.env.ZEE_PI_BIN = fakePi;
    delete process.env.ZEE_WORKER;
    delete process.env.ZEE_ROLE;
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const res = await m.tools.get("zee_subagent").execute(
      "tc-r6-ignored",
      { task: "生成本地数据", role: "coder", worktree: { repoRoot: repo, slug: "r6-ignored", lane: "l1", baseRef: "HEAD", autoCleanup: true } },
      undefined,
      undefined,
      m.ctx,
    );
    wtPath = res.details.worktreePath;
    assert.ok(wtPath, "应创建 worktree");
    assert.equal(res.details.worktreeCleaned, false, "含被忽略本地数据的 worktree 不得自动删除");
    assert.equal(fs.readFileSync(path.join(wtPath, "local-data", "db.sqlite"), "utf8"), "fixture-data");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (wtPath) {
      try { execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" }); } catch {}
      if (fs.existsSync(path.dirname(path.dirname(wtPath)))) fastRmDir(path.dirname(path.dirname(wtPath)));
    }
    fastRmDir(tmpDir);
  }
});

test("审查 r6 复审回归：find -exec 命令自身的写入目标与 -delete 按通配符命中的受保护文件", async () => {
  const repo = fastMkdtemp("zee-r6b-find-");
  const saved = Object.fromEntries(["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR"].map((k) => [k, process.env[k]]));
  try {
    for (const d of [".agents", "src", "scratch"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ riskPaths: ["src/private.txt"] }), "utf8");
    for (const f of ["src/a.ts", "src/private.txt", "scratch/x.tmp", "scratch/y.json"]) fs.writeFileSync(path.join(repo, f), "x", "utf8");
    process.env.ZEE_WORKER = "1";
    process.env.ZEE_ROLE = "coder";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;
    const blocked = async (command) => {
      const m = createMockPi({ cwd: repo });
      zeeWorkerGuard(m.pi);
      return (await m.emit("tool_call", { toolName: "bash", input: { command } }))?.block === true;
    };
    for (const cmd of [
      "find . -exec touch .agents/zee.project.json \\;",
      "find . -exec cp src/a.ts .agents/zee.project.json \\;",
      "find . -name '*.ts' -exec touch .agents/zee.project.json \\;",
      "find . -name '*.json' -delete",
      "find src -name 'priv*' -delete",
      "find . -path './src/*' -exec rm {} +",
      "find . -iname 'PRIVATE.TXT' -delete",
      "find . -name '*.txt' -exec sh -c 'rm \"$1\"' _ {} \\;",
    ]) assert.equal(await blocked(cmd), true, `${cmd} 必须拦截`);
    for (const cmd of [
      "find scratch -name '*.json' -delete",
      "find . -name '*.tmp' -delete",
      "find src -name '*.ts' -delete",
      "find . -maxdepth 1 -name '*.tmp' -delete",
      "find . -name '*.ts' -exec grep -n x {} +",
    ]) assert.equal(await blocked(cmd), false, `${cmd} 应放行`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fastRmDir(repo);
  }
});

test("审查 r6 第三轮回归：find -execdir 相对路径、POSIX 字符类、-L 起始路径、node_modules 命中与 sort 组合短选项", async () => {
  const repo = fastMkdtemp("zee-r6c-");
  const saved = Object.fromEntries(["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR"].map((k) => [k, process.env[k]]));
  try {
    for (const d of [".agents", "src", "scratch", "node_modules"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ riskPaths: ["src/private.txt", "node_modules/vendor-private.txt"] }), "utf8");
    for (const f of ["src/a.ts", "src/private.txt", "scratch/x.tmp", "node_modules/vendor-private.txt"]) fs.writeFileSync(path.join(repo, f), "x", "utf8");
    // 子目录 cwd 的用例要靠 git 根定位仓库，否则 ../src 会被当成仓库外路径
    execFileSync("git", ["init", "-q"], { cwd: repo });
    process.env.ZEE_WORKER = "1";
    process.env.ZEE_ROLE = "coder";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;
    const blocked = async (command, cwd = repo) => {
      const m = createMockPi({ cwd });
      zeeWorkerGuard(m.pi);
      return (await m.emit("tool_call", { toolName: "bash", input: { command } }))?.block === true;
    };
    for (const [cmd, cwd] of [
      ["find . -name a.ts -execdir /usr/bin/cp a.ts private.txt \\;", repo],
      ["find . -name a.ts -okdir cp a.ts private.txt \\;", repo],
      ["find . -name '[[:lower:]]*.json' -delete", repo],
      ["find . -name '[[:alpha:]]rivate.txt' -delete", repo],
      ["find -L ../src -name private.txt -delete", path.join(repo, "scratch")],
      ["find -H -O2 ../src -name private.txt -delete", path.join(repo, "scratch")],
      ["find . -name vendor-private.txt -delete", repo],
      ["sort -so src/private.txt src/a.ts", repo],
      ["sort -rso src/private.txt src/a.ts", repo],
      ["sort -suo src/private.txt src/a.ts", repo],
    ]) assert.equal(await blocked(cmd, cwd), true, `${cmd} 必须拦截`);
    for (const [cmd, cwd] of [
      ["find . -name a.ts -execdir cp a.ts b.ts \\;", repo],
      ["find -L . -name '*.tmp' -delete", path.join(repo, "scratch")],
      ["find . -name '[[:digit:]]*.tmp' -print", repo],
      ["sort -s src/a.ts", repo],
      ["sort -k1 src/a.ts", repo],
      ["sort -so scratch/s.txt src/a.ts", repo],
    ]) assert.equal(await blocked(cmd, cwd), false, `${cmd} 应放行`);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fastRmDir(repo);
  }
});

test("审查 r6 第四轮回归：riskPaths 写整个 node_modules 目录时 find 照常进入，只读 -execdir 在大量目录下不误拦", async () => {
  const sharedSrc = await ensureShared2100SrcFixture();
  const repo = fastMkdtemp("zee-r6d-");
  const saved = Object.fromEntries(["ZEE_WORKER", "ZEE_ROLE", "ZEE_ALLOW_GATE_BOOTSTRAP", "ZEE_BUS_DIR"].map((k) => [k, process.env[k]]));
  try {
    for (const d of [".agents", "node_modules/pkg"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
    fs.symlinkSync(sharedSrc, path.join(repo, "src"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ riskPaths: ["node_modules"] }), "utf8");
    for (const f of ["node_modules/vendor-private.txt", "node_modules/pkg/index.js"]) fs.writeFileSync(path.join(repo, f), "x", "utf8");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    process.env.ZEE_WORKER = "1";
    process.env.ZEE_ROLE = "coder";
    delete process.env.ZEE_ALLOW_GATE_BOOTSTRAP;
    delete process.env.ZEE_BUS_DIR;
    const blocked = async (command) => {
      const m = createMockPi({ cwd: repo });
      zeeWorkerGuard(m.pi);
      return (await m.emit("tool_call", { toolName: "bash", input: { command } }))?.block === true;
    };
    for (const cmd of ["find . -name vendor-private.txt -delete", "find . -name index.js -delete"]) assert.equal(await blocked(cmd), true, `${cmd} 必须拦截`);
    for (const cmd of ["find src -name '*.ts' -execdir grep x {} \\;", "find src -name '*.ts' -okdir cat {} \\;"]) {
      assert.equal(await blocked(cmd), false, `${cmd} 应放行`);
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      const srcLink = path.join(repo, "src");
      if (fs.lstatSync(srcLink).isSymbolicLink()) {
        try { fs.unlinkSync(srcLink); } catch { fs.rmdirSync(srcLink); }
      }
    } catch {}
    fastRmDir(repo);
  }
});

test("Pi 执行受阻不报 completed，实际用量仍记账，已阻塞单元不再派发", async () => {
  const dir = fastMkdtemp("zee-pi-exec-");
  const repo = initFastGitRepo("zee-pi-exec-repo-");
  const previous = process.env.ZEE_PI_BIN;
  try {
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const { busDir } = JSON.parse(await runZeeTool(["init-run", repo, "pi-launch", "--conversation-id", "none"]));
    await runZeeTool(["update-state", busDir, "--status", "running", "--units", JSON.stringify([
      { id: "U", status: "in_progress", attempt: 1 },
      { id: "A", status: "pending", dependsOn: ["U"] },
      { id: "S", role: "scout", status: "pending", attempt: 1 },
      { id: "R", status: "pending" },
    ])]);
    const bin = path.join(dir, "fake-pi.mjs");
    process.env.ZEE_PI_BIN = bin;
    const tool = m.tools.get("zee_subagent");
    const invoke = (id, role, unitId) => tool.execute(id, { role, busDir, unitId, task: "检查本地执行环境" }, undefined, undefined, m.ctx);
    const executed = (events, text) => {
      const last = { type: "message_end", message: { role: "assistant", stopReason: "stop", usage: { input: 12, output: 5 }, content: [{ type: "text", text }] } };
      fs.writeFileSync(bin, "for (const item of " + JSON.stringify([...events, last]) + ") console.log(JSON.stringify(item));\n");
    };
    const failed = [
      { type: "tool_execution_start", toolName: "bash", toolCallId: "a", args: { command: "node check.mjs" } },
      { type: "tool_execution_end", toolName: "bash", toolCallId: "a", isError: true, result: { content: [{ type: "text", text: "Failed to create unified exec process: app runtime provisioning service is unavailable; refusing helper fallback" }] } },
    ];
    const state = () => JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8"));
    executed(failed, "Return: STATUS: BLOCKED | BRANCH: unknown");
    const stuck = await invoke("p1", "coder", "U");
    assert.equal(stuck.details.status, "blocked");
    assert.equal(stuck.details.stopReason, "environment_blocked");
    assert.equal(state().usage.totalTokens, 17);
    assert.equal(state().delegatesDispatched, 1);
    assert.equal(state().units[0].status, "blocked");
    assert.equal(state().units[0].blockedReason, "environment_blocked");
    assert.equal(state().units[0].environmentBlocks, 1);
    assert.equal(state().units[0].failures, 0);
    assert.equal(state().units[0].resultId, "p1");
    assert.equal(stuck.details.unitReport, "recorded");
    assert.deepEqual(state().readyParallelBatch, ["S", "R"]);
    const refused = await invoke("p2", "coder", "U");
    assert.equal(refused.details.status, "blocked");
    assert.equal(refused.details.budgetExhausted, undefined);
    assert.equal(state().delegatesDispatched, 1);
    executed([], "[MISSING] 无法读取\nReturn: VERDICT: DONE");
    const bad = await invoke("p3", "scout", "S");
    assert.equal(bad.details.status, "blocked");
    assert.equal(bad.details.receipt.ok, false);
    assert.equal(state().units[2].blockedReason, "scout_unverified");
    assert.deepEqual(state().readyParallelBatch, ["R"]);
    executed([], "缺少文件。\nReturn: VERDICT: BLOCKED");
    assert.equal((await invoke("p4", "scout", "R")).details.status, "blocked");
    assert.equal(state().units[3].blockedReason, "worker_blocked");
    assert.equal(state().allRemainingBlocked, true);
    executed([...failed, { type: "tool_execution_end", toolName: "bash", toolCallId: "b", isError: false }], "来自 README.md:1\nReturn: VERDICT: DONE");
    const green = await invoke("p5", "scout", "V");
    assert.equal(green.details.status, "completed");
    assert.equal(state().usage.totalTokens, 68);
    executed([], "ok");
    const bare = await invoke("p6", "scout", "X");
    assert.equal(bare.details.status, "blocked");
    assert.equal(bare.details.stopReason, "scout_unverified");
    const alias = await invoke("p7", "fast.history", "Y");
    assert.equal(alias.details.status, "blocked");
    assert.equal(alias.details.stopReason, "scout_unverified");
    const log = fs.readFileSync(path.join(busDir, "events.jsonl"), "utf8").trim().split(/\r?\n/).map(s => JSON.parse(s));
    const end = log.find(t => t.delegateId === "p1" && t.type === "subagent_end");
    assert.equal(end.status, "blocked");
    assert.equal(end.stopReason, "environment_blocked");
    assert.equal(end.tokens, 17);
    assert.doesNotMatch(JSON.stringify(log), /refusing helper fallback/);
  } finally {
    if (previous === undefined) delete process.env.ZEE_PI_BIN;
    else process.env.ZEE_PI_BIN = previous;
    fastRmDir(repo);
    fastRmDir(dir);
  }
});

test("Pi 真实编辑前后仅提示变更范围，重读保留原始行，切换上下文后清零", async () => {
  const repo = fastMkdtemp("zee-pi-feedback-"), file = "读取.mjs", target = path.join(repo, file);
  const oldRole = process.env.ZEE_ROLE, oldWorker = process.env.ZEE_WORKER;
  try {
    process.env.ZEE_ROLE = "coder";
    process.env.ZEE_WORKER = "1";
    const m = createMockPi({ cwd: repo, sessionId: "feedback" });
    zeeWorkerGuard(m.pi);
    fs.writeFileSync(target, "// top\n// one\n// two\n// three\n// end\n");
    const structuredContent = { path: file };
    const event = (text, offset = 2) => ({ toolName: "read", input: { path: file, offset }, content: [{ type: "text", text }], structuredContent, isError: false });
    const first = event("// one\n// two\n// three");
    assert.equal(await m.emit("tool_result", { ...first, isError: true }), undefined);
    assert.equal(await m.emit("tool_result", first), undefined);
    const repeat = await m.emit("tool_result", first);
    assert.equal(repeat?.content[0], first.content[0]);
    assert.equal(repeat.structuredContent, structuredContent);
    assert.match(repeat.content[1].text, /重复.*3/);
    const edit = { toolName: "edit", toolCallId: "p1", input: { path: file, oldText: "// two", newText: "// new" } };
    assert.equal(await m.emit("tool_call", edit), undefined);
    fs.writeFileSync(target, "// top\n// one\n// new\n// three\n// end\n");
    const wrote = await m.emit("tool_result", { ...edit, isError: false, content: [{ type: "text", text: "saved" }] });
    assert.equal(wrote.content[0].text, "saved");
    assert.match(wrote.content[1].text, /改动.*3.*offset/);
    const partial = await m.emit("tool_result", event("// one\n// new\n// three"));
    assert.match(partial.content[1].text, /重复.*2/);
    await m.emit("session_compact", {});
    assert.equal(await m.emit("tool_result", event("// one\n// new\n// three")), undefined);
  } finally {
    if (oldWorker === undefined) delete process.env.ZEE_WORKER; else process.env.ZEE_WORKER = oldWorker;
    if (oldRole === undefined) delete process.env.ZEE_ROLE; else process.env.ZEE_ROLE = oldRole;
    fastRmDir(repo);
  }
});

test("Pi 写码角色在同轮拿到快检诊断，保留已写入结果，失败写入、其他工具与只读角色不重复检查", async () => {
  const repo = fastMkdtemp("zee-pi-quick-"), file = "新文件.mjs";
  const oldRole = process.env.ZEE_ROLE, oldWorker = process.env.ZEE_WORKER;
  const msg = { type: "text", text: "Saved." }, structuredContent = { path: file };
  const evt = { toolName: "write", input: { path: file }, content: [msg], structuredContent, isError: false };
  try {
    process.env.ZEE_ROLE = "coder";
    process.env.ZEE_WORKER = "1";
    const m = createMockPi({ cwd: repo });
    zeeWorkerGuard(m.pi);
    fs.writeFileSync(path.join(repo, file), "export const a=1;\nreturn 1;");
    for (const toolName of ["edit", "write"]) {
      const result = await m.emit("tool_result", { ...evt, toolName });
      assert.equal(result.structuredContent, structuredContent);
      assert.equal(result.content[0], msg);
      assert.equal(result.isError, undefined);
      assert.match(result.content[1].text, /已保存.*新文件\.mjs:2.*Illegal return statement/);
      assert.equal(evt.content.length, 1);
    }
    assert.equal(await m.emit("tool_result", { ...evt, isError: true }), undefined);
    assert.equal(await m.emit("tool_result", { ...evt, toolName: "read" }), undefined);
    process.env.ZEE_ROLE = "scout";
    assert.equal(await m.emit("tool_result", evt), undefined);
    process.env.ZEE_ROLE = "ui";
    fs.writeFileSync(path.join(repo, file), "export const a=2;");
    assert.equal(await m.emit("tool_result", evt), undefined);
    assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), "export const a=2;");
  } finally {
    if (oldWorker === undefined) delete process.env.ZEE_WORKER; else process.env.ZEE_WORKER = oldWorker;
    if (oldRole === undefined) delete process.env.ZEE_ROLE; else process.env.ZEE_ROLE = oldRole;
    fastRmDir(repo);
  }
});

test("Pi 单元简报不依赖 worktree，长提示文件和已拼接角色卡也只带一份当前验收", async () => {
  const dir = fastMkdtemp("zee-pi-unit-");
  const repo = initFastGitRepo("zee-pi-repo-", { "README.md": "init\n" }, { branch: "pi-unit-fixture" });
  const previous = process.env.ZEE_PI_BIN;
  try {
    const m = createMockPi({ cwd: repo });
    zeeExtension(m.pi);
    const bin = path.join(dir, "fake-pi.mjs"), output = path.join(dir, "received.txt");
    fs.writeFileSync(bin, [
      'import fs from "node:fs";',
      'const file = process.argv.find(a => a.startsWith("@") && a.endsWith(".md"));',
      'const body = file ? fs.readFileSync(file.slice(1), "utf8") : process.argv.at(-1);',
      'fs.writeFileSync(' + JSON.stringify(output) + ', body);',
      'const usage = body.includes("已知零费用") ? {input:11,output:7,cost:{total:0}} : undefined;',
      'console.log(JSON.stringify({type:"message_end",message:{role:"assistant",usage,model:"observed-fixture",stopReason:"stop",content:[{type:"text",text:"Return: VERDICT: PASS"}]}}));',
    ].join("\n"));
    process.env.ZEE_PI_BIN = bin;
    const { busDir } = JSON.parse(await runZeeTool(["init-run", repo, "pi-handoff", "--conversation-id", "none"]));
    await runZeeTool(["update-state", busDir, "--units", JSON.stringify([
      { id: "B", acceptance: ["无关单元"] },
      { id: "A", title: "订单详情", acceptance: ["旧输出精确不变", "空列表输出方括号"], verifyCommand: "node verify-demo.mjs" },
    ])]);
    const tool = m.tools.get("zee_subagent");
    async function capture(id, task, unitId = "A") {
      await tool.execute(id, { role: "verifier", unitId, busDir, task, thinkingLevel: "low" }, undefined, undefined, m.ctx);
      return fs.readFileSync(output, "utf8");
    }
    const first = await capture("unit-1", "独立复测");
    const again = await capture("unit-2", first);
    const long = await capture("unit-3", "# 角色卡：Verifier\n" + "长文".repeat(1600) + "\n请核对末尾");
    for (const sent of [first, again, long]) {
      assert.equal(sent.split("空列表输出方括号").length - 1, 1);
      assert.match(sent, /旧输出精确不变/);
      assert.match(sent, /verify-demo\.mjs/);
      assert.doesNotMatch(sent, /无关单元/);
    }
    assert.match(long, /请核对末尾/);
    const missed = await capture("unit-4", "全局检查", "missing");
    assert.doesNotMatch(missed, /无关单元|空列表输出方括号/);
    const records = fs.readFileSync(path.join(busDir, "events.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line)).filter((e) => e.type === "subagent_end");
    assert.equal(records.length, 4);
    assert.deepEqual(records.map((r) => r.unitMatched), [true, true, true, false]);
    assert.equal(records[0].unitId, "A");
    assert.equal(records[0].observedModel, "observed-fixture");
    assert.equal(records[0].requestedEffort, "low");
    assert.equal(records[0].costReported, false);
    assert.deepEqual(records[0].loadedFiles, ["skills/zee/worker.md", "skills/zee/roles/verifier.md"]);
    assert.deepEqual(records[1].loadedFiles, []);
    assert.equal(records[0].promptDigest, records[1].promptDigest);
    assert.match(records[0].briefDigest, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(records), /旧输出精确不变/);

    const stale = "# 角色卡：Verifier\n## 当前执行单元约束 (A)\n- 单元目标: 旧版本\n- 用户额外要求保留\n\n任务说明";
    const refreshed = await capture("unit-5", stale);
    assert.match(refreshed, /用户额外要求保留/);
    assert.match(refreshed, /空列表输出方括号/);
    assert.doesNotMatch(refreshed, /旧版本/);
    await assert.rejects(capture("unit-6", first, "B"), /单元.*不一致/);
    await assert.rejects(capture("unit-7", first, "missing"), /单元.*不一致/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8")).delegatesDispatched, 5);
    const worktree = { repoRoot: repo, slug: "pi-handoff", lane: "B", baseRef: "HEAD", autoCleanup: true };
    const dispatch = (id, args) => tool.execute(id, { role: "verifier", busDir, worktree, ...args }, undefined, undefined, m.ctx);
    await assert.rejects(dispatch("unit-8", { task: first, unitId: "B" }), /单元.*不一致/);
    assert(!fs.existsSync(path.join(busDir, "worktrees", "b")), "错误单元在创建工作树之前就应该被拒绝");
    await dispatch("unit-9", { task: "已知零费用", unitId: "A" });
    const explicit = fs.readFileSync(output, "utf8");
    assert.match(explicit, /空列表输出方括号/);
    assert.doesNotMatch(explicit, /无关单元/);
    const last = fs.readFileSync(path.join(busDir, "events.jsonl"), "utf8").trim().split(/\r?\n/).map((s) => JSON.parse(s)).find((e) => e.type === "subagent_end" && e.delegateId === "unit-9");
    assert.equal(last.usageReported, true);
    assert.equal(last.costReported, true);
    assert.equal(last.costUsd, 0);
    assert.equal(last.tokens, 18);
    await dispatch("unit-10", { task: "兼容原先按车道选单元的用法" });
    assert.match(fs.readFileSync(output, "utf8"), /无关单元/);

    // 两个任务可以有同编号的单元。透传选模结果时不能自动绑定到另一个任务，也不能二次收费。
    const other = JSON.parse(await runZeeTool(["init-run", repo, "other-run", "--conversation-id", "none"]));
    await runZeeTool(["update-state", other.busDir, "--status", "running", "--unit-upsert", JSON.stringify({ id: "A", acceptance: ["同号另一任务"] })]);
    const usageBefore = JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8")).delegatesDispatched;
    const picked = JSON.parse(await runZeeTool(["resolve-model", "--harness", "pi", "--role", "verifier", "--bus", busDir, "--unit", "A",
      "--delegate-id", "from-cli", "--allow-standalone", "--config", path.join(dir, "absent.json")]));
    await tool.execute("unit-11", { role: "verifier", task: "核验选中任务", ...picked.resolved.subagentArgs }, undefined, undefined, m.ctx);
    const actual = fs.readFileSync(output, "utf8");
    assert.doesNotMatch(actual, /同号另一任务/);
    assert.match(actual, /空列表输出方括号/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8")).delegatesDispatched, usageBefore + 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(other.busDir, "state.json"), "utf8")).delegatesDispatched, 0);
    const trace = fs.readFileSync(path.join(busDir, "events.jsonl"), "utf8").trim().split(/\r?\n/).map((s) => JSON.parse(s));
    assert.deepEqual(trace.filter((e) => e.delegateId === "from-cli" && ["resolve_model", "subagent_end"].includes(e.type)).map((e) => e.type), ["resolve_model", "subagent_end"]);
  } finally {
    if (previous === undefined) delete process.env.ZEE_PI_BIN;
    else process.env.ZEE_PI_BIN = previous;
    fastRmDir(repo);
    fastRmDir(dir);
  }
});
