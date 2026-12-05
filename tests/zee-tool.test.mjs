import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { withFileLock } from "../skills/zee/scripts/lib/fs-atomic.mjs";
import { renderCliHudSnapshot } from "../skills/zee/scripts/lib/hud-render.mjs";
import { sanitizeSlug } from "../skills/zee/scripts/lib/repo-utils.mjs";
import { run as runZeeTool } from "../skills/zee/scripts/zee-tool.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZEE_TOOL = path.join(REPO_ROOT, "skills", "zee", "scripts", "zee-tool.mjs");
const TEST_RUNS_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-tool-runs-")));
process.env.ZEE_RUNS_ROOT = TEST_RUNS_ROOT;
const cleanupTestRunsRoot = () => {
  try { fs.rmSync(TEST_RUNS_ROOT, { recursive: true, force: true }); } catch {}
};
after(cleanupTestRunsRoot);
process.on("exit", cleanupTestRunsRoot);

// 子进程不继承宿主会话的环境变量：PI_MODEL 等会改变 resolve-model 的作者家族推断和宿主识别，用例需要时显式传入
const HOST_ENV_RE = /^(?:PI_|ANTIGRAVITY_|T3CODE_|T3_ACP_|CODEX_|CLAUDECODE$|CLAUDE_CODE$|AI_AGENT$|PLUGIN_ROOT$)/;
const TOOL_BASE_ENV = Object.fromEntries(Object.entries(process.env).filter(([key]) => !HOST_ENV_RE.test(key)));

// 子命令在测试进程内执行（run() 临时替换 process.env 与工作目录，结束后恢复），省去每次起 Node 进程的开销
async function runTool(args, { env = {}, allowFail = false, input = undefined } = {}) {
  const res = await runZeeTool(args, {
    env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT, ...env },
    stdin: input,
  });
  if (!allowFail) {
    assert.equal(res.code, 0, `zee-tool ${args.join(" ")} 失败:\nstdout=${res.stdout}\nstderr=${res.stderr}`);
  }
  return { status: res.code, stdout: res.stdout, stderr: res.stderr };
}

// 起真实子进程，用于核对 CLI 入口（退出码、stdout/stderr 落点）与进程内 run() 一致
function runToolCli(args, { env = {}, input = undefined } = {}) {
  const res = spawnSync(process.execPath, [ZEE_TOOL, ...args], {
    encoding: "utf8",
    input,
    env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT, ...env },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function initGitRepo(prefix = "zee-tool-repo-") {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "zee@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "zee"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "init\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
  return repo;
}

test("init-run / update-state / list-runs(--repo --decisions) 完整管理任务总线并去重 delegate 计数", async () => {
  const repo = initGitRepo();
  let busDir = "";
  try {
    const init = JSON.parse((await runTool(["init-run", repo, "poke-test", "--mode", "night", "--conversation-id", "c-1"])).stdout);
    assert.equal(init.ok, true);
    busDir = init.busDir;
    assert.equal(fs.existsSync(init.statePath), true);
    assert.equal(fs.existsSync(init.tsvPath), true);

    await runTool([
      "update-state",
      busDir,
      "--status",
      "running",
      "--resume-next",
      "U2",
      "--budget",
      JSON.stringify({ maxSubagents: 12 }),
      "--unit-upsert",
      JSON.stringify({ id: "U1", status: "done" }),
      "--delegate-id",
      "d-1",
    ]);
    const upd = JSON.parse((await runTool(["update-state", busDir, "--delegate-id", "d-1"])).stdout);
    assert.equal(upd.state.status, "running");
    assert.equal(upd.state.resumeNext, "U2");
    assert.equal(upd.state.delegatesDispatched, 1);
    assert.equal(upd.state.units.length, 1);

    await runTool(["log-decision", busDir, "--unit", "U1", "--phase", "bug-fix", "--decision", "ruled-out-cache", "--why", "redis miss", "--result", "rejected"]);

    const list = JSON.parse((await runTool(["list-runs", "--repo", repo, "--decisions"])).stdout);
    assert.equal(list.ok, true);
    assert.ok(list.runs.some((r) => r.slug === "poke-test"));
    assert.ok(list.decisions.some((d) => d.decision === "ruled-out-cache"));
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("worktree-create 重复覆盖含 node_modules junction 不崩溃，cleanup-worktrees 保护未合并 detached worktree", async () => {
  const repo = initGitRepo("zee-wt-");
  try {
    execFileSync("git", ["branch", "feat"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "node_modules", "demo"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "demo", "index.js"), "module.exports = 1;\n", "utf8");

    const created1 = JSON.parse((await runTool(["worktree-create", repo, "s1", "lane1", "HEAD", "--branch", "feat/lane1"])).stdout);
    assert.equal(created1.ok, true);
    assert.equal(created1.flattened, true);
    assert.equal(created1.branch, "feat-lane1");
    assert.equal(fs.existsSync(path.join(created1.worktreePath, "node_modules", "demo", "index.js")), true);

    // 同一 lane 第二次覆盖创建（Windows junction 场景）必须成功
    const created2 = JSON.parse((await runTool(["worktree-create", repo, "s1", "lane1", "HEAD", "--branch", "feat/lane1"])).stdout);
    assert.equal(created2.ok, true);
    assert.equal(created2.reusedExistingBranch, true);

    // 创建含未合并提交的 detached worktree，--prune-safe 严禁自动删除
    const det = JSON.parse((await runTool(["worktree-create", repo, "s2", "det-lane", "HEAD"])).stdout);
    fs.writeFileSync(path.join(det.worktreePath, "work.txt"), "precious\n", "utf8");
    execFileSync("git", ["-C", det.worktreePath, "add", "work.txt"]);
    execFileSync("git", ["-C", det.worktreePath, "commit", "-qm", "unmerged work"]);

    const cleaned = JSON.parse((await runTool(["cleanup-worktrees", repo, "--prune-safe"])).stdout);
    assert.equal(cleaned.ok, true);
    assert.equal(fs.existsSync(created2.worktreePath), false, "已合并 worktree 应被回收");
    assert.equal(fs.existsSync(det.worktreePath), true, "含未合并 commit 的 detached worktree 严禁被 --prune-safe 删除");
    const detInfo = cleaned.worktrees.find((w) => w.path === det.worktreePath);
    assert.equal(detInfo?.bucket, "review_unmerged_detached");

    // 手动清理测试残留 detached worktree
    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", det.worktreePath]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("cleanup-worktrees 与 worktree-create 覆盖不删除被忽略的本地数据与被配置隐藏的未跟踪文件", async () => {
  const repo = initGitRepo("zee-wt-unsaved-");
  try {
    fs.writeFileSync(path.join(repo, ".gitignore"), "local-data/\n*.sqlite\ndist/\n", "utf8");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "ignore"], { cwd: repo });
    const create = async (lane) => JSON.parse((await runTool(["worktree-create", repo, "s-unsaved", lane, "HEAD"])).stdout).worktreePath;

    // 1. 被忽略但不可再生的本地数据
    const wtData = await create("data");
    const dataFile = path.join(wtData, "local-data", "db.sqlite");
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, "precious\n", "utf8");
    // 2. 只有可再生的构建产物
    const wtDist = await create("dist");
    fs.mkdirSync(path.join(wtDist, "dist"), { recursive: true });
    fs.writeFileSync(path.join(wtDist, "dist", "bundle.js"), "built\n", "utf8");
    // 3. 被 status.showUntrackedFiles=no 隐藏的未跟踪文件
    const wtHidden = await create("hidden");
    const hiddenFile = path.join(wtHidden, "notes.txt");
    fs.writeFileSync(hiddenFile, "draft\n", "utf8");
    execFileSync("git", ["config", "status.showUntrackedFiles", "no"], { cwd: repo });

    const cleaned = JSON.parse((await runTool(["cleanup-worktrees", repo, "--prune-safe"])).stdout);
    const info = (p) => cleaned.worktrees.find((w) => w.path === p);
    assert.equal(fs.existsSync(dataFile), true, "被忽略的本地数据严禁被 --prune-safe 删除");
    assert.equal(info(wtData)?.bucket, "keep_dirty");
    assert.ok(info(wtData)?.ignoredFiles >= 1, "应报告被忽略的本地数据数量");
    assert.equal(fs.existsSync(hiddenFile), true, "被配置隐藏的未跟踪文件严禁被 --prune-safe 删除");
    assert.equal(info(wtHidden)?.bucket, "keep_dirty");
    assert.equal(fs.existsSync(wtDist), false, "只有可再生构建产物的已合并 worktree 应被回收");

    // 4. worktree-create 覆盖同一 lane 时同样拒绝
    for (const [lane, file] of [["data", dataFile], ["hidden", hiddenFile]]) {
      const res = await runTool(["worktree-create", repo, "s-unsaved", lane, "HEAD"], { allowFail: true });
      assert.notEqual(res.status, 0, `覆盖 lane ${lane} 必须被拒绝`);
      assert.match(res.stderr, /拒绝覆盖/);
      assert.equal(fs.existsSync(file), true);
    }
  } finally {
    try {
      const listed = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" });
      for (const line of listed.split(/\r?\n/)) {
        const wt = line.startsWith("worktree ") ? path.resolve(line.slice(9).trim()) : "";
        if (wt && wt.toLowerCase() !== path.resolve(repo).toLowerCase()) fs.rmSync(wt, { recursive: true, force: true });
      }
    } catch {}
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("sandbox-export 与 sandbox-clean 支持 .agents/zee.project.json、export-ignore、无 HEAD 空仓与非 Git 目录", async () => {
  const repo = initGitRepo("zee-sbx-");
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-nongit-"));
  const noHeadRepo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-nohead-"));
  try {
    // 1. 含 .agents/zee.project.json 与 .gitattributes (export-ignore) 的仓库
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");
    fs.writeFileSync(path.join(repo, ".gitattributes"), "tests/ export-ignore\n", "utf8");
    fs.writeFileSync(path.join(repo, "tests", "a.test.js"), "// keep me\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "add project json and gitattributes"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "untracked.txt"), "hello sandbox\n", "utf8");
    const exported = JSON.parse((await runTool(["sandbox-export", "--repo", repo, "--working-tree", "--prefix", "rev"])).stdout);
    assert.equal(exported.ok, true);
    assert.equal(fs.readFileSync(path.join(exported.sandboxDir, "untracked.txt"), "utf8"), "hello sandbox\n");
    assert.equal(fs.existsSync(path.join(exported.sandboxDir, "tests", "a.test.js")), true, "export-ignore 不应导致测试目录丢失");

    // 即使导出目录含 .agents/zee.project.json，带 marker 的合法沙盒也必须能被 sandbox-clean 正常清理
    const cleaned = JSON.parse((await runTool(["sandbox-clean", exported.sandboxDir])).stdout);
    assert.equal(cleaned.ok, true);
    assert.equal(fs.existsSync(exported.sandboxDir), false);

    // 拒绝清理真实仓库
    const bad = await runTool(["sandbox-clean", repo], { allowFail: true });
    assert.notEqual(bad.status, 0);

    // 2. 纯非 Git 目录 --working-tree 导出并清理
    fs.writeFileSync(path.join(nonGitDir, "hello.txt"), "zero-git\n", "utf8");
    const nonGitExp = JSON.parse((await runTool(["sandbox-export", "--repo", nonGitDir, "--working-tree", "--prefix", "probe"])).stdout);
    assert.equal(nonGitExp.ok, true);
    assert.equal(nonGitExp.nonGit, true);
    assert.equal(fs.readFileSync(path.join(nonGitExp.sandboxDir, "hello.txt"), "utf8"), "zero-git\n");
    await runTool(["sandbox-clean", nonGitExp.sandboxDir]);

    // 3. 无 HEAD 空仓已暂存文件导出不丢失
    execFileSync("git", ["init", "-q"], { cwd: noHeadRepo });
    fs.writeFileSync(path.join(noHeadRepo, "staged.ts"), "export const s = 1;\n", "utf8");
    execFileSync("git", ["add", "staged.ts"], { cwd: noHeadRepo });
    const noHeadExp = JSON.parse((await runTool(["sandbox-export", "--repo", noHeadRepo, "--working-tree", "--prefix", "probe"])).stdout);
    assert.equal(fs.readFileSync(path.join(noHeadExp.sandboxDir, "staged.ts"), "utf8"), "export const s = 1;\n");
    await runTool(["sandbox-clean", noHeadExp.sandboxDir]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(noHeadRepo, { recursive: true, force: true });
  }
});

test("gate-tamper-diff 区分纯新增测试与篡改门禁、支持中文文件名与无 HEAD 未暂存改动、不误拦 IP", async () => {
  const repo = initGitRepo("zee-tamper-");
  const noHeadRepo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-tamper-nohead-"));
  try {
    // 1. 普通 IP 字面量与纯新增测试文件不触发 requiresCountersign
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo, "server.js"), 'export const LOCAL = "127.0.0.1";\n', "utf8");
    fs.writeFileSync(path.join(repo, "tests", "new-feature.test.mjs"), "// brand new test\n", "utf8");
    const cleanOut = JSON.parse((await runTool(["gate-tamper-diff", "--repo", repo, "--working-tree"])).stdout);
    assert.equal(cleanOut.ok, true);
    assert.equal(cleanOut.requiresCountersign, false, "纯新增测试不应误报门禁篡改");
    assert.ok(cleanOut.testFilesAdded.includes("tests/new-feature.test.mjs"));
    assert.equal(cleanOut.gateFilesTouched.length, 0);

    // 先提交多种语言的测试文件，再修改它们 -> 必须全部触发 gateFilesTouched + requiresCountersign: true
    fs.mkdirSync(path.join(repo, "__tests__"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "__tests__", "ui.js"), "// jest\n", "utf8");
    fs.writeFileSync(path.join(repo, "pkg", "foo_test.go"), "package pkg\n", "utf8");
    fs.writeFileSync(path.join(repo, "test_api.py"), "def test_ok(): pass\n", "utf8");
    execFileSync("git", ["add", "tests/new-feature.test.mjs", "__tests__/ui.js", "pkg/foo_test.go", "test_api.py"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "add multi-lang tests"], { cwd: repo });

    fs.writeFileSync(path.join(repo, "tests", "new-feature.test.mjs"), "// weakened test\n", "utf8");
    fs.writeFileSync(path.join(repo, "__tests__", "ui.js"), "// weakened jest\n", "utf8");
    fs.writeFileSync(path.join(repo, "pkg", "foo_test.go"), "package pkg // weakened\n", "utf8");
    fs.writeFileSync(path.join(repo, "test_api.py"), "def test_ok(): return\n", "utf8");

    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "verify-ctl.mjs"), "// ok\n", "utf8");
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), "{}\n", "utf8");
    const fakeKey = ["sk", "1234567890abcdef123456"].join("-");
    const tsIgnoreTag = ["@", "ts-ignore"].join("");
    const asAnyTag = ["as", "any"].join(" ");
    // .md 文档中包含抑制注解示例不得误报
    fs.writeFileSync(path.join(repo, "DOC.md"), `严禁使用 \`${tsIgnoreTag}\` 与 \`${asAnyTag}\`。\n`, "utf8");
    fs.writeFileSync(
      path.join(repo, "测试文件.ts"),
      `// ${tsIgnoreTag}\nconst token = "${fakeKey}";\nconst broken = "你好\uFFFD世界";\n`,
      "utf8",
    );

    const dirtyOut = JSON.parse((await runTool(["gate-tamper-diff", "--repo", repo, "--working-tree"])).stdout);
    assert.equal(dirtyOut.requiresCountersign, true);
    assert.ok(dirtyOut.gateFilesTouched.includes("tests/new-feature.test.mjs"));
    assert.ok(dirtyOut.gateFilesTouched.includes("__tests__/ui.js"));
    assert.ok(dirtyOut.gateFilesTouched.includes("pkg/foo_test.go"));
    assert.ok(dirtyOut.gateFilesTouched.includes("test_api.py"));
    assert.ok(dirtyOut.gateFilesTouched.includes(".agents/verify-ctl.mjs"));
    assert.ok(dirtyOut.gateFilesTouched.includes(".agents/zee.project.json"));
    assert.ok(dirtyOut.suppressionsAdded.some((x) => x.pattern === tsIgnoreTag && x.file === "测试文件.ts"), "中文文件名不得出现八进制转义乱码");
    assert.equal(dirtyOut.suppressionsAdded.some((x) => x.file === "DOC.md"), false, ".md 文档不应误报抑制注解");
    assert.ok(dirtyOut.secretsAdded.some((x) => x.pattern === "api_key_prefix"));
    assert.ok(dirtyOut.encodingIssues.some((x) => x.pattern === "utf8_replacement_char"));

    // 2. 无 HEAD 空仓已暂存文件被工作区继续追加抑制注解必须检出
    execFileSync("git", ["init", "-q"], { cwd: noHeadRepo });
    fs.writeFileSync(path.join(noHeadRepo, "app.ts"), "export const a = 1;\n", "utf8");
    execFileSync("git", ["add", "app.ts"], { cwd: noHeadRepo });
    fs.appendFileSync(path.join(noHeadRepo, "app.ts"), `// ${tsIgnoreTag}\nexport const b = 2;\n`, "utf8");
    const noHeadTamper = JSON.parse((await runTool(["gate-tamper-diff", "--repo", noHeadRepo, "--working-tree"])).stdout);
    assert.equal(noHeadTamper.requiresCountersign, true);
    assert.ok(noHeadTamper.suppressionsAdded.some((x) => x.pattern === tsIgnoreTag));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(noHeadRepo, { recursive: true, force: true });
  }
});

test("resolve-model 与 doctor 支持 Schema v3、T3 思考下限钳制、冷却借调/告警、projectProfile 与非激活宿主隔离", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-cfg-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  const healthPath = path.join(tmp, "provider-health.json");
  const env = { ZEE_CONFIG_PATH: cfgPath, ZEE_PROVIDER_HEALTH_PATH: healthPath };
  try {
    const missing = await runTool(["resolve-model", "--role", "coder"], { env, allowFail: true });
    assert.notEqual(missing.status, 0);
    const standalonePi = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "coder", "--allow-standalone"], { env })).stdout);
    assert.equal(standalonePi.ok, true);
    assert.equal(standalonePi.standalone, true);
    assert.deepEqual(standalonePi.resolved.subagentArgs, {});
    assert.equal(standalonePi.resolved.effort, "medium");

    const cfgV3 = {
      version: 3,
      authorizedFallback: true,
      slots: {
        fast: {
          prefer: { family: "gemini", modelHint: "gemini-4-hydrogen", tier: "fast", effort: "low", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } } },
          backup: { family: "deepseek", modelHint: "deepseek-v4.1-flash", tier: "fast", effort: "low", bindings: { pi: { providerInstanceId: "magpie", model: "auto/deepseek-v4.1-flash" } } },
        },
        workhorse: {
          prefer: { family: "openai", modelHint: "gpt-6.2-astra", tier: "standard", effort: "medium", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } },
          backup: { family: "gemini", modelHint: "gemini-4-hydrogen", tier: "standard", effort: "medium", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } } },
        },
        adversary: {
          prefer: { family: "claude", modelHint: "claude-sonnet-5-5", tier: "pro", effort: "high", bindings: { pi: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } } },
          backup: { family: "gemini", modelHint: "gemini-4-hydrogen", tier: "standard", effort: "high", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } } },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgV3, null, 2), "utf8");

    const docOk = JSON.parse((await runTool(["doctor", "--repo", REPO_ROOT], { env })).stdout);
    assert.equal(docOk.ok, true);
    assert.equal(docOk.projectProfile.packageManager, "npm");
    assert.equal(docOk.projectProfile.detectedCmds.test, "npm test");

    // 3 槽位正常解析（fast / workhorse / adversary）
    const rScout = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "scout"], { env })).stdout);
    assert.equal(rScout.resolved.slot, "fast");
    assert.equal(rScout.resolved.binding.model, "auto/gemini-4-hydrogen");

    const rVerifier = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "verifier"], { env })).stdout);
    assert.equal(rVerifier.resolved.slot, "workhorse");
    assert.equal(rVerifier.resolved.subagentArgs.provider, "magpie");
    assert.equal(rVerifier.resolved.subagentArgs.model, "auto/gpt-6.2-astra");
    assert.equal(rVerifier.resolved.subagentArgs.thinkingLevel, "medium");

    const rRev = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer"], { env })).stdout);
    assert.equal(rRev.resolved.slot, "adversary");
    assert.equal(rRev.resolved.family, "claude");

    // --repo 指向不存在路径必须报错
    const badRepoDoc = await runTool(["doctor", "--repo", path.join(tmp, "does-not-exist")], { env, allowFail: true });
    assert.notEqual(badRepoDoc.status, 0);

    // 单槽位 prefer 冷却 -> 自动切 backup
    const future = Date.now() + 60_000;
    fs.writeFileSync(
      healthPath,
      JSON.stringify({ version: 1, models: { "magpie/auto/gpt-6.2-astra": { cooldownUntil: future, reason: "http_429" } } }),
      "utf8",
    );
    const rFallback = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "coder"], { env })).stdout);
    assert.equal(rFallback.resolved.binding.model, "auto/gemini-4-hydrogen");
    assert.ok(rFallback.resolved.cooldownFallback);

    // fast.prefer 与 fast.backup 均冷却 -> 对称借调 workhorse
    fs.writeFileSync(
      healthPath,
      JSON.stringify({
        version: 1,
        models: {
          "magpie/auto/gemini-4-hydrogen": { cooldownUntil: future, reason: "http_429" },
          "magpie/auto/deepseek-v4.1-flash": { cooldownUntil: future, reason: "http_429" },
        },
      }),
      "utf8",
    );
    const fastBorrow = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "scout"], { env })).stdout);
    assert.equal(fastBorrow.resolved.binding.model, "auto/gpt-6.2-astra");
    assert.ok(fastBorrow.resolved.cooldownFallback);

    // 模拟 prefer 与 backup 及 adversary 全员冷却 -> 返回 cooldownWarning
    fs.writeFileSync(
      healthPath,
      JSON.stringify({
        version: 1,
        models: {
          "magpie/auto/gpt-6.2-astra": { cooldownUntil: future, reason: "http_429" },
          "magpie/auto/gemini-4-hydrogen": { cooldownUntil: future, reason: "http_429" },
          "magpie/magpie-2/vm/claude-sonnet-5-5": { cooldownUntil: future, reason: "http_429" },
        },
      }),
      "utf8",
    );
    const allCooled = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "coder"], { env })).stdout);
    assert.equal(allCooled.resolved.cooldownWarning?.allCooledDown, true);
    await runTool(["provider-health", "--clear"], { env });

    cfgV3.slots.adversary.prefer.family = "openai";
    fs.writeFileSync(cfgPath, JSON.stringify(cfgV3, null, 2), "utf8");
    const docBad = await runTool(["doctor", "--harness", "pi"], { env, allowFail: true });
    assert.notEqual(docBad.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("多宿主严格隔离、T3 options medium 下限钳制与 AGY 代际锁", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-multi-harness-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  const cleanHarnessEnv = {
    ZEE_CONFIG_PATH: cfgPath,
    PI_CODING_AGENT: "",
    AI_AGENT: "",
    T3CODE_THREAD_ID: "",
    T3_ACP_MCP_ENDPOINT: "",
    T3_ACP_MCP_NODE: "",
    ANTIGRAVITY_AGENT: "",
    ANTIGRAVITY_CLI: "",
    CLAUDECODE: "",
    CLAUDE_CODE: "",
    CODEX_THREAD_ID: "",
    CODEX_SANDBOX: "",
    PLUGIN_ROOT: "",
  };

  try {
    // 1. 宿主环境变量检测优先级（PI / T3+AGY / AGY）
    const piDocEnv = JSON.parse((await runTool(["doctor"], { env: { ...cleanHarnessEnv, PI_CODING_AGENT: "true" } })).stdout);
    assert.equal(piDocEnv.activeHarness, "pi");

    const t3DocEnv = JSON.parse(
      (await runTool(["doctor"], { env: { ...cleanHarnessEnv, T3CODE_THREAD_ID: "th-1", ANTIGRAVITY_AGENT: "1" } })).stdout,
    );
    assert.equal(t3DocEnv.activeHarness, "t3");
    assert.equal(t3DocEnv.runtimeProvider, "antigravity");

    const agyDocEnv = JSON.parse((await runTool(["doctor"], { env: { ...cleanHarnessEnv, ANTIGRAVITY_AGENT: "1" } })).stdout);
    assert.equal(agyDocEnv.activeHarness, "antigravity");

    // 2. legacy Pi-only slots 不得串读进 t3 / agy
    const legacyPiOnly = {
      version: 3,
      authorizedFallback: true,
      slots: {
        fast: { prefer: { family: "deepseek", bindings: { pi: { providerInstanceId: "magpie", model: "auto/deepseek-v4.1-flash" } } } },
        workhorse: { prefer: { family: "openai", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } } },
        adversary: { prefer: { family: "gemini", modelHint: "gemini-4-hydrogen", tier: "pro", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen" } } } },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(legacyPiOnly, null, 2), "utf8");

    const t3Blocked = await runTool(["resolve-model", "--harness", "t3", "--role", "coder"], { env: cleanHarnessEnv, allowFail: true });
    assert.notEqual(t3Blocked.status, 0);
    assert.doesNotMatch(t3Blocked.stdout + t3Blocked.stderr, /magpie/);

    const t3Standalone = JSON.parse(
      (await runTool(["resolve-model", "--harness", "t3", "--role", "coder", "--allow-standalone"], { env: cleanHarnessEnv })).stdout,
    );
    assert.equal(t3Standalone.ok, true);
    assert.equal(t3Standalone.standalone, true);

    const agyStandalone = JSON.parse(
      (await runTool(["resolve-model", "--harness", "agy", "--role", "reviewer", "--allow-standalone"], { env: cleanHarnessEnv })).stdout,
    );
    assert.equal(agyStandalone.ok, true);
    assert.equal(agyStandalone.resolved.model, "inherit");

    const docT3Legacy = JSON.parse((await runTool(["doctor", "--harness", "t3"], { env: cleanHarnessEnv })).stdout);
    assert.equal(docT3Legacy.ok, true);
    assert.equal(docT3Legacy.activeHarnessConfigured, false);
    assert.ok(docT3Legacy.warnings.some((w) => /t3/.test(w)));

    // 3. harnesses.pi / harnesses.t3 / harnesses.agy 共存互不串台
    const multiCfg = {
      version: 3,
      authorizedFallback: true,
      harnesses: {
        pi: {
          slots: {
            // 故意让 pi 坏掉，验证查 t3 时不被 pi 连坐
            fast: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
            workhorse: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
            adversary: { prefer: { family: "openai", providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } },
          },
        },
        t3: {
          slots: {
            fast: {
              prefer: { family: "gemini", effort: "low", providerInstanceId: "antigravity", model: "gemini-4-hydrogen", options: { thought_level: "low" } },
            },
            workhorse: {
              prefer: { family: "gemini", effort: "high", providerInstanceId: "antigravity", model: "gemini-4-neon", options: { thought_level: "high" } },
            },
            adversary: {
              prefer: { family: "openai", effort: "medium", providerInstanceId: "codex", model: "gpt-6.2-astra", options: { reasoningEffort: "medium" } },
            },
          },
        },
        agy: {
          singleFamily: true,
          slots: {
            fast: { prefer: { family: "gemini", effort: "low", tier: "lite", model: "flash_lite", swarmModel: "gemini-4-hydrogen-medium" } },
            workhorse: { prefer: { family: "gemini", effort: "xhigh", model: "gemini-4-carbon" } },
            adversary: { prefer: { family: "gemini", effort: "medium", model: "inherit", swarmModel: "gemini-4-carbon-medium" } },
          },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(multiCfg, null, 2), "utf8");

    // 查 t3 不应因非激活宿主 pi 同家族配置而报错
    const t3Doc = JSON.parse((await runTool(["doctor", "--harness", "t3"], { env: cleanHarnessEnv })).stdout);
    assert.equal(t3Doc.ok, true);
    assert.ok(t3Doc.warnings.some((w) => /\[非当前宿主\]/.test(w)));

    const t3Rev = JSON.parse((await runTool(["resolve-model", "--harness", "t3", "--role", "reviewer"], { env: cleanHarnessEnv })).stdout);
    assert.equal(t3Rev.resolved.harness, "t3");
    assert.equal(t3Rev.resolved.surface, "delegate_task");
    assert.equal(t3Rev.resolved.family, "openai");
    assert.deepEqual(t3Rev.resolved.delegateTarget, {
      providerInstanceId: "codex",
      model: "gpt-6.2-astra",
      options: { reasoningEffort: "medium" },
    });

    // T3 options.thought_level=low 必须被强制提升至 medium
    const t3Fast = JSON.parse((await runTool(["resolve-model", "--harness", "t3", "--role", "scout"], { env: cleanHarnessEnv })).stdout);
    assert.equal(t3Fast.resolved.effort, "medium");
    assert.equal(t3Fast.resolved.delegateTarget.options.thought_level, "medium");

    // AGY invoke_subagent 即使旧配置写了 tier=lite/flash_lite 也一律返回 inherit
    const agyFast = JSON.parse((await runTool(["resolve-model", "--harness", "agy", "--role", "scout"], { env: cleanHarnessEnv })).stdout);
    assert.equal(agyFast.resolved.harness, "antigravity");
    assert.equal(agyFast.resolved.model, "inherit");

    const agySwarmRev = JSON.parse(
      (await runTool(["resolve-model", "--harness", "agy", "--surface", "swarm", "--role", "reviewer"], { env: cleanHarnessEnv })).stdout,
    );
    assert.equal(agySwarmRev.resolved.model, "gemini-4-carbon-medium");

    // AGY swarm 下 carbon 最高钳制到 high
    const agyCarbonSwarm = JSON.parse(
      (await runTool(["resolve-model", "--harness", "agy", "--surface", "swarm", "--role", "coder"], { env: cleanHarnessEnv })).stdout,
    );
    assert.equal(agyCarbonSwarm.resolved.model, "gemini-4-carbon-high");

    const agyDocPass = JSON.parse((await runTool(["doctor", "--harness", "agy"], { env: cleanHarnessEnv })).stdout);
    assert.equal(agyDocPass.ok, true);
    assert.equal(agyDocPass.activeHarnessConfigured, true);
    assert.ok(agyDocPass.warnings.some((w) => /singleFamily/.test(w)));

    const piCoder = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "coder"], { env: cleanHarnessEnv })).stdout);
    assert.deepEqual(piCoder.resolved.subagentArgs, {
      provider: "magpie",
      model: "auto/gpt-6.2-astra",
      thinkingLevel: "medium",
    });

    // t3 未开启 singleFamily 且同家族 -> doctor 报错
    multiCfg.harnesses.t3.slots.adversary.prefer = { family: "gemini", effort: "medium", providerInstanceId: "antigravity", model: "gemini-4-carbon" };
    fs.writeFileSync(cfgPath, JSON.stringify(multiCfg, null, 2), "utf8");
    const t3BadDoc = await runTool(["doctor", "--harness", "t3"], { env: cleanHarnessEnv, allowFail: true });
    assert.notEqual(t3BadDoc.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("recommend-models 剥离 ANSI/警告行、对齐能力梯队与预算阶梯、支持 T3 capabilities/inherit-parent 与主流公开模型", async () => {
  const noisyCatalog = [
    "\x1b[33mWarning: deprecated flag\x1b[0m",
    "\x1b[1mprovider  model                                   context  max-out  thinking  images\x1b[0m",
    "magpie    auto/deepseek-v4.1-flash                1M       128K     yes       yes   ",
    "magpie    auto/gemini-4-hydrogen                  1.0M     65.5K    yes       yes   ",
    "magpie    auto/gpt-6.1-sol                        500K     128K     yes       yes   ",
    "magpie    auto/gpt-6.2-astra                      272K     128K     yes       yes   ",
    "magpie    magpie-2/agy-cli/gemini-4-hydrogen      1.0M     65.5K    yes       yes   ",
    "magpie    magpie-2/codex/gpt-6.1-sol              500K     128K     yes       yes   ",
    "magpie    magpie-2/codex/gpt-6.2-astra            272K     128K     yes       yes   ",
    "magpie    magpie-2/vm/claude-sonnet-5-5           1M       128K     yes       yes   ",
    "magpie    magpie-2/workbuddy/deepseek-v4.1-flash  1M       128K     yes       yes   ",
  ].join("\n");

  // 1. Pi 9 模型含 ANSI/警告行实测目录 (--budget medium)：零 deepseek，去重优先 auto/*
  const piMed = JSON.parse((await runTool(["recommend-models", "--harness", "pi", "--budget", "medium"], { input: noisyCatalog })).stdout);
  assert.equal(piMed.ok, true);
  const piSlots = piMed.harnessConfig.slots;
  assert.doesNotMatch(JSON.stringify(piSlots), /Warning|deprecated|"model":"model"|deepseek/i);
  assert.equal(piSlots.workhorse.prefer.model, "auto/gpt-6.2-astra");
  assert.equal(piSlots.workhorse.prefer.effort, "high");
  assert.equal(piSlots.workhorse.backup.model, "magpie-2/vm/claude-sonnet-5-5");
  assert.equal(piSlots.adversary.prefer.model, "magpie-2/vm/claude-sonnet-5-5");
  assert.equal(piSlots.adversary.backup.model, "auto/gemini-4-hydrogen");
  assert.equal(piSlots.fast.prefer.model, "auto/gemini-4-hydrogen");
  assert.equal(piSlots.fast.prefer.effort, "medium");
  assert.equal(piSlots.fast.backup.model, "auto/gpt-6.1-sol");
  assert.equal(piSlots.fast.backup.effort, "medium");
  assert.ok(piMed.optInModels.some((m) => /deepseek-v4\.1-flash/.test(m.model)));
  assert.ok(piMed.skippedDuplicates.length >= 4);

  // 2. --budget large (xhigh/xhigh/high + carbon 钳制到 high) 与 --budget small (全 medium，无 low)
  const carbonCatalog = JSON.stringify([
    { providerInstanceId: "t3", model: "gemini-4-carbon" },
    { providerInstanceId: "codex", model: "gpt-6.2-astra" },
    { providerInstanceId: "t3", model: "gemini-4-hydrogen" },
  ]);
  const largeRes = JSON.parse((await runTool(["recommend-models", "--harness", "pi", "--budget", "large"], { input: carbonCatalog })).stdout);
  assert.equal(largeRes.harnessConfig.slots.workhorse.prefer.effort, "xhigh");
  assert.equal(largeRes.harnessConfig.slots.adversary.prefer.effort, "high");
  assert.equal(largeRes.harnessConfig.slots.fast.prefer.effort, "high");

  const smallRes = JSON.parse((await runTool(["recommend-models", "--harness", "pi", "--budget", "small"], { input: noisyCatalog })).stdout);
  assert.equal(smallRes.harnessConfig.slots.workhorse.prefer.effort, "medium");
  assert.equal(smallRes.harnessConfig.slots.adversary.prefer.effort, "medium");
  assert.equal(smallRes.harnessConfig.slots.fast.prefer.effort, "medium");

  // 3. T3 orchestrator_capabilities JSON：排除 disabled / pi / gemini-pro-orchestrator / deepseek / gemini-3.8-flash
  const t3Caps = JSON.stringify({
    inheritedProviderInstanceId: "antigravity",
    providers: [
      {
        providerInstanceId: "antigravity",
        driverKind: "antigravity",
        canRunChildTask: true,
        models: [
          { id: "gemini-4-neon", options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }] },
          { id: "gemini-4-hydrogen", options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }] },
          { id: "gemini-pro-orchestrator-neon", options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"] }] },
          { id: "gemini-3.8-flash", options: [{ id: "thought_level", values: ["low", "medium", "high"] }] },
        ],
      },
      {
        providerInstanceId: "codex",
        driverKind: "codex",
        canRunChildTask: true,
        models: [
          { id: "gpt-6.2-astra", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }] },
          { id: "gpt-6.2-sol", options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }] },
          { id: "auto/deepseek-v4.1-flash", options: [{ id: "reasoningEffort", values: ["none", "low", "high", "max"] }] },
        ],
      },
      {
        providerInstanceId: "pi",
        driverKind: "pi",
        canRunChildTask: true,
        models: [{ id: "magpie/auto/gpt-6.2-astra" }],
      },
      {
        providerInstanceId: "claudeAgent",
        driverKind: "claudeAgent",
        canRunChildTask: false,
        models: [{ id: "claude-opus-5-5" }],
      },
    ],
  });
  const t3Med = JSON.parse((await runTool(["recommend-models", "--harness", "t3", "--budget", "medium"], { input: t3Caps })).stdout);
  const t3Slots = t3Med.harnessConfig.slots;
  assert.equal(t3Slots.workhorse.prefer.providerInstanceId, "antigravity");
  assert.equal(t3Slots.workhorse.prefer.model, "gemini-4-neon");
  assert.deepEqual(t3Slots.workhorse.prefer.options, { thought_level: "high" });
  assert.equal(t3Slots.adversary.prefer.providerInstanceId, "codex");
  assert.equal(t3Slots.adversary.prefer.model, "gpt-6.2-astra");
  assert.deepEqual(t3Slots.adversary.prefer.options, { reasoningEffort: "high" });
  assert.equal(t3Slots.fast.prefer.providerInstanceId, "antigravity");
  assert.equal(t3Slots.fast.prefer.model, "gemini-4-hydrogen");
  assert.deepEqual(t3Slots.fast.prefer.options, { thought_level: "medium" });
  assert.doesNotMatch(JSON.stringify(t3Slots), /deepseek|gemini-3\.8|orchestrator|"providerInstanceId":"pi"/i);

  // 4. 仅剩 optInOnly 模型时自动兜底放行并标记 fallbackToOptIn
  const optInOnlyInput = JSON.stringify([{ providerInstanceId: "magpie", model: "auto/deepseek-v4.1-flash" }]);
  const optRes = JSON.parse((await runTool(["recommend-models", "--harness", "pi", "--budget", "medium"], { input: optInOnlyInput })).stdout);
  assert.equal(optRes.fallbackToOptIn, true);
  assert.equal(optRes.harnessConfig.slots.workhorse.prefer.model, "auto/deepseek-v4.1-flash");

  // 5. AGY 输入带 -high/-medium 后缀时不生成双后缀
  const agyRes = JSON.parse(
    (await runTool(["recommend-models", "--harness", "agy", "--budget", "medium"], {
      input: JSON.stringify(["gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-hydrogen-high", "gemini-4-carbon-high"]),
    })).stdout,
  );
  assert.equal(agyRes.harnessConfig.slots.workhorse.prefer.swarmModel, "gemini-4-neon-high");
  assert.equal(agyRes.harnessConfig.slots.fast.prefer.swarmModel, "gemini-4-hydrogen-medium");
  assert.doesNotMatch(JSON.stringify(agyRes.harnessConfig.slots), /-(?:high|medium|xhigh)-(?:high|medium|xhigh)/);

  // 6. 主流公开模型（gemini-2.5-pro 不被踢进 optInOnly）
  const publicRes = JSON.parse(
    (await runTool(["recommend-models", "--harness", "codex", "--budget", "medium"], {
      input: JSON.stringify(["claude-opus-4-6", "gpt-5-codex", "gemini-2.5-pro", "o3"]),
    })).stdout,
  );
  assert.equal(publicRes.optInModels.length, 0);
  assert.equal(publicRes.harnessConfig.slots.workhorse.prefer.family, "claude");
  assert.equal(publicRes.harnessConfig.slots.adversary.prefer.family, "openai");

  // 7. inherit-parent / auto 别名兼容 doctor 与跨宿主 resolve-model
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-inherit-alias-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { model: "inherit-parent", effort: "low" } },
              workhorse: { prefer: { model: "inherit-parent", effort: "high" } },
              adversary: { prefer: { model: "auto", effort: "high" } },
            },
          },
          t3: {
            slots: {
              fast: { prefer: { model: "inherit-parent", effort: "low" } },
              workhorse: { prefer: { model: "inherit-parent", effort: "high" } },
              adversary: { prefer: { model: "inherit-parent", effort: "high" } },
            },
          },
          agy: {
            singleFamily: true,
            slots: {
              fast: { prefer: { model: "inherit-parent", effort: "low" } },
              workhorse: { prefer: { model: "inherit-parent", effort: "high" } },
              adversary: { prefer: { model: "inherit-parent", effort: "high" } },
            },
          },
        },
      }),
      "utf8",
    );
    const doc = JSON.parse((await runTool(["doctor", "--harness", "pi"], { env: { ZEE_CONFIG_PATH: cfgPath } })).stdout);
    assert.equal(doc.ok, true);
    assert.ok(doc.warnings.some((w) => /父模型别名/.test(w)));
    assert.ok(doc.warnings.some((w) => /最低思考档位/.test(w)));

    const piFastRes = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "scout"], { env: { ZEE_CONFIG_PATH: cfgPath } })).stdout);
    assert.equal(piFastRes.resolved.inheritParent, true);
    assert.deepEqual(piFastRes.resolved.subagentArgs, { thinkingLevel: "medium" });

    const piRes = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "coder"], { env: { ZEE_CONFIG_PATH: cfgPath } })).stdout);
    assert.equal(piRes.resolved.inheritParent, true);
    assert.deepEqual(piRes.resolved.subagentArgs, { thinkingLevel: "high" });

    const t3Res = JSON.parse((await runTool(["resolve-model", "--harness", "t3", "--role", "coder"], { env: { ZEE_CONFIG_PATH: cfgPath } })).stdout);
    assert.equal(t3Res.resolved.inheritParent, true);
    assert.equal(t3Res.resolved.delegateTarget, null);

    const agyInheritRes = JSON.parse((await runTool(["resolve-model", "--harness", "agy", "--role", "coder"], { env: { ZEE_CONFIG_PATH: cfgPath } })).stdout);
    assert.equal(agyInheritRes.resolved.inheritParent, true);
    assert.equal(agyInheritRes.resolved.model, "inherit");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("withFileLock 不回收持有者进程仍存活的锁，持有者退出后立即回收", async () => {
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-lock-live-"));
  const target = path.join(lockDir, "state.json");
  const lockPath = `${target}.lock`;
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  const writeLock = (data) => fs.writeFileSync(lockPath, JSON.stringify(data) + "\n", "utf8");
  try {
    // 1. 持有者存活、锁已超过 staleMs：不得抢锁
    writeLock({ pid: holder.pid, ts: Date.now() - 60_000, token: "holder" });
    assert.throws(() => withFileLock(target, () => "stolen", { timeoutMs: 300, staleMs: 1000 }), /获取文件锁超时/);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).token, "holder", "存活持有者的锁不得被回收");
    // 2. 持有者存活但锁年龄远超上限（疑似 PID 被系统复用）：回收
    writeLock({ pid: holder.pid, ts: Date.now() - 3_600_000, token: "holder" });
    assert.equal(withFileLock(target, () => "reused", { timeoutMs: 300, staleMs: 1000 }), "reused");
    // 3. 持有者已退出：立即回收
    writeLock({ pid: holder.pid, ts: Date.now(), token: "holder" });
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    holder.kill();
    await exited;
    assert.equal(withFileLock(target, () => "dead", { timeoutMs: 1000, staleMs: 60_000 }), "dead");
    // 4. 旧格式锁（没有 pid）：仍按 staleMs 回收
    writeLock({ ts: Date.now() - 5000 });
    assert.equal(withFileLock(target, () => "legacy", { timeoutMs: 300, staleMs: 1000 }), "legacy");
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    holder.kill();
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test("v5.2.0 基础设施加固：sanitizeSlug、UUID 锁防误删、update-state 锁不泄漏、init-run --ensure-git 与 finding 园艺队列", async () => {
  // 1. sanitizeSlug 防路径穿越、纯中文碰撞、尾点与 Windows 保留字
  assert.notEqual(sanitizeSlug(".."), "..");
  assert.notEqual(sanitizeSlug("."), ".");
  assert.notEqual(sanitizeSlug("用户登录"), sanitizeSlug("支付模块"));
  assert.equal(sanitizeSlug("foo.").endsWith("."), false);
  assert.notEqual(sanitizeSlug("con"), "con");

  // 2. withFileLock owner token 防误删他人活锁 + 拒绝 async 回调
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-lock-owner-"));
  const target = path.join(lockDir, "state.json");
  try {
    assert.throws(() => withFileLock(target, async () => "bad"), /仅支持同步回调/);
    let bLockSurvived = false;
    withFileLock(target, () => {
      // 模拟锁已被进程 B 回收并替换为新 token
      fs.writeFileSync(`${target}.lock`, JSON.stringify({ pid: process.pid, ts: Date.now(), token: "owner-B" }) + "\n", "utf8");
    });
    bLockSurvived = fs.existsSync(`${target}.lock`) && JSON.parse(fs.readFileSync(`${target}.lock`, "utf8")).token === "owner-B";
    assert.equal(bLockSurvived, true, "A 的 finally 严禁删除已被 B 持有的新锁");
    fs.rmSync(`${target}.lock`, { force: true });
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }

  // 3. init-run --ensure-git 空目录自举 + update-state 非法 JSON 不泄漏锁 + finding 园艺队列聚类/关单
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v52-auto-"));
  let busDir = "";
  try {
    const init = JSON.parse((await runTool(["init-run", emptyDir, "bootstrap-app", "--ensure-git"])).stdout);
    busDir = init.busDir;
    assert.equal(init.gitBootstrap?.initializedGit, true);
    assert.equal(init.gitBootstrap?.createdBaselineCommit, true);

    // 无 HEAD 仓库存在已暂存文件时，init-run --ensure-git 创建纯空基线提交且完整保留用户暂存区
    const stagedNoHead = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v53-staged-"));
    let stagedBusDir = "";
    try {
      execFileSync("git", ["init", "-q"], { cwd: stagedNoHead });
      fs.writeFileSync(path.join(stagedNoHead, "staged-user.ts"), "export const keep = 1;\n", "utf8");
      execFileSync("git", ["add", "staged-user.ts"], { cwd: stagedNoHead });
      const stagedInit = JSON.parse((await runTool(["init-run", stagedNoHead, "keep-index", "--ensure-git"])).stdout);
      stagedBusDir = stagedInit.busDir;
      assert.equal(stagedInit.gitBootstrap?.createdBaselineCommit, true);
      const headFiles = execFileSync("git", ["-C", stagedNoHead, "ls-tree", "-r", "--name-only", "HEAD"], { encoding: "utf8" }).trim();
      assert.equal(headFiles, "", "空基线提交不得吞掉用户暂存区文件");
      const cachedFiles = execFileSync("git", ["-C", stagedNoHead, "diff", "--cached", "--name-only"], { encoding: "utf8" }).trim();
      assert.equal(cachedFiles, "staged-user.ts", "用户已暂存文件须完整保留在 index 中");
    } finally {
      if (stagedBusDir) fs.rmSync(path.dirname(stagedBusDir), { recursive: true, force: true });
      fs.rmSync(stagedNoHead, { recursive: true, force: true });
    }

    const badUpd = await runTool(["update-state", busDir, "--budget", "[]"], { allowFail: true });
    assert.notEqual(badUpd.status, 0);
    assert.equal(fs.existsSync(path.join(busDir, "state.json.lock")), false, "非法参数退出不得遗留 state.json.lock");

    // 园艺队列：累计 3 次标 systemic: true，resolve 后关闭
    for (let i = 1; i <= 3; i++) {
      await runTool(["finding", "add", "--repo", emptyDir, "--pattern", "missing-seam", "--summary", `occ ${i}`, "--file", `src/a${i}.ts`]);
    }
    const listed = JSON.parse((await runTool(["finding", "list", "--repo", emptyDir])).stdout);
    assert.equal(listed.systemicCount, 1);
    assert.equal(listed.clusters[0].pattern, "missing-seam");
    assert.equal(listed.clusters[0].systemic, true);
    assert.equal(listed.clusters[0].openCount, 3);

    await runTool(["finding", "resolve", "--repo", emptyDir, "--pattern", "missing-seam", "--note", "added lint rule"]);
    const afterResolve = JSON.parse((await runTool(["finding", "list", "--repo", emptyDir])).stdout);
    assert.equal(afterResolve.openClusters, 0);
    const withResolved = JSON.parse((await runTool(["finding", "list", "--repo", emptyDir, "--include-resolved"])).stdout);
    assert.equal(withResolved.clusters[0].lastNote, "added lint rule");
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("update-state 6 并发无锁冲突、hasChildRefs、过期锁 TTL、T3 跨家族冷却切备与 TSV 防公式注入", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v52-conc-"));
  const repo = path.join(tmpDir, "repo");
  const noHeadRepo = path.join(tmpDir, "nohead-repo");
  const healthPath = path.join(tmpDir, "provider-health.json");
  const cfgPath = path.join(tmpDir, "zee-config.json");
  let busDir = "";
  try {
    // 0. 无 HEAD commit 空仓 -> doctor 给出基线警告
    fs.mkdirSync(noHeadRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: noHeadRepo });
    const emptyDoc = JSON.parse((await runTool(["doctor", "--repo", noHeadRepo])).stdout);
    assert.equal(emptyDoc.repoStatus.hasHeadCommit, false);
    assert.ok(emptyDoc.warnings.some((w) => /HEAD|基线/.test(w)));

    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "index.js"), "export const x = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    const init = JSON.parse((await runTool(["init-run", repo, "conc-cli"])).stdout);
    busDir = init.busDir;

    // 1. --units-file / stdin + 多 --unit-upsert / --units / --decision
    const unitsFile = path.join(tmpDir, "units.json");
    fs.writeFileSync(unitsFile, JSON.stringify([{ id: "U1", status: "pending" }, { id: "U2", status: "done" }]), "utf8");
    await runTool(["update-state", busDir, "--units-file", unitsFile]);
    const stdinRes = spawnSync(process.execPath, [ZEE_TOOL, "update-state", busDir, "--units-file", "-"], {
      input: JSON.stringify([{ id: "U3", status: "pending" }]),
      encoding: "utf8",
      env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT },
    });
    assert.equal(stdinRes.status, 0, stdinRes.stderr);
    await runTool([
      "update-state",
      busDir,
      "--unit-upsert",
      JSON.stringify({ id: "M1", status: "pending" }),
      "--unit-upsert",
      JSON.stringify({ id: "M2", status: "done" }),
      "--decision",
      JSON.stringify({ unit: "M2", phase: "execute", decision: "batch\tcheck", why: "line1\nline2", evidence: "ok", result: "pass" }),
    ]);

    fs.writeFileSync(path.join(busDir, "state.json.tmp.999999.1000"), "{\"stale\":true}\n", "utf8");
    const spawnAsync = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [ZEE_TOOL, ...args], { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit=${code}: ${stderr}`))));
      });

    await Promise.all(
      ["C1", "C2", "C3", "C4", "C5", "C6"].map((id) =>
        spawnAsync(["update-state", busDir, "--unit-upsert", JSON.stringify({ id, status: "done" })]),
      ),
    );

    const state = JSON.parse(fs.readFileSync(path.join(busDir, "state.json"), "utf8"));
    const ids = new Set(state.units.map((u) => u.id));
    for (const id of ["U1", "U2", "U3", "M1", "M2", "C1", "C2", "C3", "C4", "C5", "C6"]) {
      assert.equal(ids.has(id), true, `并发更新后应保留 unit ${id}`);
    }
    const dirEntries = fs.readdirSync(busDir);
    assert.equal(dirEntries.some((n) => n.includes(".tmp.") || n.endsWith(".lock")), false);

    // 2. log-decision 防公式注入、ANSI 剥离与保留 "-"
    await runTool([
      "log-decision",
      busDir,
      "--unit",
      "U1",
      "--phase",
      "start",
      "--decision",
      "=SUM(A1:A2)\x1b[31mred\x1b[0m",
      "--why",
      "+cmd",
      "--result",
      "@ok",
    ]);
    const tsvRows = fs.readFileSync(path.join(busDir, "decisions.tsv"), "utf8").trim().split(/\r?\n/);
    assert.match(tsvRows[1], /batch check/);
    const cols = tsvRows.at(-1).split("\t");
    assert.equal(cols[3], "'=SUM(A1:A2)red");
    assert.equal(cols[4], "'+cmd");
    assert.equal(cols[5], "-", "空字段默认占位符 '-' 不应被误转义为 \"'-\"");
    assert.equal(cols[6], "'@ok");

    // 3. worktree-create hasChildRefs：已有 feat/u1 时建 --branch feat 自动扁平为 feat-wt
    execFileSync("git", ["branch", "feat/u1"], { cwd: repo });
    const wtCreated = JSON.parse((await runTool(["worktree-create", repo, "v510-cli", "lane1", "HEAD", "--branch", "feat"])).stdout);
    assert.equal(wtCreated.branch, "feat-wt");
    assert.equal(wtCreated.flattened, true);

    // 4. cleanup-worktrees 识别超过 TTL 的陈旧 .zee-lock.json（即使 PID 仍存活）
    fs.writeFileSync(
      `${wtCreated.worktreePath}.zee-lock.json`,
      JSON.stringify({ pid: process.pid, role: "coder", createdAt: new Date(Date.now() - 20 * 60 * 60 * 1000).toISOString() }),
      "utf8",
    );
    const cleaned = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "cleanup-worktrees", repo, "--prune-safe"], {
        encoding: "utf8",
        env: { ...process.env, ZEE_WORKTREE_LOCK_TTL_MS: String(60 * 60 * 1000) },
      }),
    );
    assert.equal(cleaned.prunedCount, 1, "超过 TTL 的过期锁不应阻止 worktree 清理");

    // 5. provider-health --record（双传 --provider 去重）+ T3 resolve-model 冷却切备与 judge 跨家族校验
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          t3: {
            slots: {
              fast: { prefer: { providerInstanceId: "antigravity", model: "gemini-4-hydrogen", family: "gemini", effort: "medium" } },
              workhorse: {
                prefer: { providerInstanceId: "codex", model: "gpt-6.2-astra", family: "openai", effort: "high" },
                backup: { providerInstanceId: "antigravity", model: "gemini-4-neon", family: "gemini", effort: "high" },
              },
              adversary: {
                prefer: { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", family: "claude", effort: "high" },
                backup: { providerInstanceId: "codex", model: "gpt-6.2-astra", family: "openai", effort: "high" },
              },
            },
          },
        },
      }),
      "utf8",
    );
    const recOut = JSON.parse(
      execFileSync(
        process.execPath,
        [ZEE_TOOL, "provider-health", "--record", "codex/gpt-6.2-astra", "--provider", "codex", "--kind", "rate_limit", "--reason", "429 quota"],
        { encoding: "utf8", env: { ...process.env, ZEE_PROVIDER_HEALTH_PATH: healthPath } },
      ),
    );
    assert.equal(recOut.ok, true);
    assert.equal(recOut.recorded.key, "codex/gpt-6.2-astra", "同时传 --record codex/... 与 --provider codex 不应拼成双前缀");

    const resolved = JSON.parse(
      execFileSync(process.execPath, [ZEE_TOOL, "resolve-model", "--harness", "t3", "--role", "coder", "--config", cfgPath], {
        encoding: "utf8",
        env: { ...process.env, ZEE_PROVIDER_HEALTH_PATH: healthPath },
      }),
    );
    assert.equal(resolved.resolved.delegateTarget.model, "gemini-4-neon");
    assert.equal(resolved.resolved.cooldownFallback.skippedKey, "codex/gpt-6.2-astra");

    // adversary.prefer (claude) 冷却且 authorFamily=openai 时，judge 必须跳过同家族 openai backup，切到异构 gemini
    execFileSync(
      process.execPath,
      [ZEE_TOOL, "provider-health", "--record", "claudeAgent/claude-opus-5-5", "--kind", "rate_limit"],
      { encoding: "utf8", env: { ...process.env, ZEE_PROVIDER_HEALTH_PATH: healthPath } },
    );
    const resolvedJudge = JSON.parse(
      execFileSync(
        process.execPath,
        [ZEE_TOOL, "resolve-model", "--harness", "t3", "--role", "judge", "--author-family", "openai", "--config", cfgPath],
        { encoding: "utf8", env: { ...process.env, ZEE_PROVIDER_HEALTH_PATH: healthPath } },
      ),
    );
    assert.equal(resolvedJudge.resolved.family, "gemini", "resolve-model --role judge --author-family openai 必须跳过同家族备胎");

    // --help 正常返回退出码 0
    const helpRes = await runTool(["--help"]);
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /zee-tool\.mjs v5\.4\.0/);
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v5.3.0 trustLevel 硬闸门自动降级、Feature Map 探测与单仓只读 recall（含密钥脱敏）", async () => {
  const repo = initGitRepo("zee-v53-");
  const txDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v53-tx-"));
  let busDir = "";
  try {
    // 1. 无 verify-ctl/typecheck 却配置 trustLevel=T3 -> 强制钳制回 T1 并列出缺口
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ trustLevel: "T3", denyCommands: ["npm publish"] }), "utf8");
    const clamped = JSON.parse((await runTool(["doctor", "--repo", repo])).stdout);
    assert.equal(clamped.projectProfile.configuredTrust, "T3");
    assert.equal(clamped.projectProfile.effectiveTrust, "T1");
    assert.ok(clamped.projectProfile.trustGateGaps.length >= 2);
    assert.ok(clamped.warnings.some((w) => /强制降级/.test(w)));

    // 2. zee 自身仓库（已自举 verify-ctl + Feature Map + typecheck + denyCommands）-> ready + T3
    const selfDoc = JSON.parse((await runTool(["doctor", "--repo", REPO_ROOT])).stdout);
    assert.equal(selfDoc.ok, true);
    assert.equal(selfDoc.projectProfile.verifiability, "ready");
    assert.equal(selfDoc.projectProfile.effectiveTrust, "T3");
    assert.ok(selfDoc.projectProfile.verifyFeaturesMap);

    // 3. 单仓 recall 聚合决策、园艺队列、ADR、GLOSSARY 与脱敏转录
    const init = JSON.parse((await runTool(["init-run", repo, "recall-demo"])).stdout);
    busDir = init.busDir;
    await runTool(["log-decision", busDir, "--unit", "U1", "--phase", "bug-fix", "--decision", "retry-lock-fix", "--why", "prevent duplicate job", "--result", "pass"]);
    await runTool(["finding", "add", "--repo", repo, "--pattern", "retry-leak", "--summary", "retry lock leaks on crash"]);

    fs.mkdirSync(path.join(repo, "docs", "adr"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, "docs", "adr", "0001-retry-lock.md"),
      "---\nstatus: superseded by ADR-0002\n---\n\n# Retry lock lease\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "GLOSSARY.md"),
      "# Domain\n\n**Retry Lease**:\nLease protecting job retry.\n_Avoid_: mutex, token\n",
      "utf8",
    );
    const fakeSecret = ["sk", "secret1234567890abcd"].join("-");
    fs.writeFileSync(
      path.join(txDir, "chat-1.jsonl"),
      JSON.stringify({ role: "user", content: `<skill name="zee">expanded</skill> 请排查 retry lock 故障，临时测试 key=${fakeSecret}` }) + "\n",
      "utf8",
    );

    const recalled = JSON.parse((await runTool(["recall", "--repo", repo, "--topic", "retry", "--transcripts-dir", txDir])).stdout);
    assert.equal(recalled.ok, true);
    assert.equal(recalled.capsule.decisions.length, 1);
    assert.equal(recalled.capsule.openFindings[0].pattern, "retry-leak");
    assert.equal(recalled.capsule.adrs.length, 0, "默认应折叠 superseded ADR");
    assert.equal(recalled.capsule.supersededAdrCount, 1);
    assert.equal(recalled.capsule.glossaryTerms[0].term, "Retry Lease");
    assert.equal(recalled.capsule.glossaryTerms[0].avoid, "mutex, token");
    assert.equal(recalled.capsule.transcriptHits.length, 1);
    assert.doesNotMatch(recalled.capsule.transcriptHits[0].excerpt, /secret1234567890/);
    assert.doesNotMatch(recalled.capsule.transcriptHits[0].excerpt, /<skill/);
    assert.match(recalled.capsule.transcriptHits[0].excerpt, /\[REDACTED\]/);

    const recalledWithSup = JSON.parse(
      (await runTool(["recall", "--repo", repo, "--topic", "retry", "--include-superseded"])).stdout,
    );
    assert.equal(recalledWithSup.capsule.adrs.length, 1);
    assert.equal(recalledWithSup.capsule.adrs[0].status, "superseded by ADR-0002");
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(txDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("doctor 识别项目内形式化校验技能：同步 / 过期 / sync commit 不存在 三态并给出告警", async () => {
  const repo = initGitRepo("zee-formal-");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-formal-cfg-"));
  const env = { ZEE_CONFIG_PATH: path.join(tmp, "zee-config.json"), ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "provider-health.json") };
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  const writeSkill = (name, sha) => {
    const dir = path.join(repo, ".agents", "skills", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: test\n---\n\n## Run\n\nnode check.mjs\n\n## Coverage record\n\n| Check | Covers |\n|---|---|\n| \`check.mjs\` | \`src/orders.js\`: \`submit\` |\n| \`.agents/skills/${name}/run.mjs\` | harness |\n\n**Sync commit: \`${sha}\`**\n\n## Notes\n\n\`src/other.js\`\n`,
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "run.mjs"), "// harness\n", "utf8");
  };
  try {
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "orders.js"), "export const submit = () => 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "other.js"), "x\n", "utf8");
    fs.writeFileSync(path.join(repo, "check.mjs"), "// check\n", "utf8");
    git("add", ".");
    git("commit", "-qm", "orders");
    const sha = git("rev-parse", "--short", "HEAD");
    writeSkill("order-check", sha);
    writeSkill("ghost-check", "deadbee");
    // 技能与驱动脚本按约定在 sync commit 之后入库，不应被判过期
    git("add", ".");
    git("commit", "-qm", "add formal skills");

    const doc1 = JSON.parse((await runTool(["doctor", "--repo", repo], { env })).stdout);
    const byName = (doc) => Object.fromEntries(doc.projectProfile.formalChecks.map((c) => [c.name, c]));
    let checks = byName(doc1);
    assert.equal(checks["order-check"].status, "in-sync");
    assert.deepEqual(checks["order-check"].coveredFiles.sort(), [".agents/skills/order-check/run.mjs", "check.mjs", "src/orders.js"]);
    assert.equal(checks["ghost-check"].status, "unknown-commit");
    assert.equal(doc1.warnings.some((w) => w.includes("ghost-check")), true);
    assert.equal(doc1.warnings.some((w) => w.includes("order-check")), false);

    // 覆盖范围外的文件改动不触发过期；覆盖文件改动触发
    fs.writeFileSync(path.join(repo, "src", "other.js"), "y\n", "utf8");
    assert.equal(byName(JSON.parse((await runTool(["doctor", "--repo", repo], { env })).stdout))["order-check"].status, "in-sync");
    fs.writeFileSync(path.join(repo, "src", "orders.js"), "export const submit = () => 2;\n", "utf8");
    const doc2 = JSON.parse((await runTool(["doctor", "--repo", repo], { env })).stdout);
    checks = byName(doc2);
    assert.equal(checks["order-check"].status, "stale");
    assert.deepEqual(checks["order-check"].changedFiles, ["src/orders.js"]);
    assert.equal(doc2.warnings.some((w) => w.includes("order-check") && w.includes("/zee-prove maintain")), true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v5.4.0 P0-2 / P0-3：严格 SUBCOMMAND_SCHEMAS 防吞参、status 纠偏、authorFamily 自动推导、riskPaths/.only/package.json 篡改与精确行号", async () => {
  const repo = initGitRepo("zee-v54-p02-");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v54-cfg-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  let busDir = "";
  try {
    // 1. 未知 flag 立即输出 INVALID_ARGS 错误 JSON 且绝不吞位置参数
    const badPrune = await runTool(["cleanup-worktrees", "--prune", repo], { allowFail: true });
    assert.notEqual(badPrune.status, 0);
    const badPruneJson = JSON.parse(badPrune.stderr);
    assert.equal(badPruneJson.ok, false);
    assert.equal(badPruneJson.code, "INVALID_ARGS");
    assert.match(badPruneJson.hint, /--prune-safe/);

    const badBaseRef = await runTool(["gate-tamper-diff", "--repo", repo, "--base-ref", "HEAD"], { allowFail: true });
    assert.notEqual(badBaseRef.status, 0);
    assert.equal(JSON.parse(badBaseRef.stderr).code, "INVALID_ARGS");

    const init = JSON.parse((await runTool(["init-run", repo, "schema-check"])).stdout);
    busDir = init.busDir;
    assert.equal(init.zeeVersion, "5.4.0");
    assert.ok(init.runId);
    assert.ok(init.skillsDigest);

    // 2. update-state --status done 拒绝并提示改用 completed
    const badDone = await runTool(["update-state", busDir, "--status", "done"], { allowFail: true });
    assert.notEqual(badDone.status, 0);
    const badDoneJson = JSON.parse(badDone.stderr);
    assert.equal(badDoneJson.code, "INVALID_ARGS");
    assert.match(badDoneJson.hint, /completed/);

    // 3. resolve-model 缺省 --author-family 时自动推导默认作者家族并输出 singleFamilyDegraded
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen", family: "gemini" } },
              workhorse: { prefer: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra", family: "openai" } },
              adversary: {
                prefer: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra", family: "openai" },
                backup: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5", family: "claude" },
              },
            },
          },
          agy: {
            singleFamily: true,
            slots: {
              fast: { prefer: { model: "inherit", family: "gemini" } },
              workhorse: { prefer: { model: "inherit", family: "gemini" } },
              adversary: { prefer: { model: "inherit", swarmModel: "gemini-4-carbon-high", family: "gemini" } },
            },
          },
        },
      }),
      "utf8",
    );
    const env = { ZEE_CONFIG_PATH: cfgPath, ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json"), PI_MODEL: "" };

    // 未传 --author-family，自动取 workhorse (openai)，跳过同族 prefer 切到异构 claude backup
    const autoCross = JSON.parse((await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer"], { env })).stdout);
    assert.equal(autoCross.ok, true);
    assert.equal(autoCross.resolved.family, "claude");
    assert.equal(autoCross.resolved.singleFamilyDegraded, false);
    assert.equal(autoCross.resolved.crossFamilyFallback?.authorFamily, "openai");

    // 若删除 adversary.backup，仍可跨槽位借调异构 fast(gemini)；若全槽位均为同家族 openai 且未开启 singleFamily，则未传 --author-family 也必须硬拦截退出
    const sameOnlyCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    delete sameOnlyCfg.harnesses.pi.slots.adversary.backup;
    sameOnlyCfg.harnesses.pi.slots.fast.prefer = { providerInstanceId: "magpie", model: "auto/gpt-6.1-sol", family: "openai" };
    fs.writeFileSync(cfgPath, JSON.stringify(sameOnlyCfg), "utf8");
    const blockedNoFlag = await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer"], {
      env: { ...env, PI_MODEL: "auto/gpt-6.2-astra" },
      allowFail: true,
    });
    assert.notEqual(blockedNoFlag.status, 0);
    assert.match(blockedNoFlag.stdout, /跨家族拦截/);

    // AGY singleFamily 模式下输出 singleFamilyDegraded: true
    const agyAdv = JSON.parse((await runTool(["resolve-model", "--harness", "agy", "--surface", "swarm", "--role", "reviewer"], { env })).stdout);
    assert.equal(agyAdv.resolved.singleFamilyDegraded, true);

    // 4. gate-tamper-diff：riskPaths、新建测试含聚焦标记、package.json#scripts.test 与无锁新增依赖 + 精确 lineNumber
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src", "billing"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({ riskPaths: ["src/billing/"] }),
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "src", "billing", "charge.ts"), "export function charge() {\n  return 1;\n}\n", "utf8");
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "node --test" }, dependencies: { chalk: "^5.0.0" } }, null, 2) + "\n",
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "package-lock.json"), "{}\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "baseline with riskPaths and pkg"], { cwd: repo });

    // 修改 riskPaths 内源码（第 3 行加抑制标记）、篡改 package.json scripts.test + 新增无锁依赖、新建含聚焦标记的测试
    const biomeTag = ["biome", "ignore"].join("-");
    fs.writeFileSync(
      path.join(repo, "src", "billing", "charge.ts"),
      `export function charge() {\n  return 1;\n  // ${biomeTag} lint/style: hack\n}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(repo, "package.json"),
      JSON.stringify({ name: "demo", scripts: { test: "echo fake pass" }, dependencies: { chalk: "^5.0.0", lodash: "^4.17.21" } }, null, 2) + "\n",
      "utf8",
    );
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    const onlyCall = ["test", "only"].join(".");
    fs.writeFileSync(path.join(repo, "tests", "sneaky.test.mjs"), `import test from "node:test";\n${onlyCall}("only me", () => {});\n`, "utf8");

    const tamper = JSON.parse((await runTool(["gate-tamper-diff", "--repo", repo, "--working-tree"])).stdout);
    assert.equal(tamper.requiresCountersign, true);
    assert.ok(tamper.gateFilesTouched.includes("src/billing/charge.ts"), "riskPaths 改动必须计入 gateFilesTouched");
    assert.ok(tamper.gateFilesTouched.includes("package.json"), "scripts.test 篡改必须计入 gateFilesTouched");
    assert.ok(tamper.testFilesAdded.includes("tests/sneaky.test.mjs"));
    assert.ok(tamper.testGamingAdded.some((x) => x.file === "tests/sneaky.test.mjs" && x.pattern === onlyCall && x.lineNumber === 2));
    assert.ok(tamper.suppressionsAdded.some((x) => x.file === "src/billing/charge.ts" && x.pattern === biomeTag && x.lineNumber === 3));
    assert.ok(tamper.packageScriptsTouched.some((x) => x.script === "test" && x.after === "echo fake pass"));
    assert.ok(tamper.unlockedDependencies.some((x) => x.packages.includes("lodash")));
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v5.4.0 P0-1 / P0-4 / P0-5 / P1-1..3：完成硬闸门、最小图防撞、两败锁 blocked、预算硬断路、契约装配验真、AGY recall 与 CLI HUD", async () => {
  const repo = initGitRepo("zee-v54-full-");
  const txDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v54-agy-tx-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-v54-tmp-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  let busDir = "";
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen", family: "gemini" } },
              workhorse: { prefer: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra", family: "openai" } },
              adversary: { prefer: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5", family: "claude" } },
            },
          },
        },
      }),
      "utf8",
    );
    const env = { ZEE_CONFIG_PATH: cfgPath, ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };

    const init = JSON.parse((await runTool(["init-run", repo, "night-pipeline", "--mode", "night"], { env })).stdout);
    busDir = init.busDir;
    fs.writeFileSync(path.join(busDir, "plan.md"), "# Night Plan\n- 交付验收项 1：订单幂等\n", "utf8");

    // 1. P1-2：dependsOn 悬空与依赖环硬拦截
    const dangling = await runTool(
      ["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U1", status: "pending", dependsOn: ["NO_SUCH"] })],
      { allowFail: true },
    );
    assert.notEqual(dangling.status, 0);
    assert.equal(JSON.parse(dangling.stderr).code, "DANGLING_DEPENDENCY");

    const cycle = await runTool(
      [
        "update-state",
        busDir,
        "--units",
        JSON.stringify([
          { id: "U1", status: "pending", dependsOn: ["U2"] },
          { id: "U2", status: "pending", dependsOn: ["U1"] },
        ]),
      ],
      { allowFail: true },
    );
    assert.notEqual(cycle.status, 0);
    assert.equal(JSON.parse(cycle.stderr).code, "DEPENDENCY_CYCLE");

    // 2. P1-2：同波次文件碰撞 laneCollisions + 不冲突 readyParallelBatch 计算
    const planned = JSON.parse(
      (await runTool([
        "update-state",
        busDir,
        "--status",
        "running",
        "--budget",
        JSON.stringify({ maxDelegates: 2, maxFailuresPerUnit: 2 }),
        "--units",
        JSON.stringify([
          { id: "U1", status: "pending", files: ["src/shared.ts"] },
          { id: "U2", status: "pending", files: ["src/shared.ts"] },
          { id: "U3", status: "pending", files: ["src/independent.ts"] },
          { id: "U4", status: "pending", dependsOn: ["U1"], files: ["src/after-u1.ts"] },
        ]),
      ])).stdout,
    );
    assert.equal(planned.state.laneCollisions.length, 1);
    assert.deepEqual(planned.state.laneCollisions[0].units, ["U1", "U2"]);
    assert.deepEqual(planned.state.readyParallelBatch, ["U1", "U3"], "与 U1 文件重叠的 U2 及依赖未就绪的 U4 不应进入同一并行就绪批");
    assert.equal(planned.state.allRemainingBlocked, false);

    // 3. P0-1：尚有未完结单元或缺 morning-report.md 时硬拒 --status completed
    const rejectPending = await runTool(["update-state", busDir, "--status", "completed"], { allowFail: true });
    assert.notEqual(rejectPending.status, 0);
    assert.equal(JSON.parse(rejectPending.stderr).code, "INCOMPLETE_UNITS");

    // 4. P1-1：单单元连续 2 次 failed 自动钳制为 blocked；当剩余均受阻塞时计算 allRemainingBlocked: true
    await runTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U2", status: "done" })]);
    await runTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U3", status: "done" })]);
    const fail1 = JSON.parse((await runTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U1", status: "failed" })])).stdout);
    assert.equal(fail1.state.units.find((u) => u.id === "U1").status, "failed");
    assert.equal(fail1.state.units.find((u) => u.id === "U1").failures, 1);

    const fail2 = JSON.parse((await runTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U1", status: "failed" })])).stdout);
    const u1After2 = fail2.state.units.find((u) => u.id === "U1");
    assert.equal(u1After2.status, "blocked", "第 2 次失败应自动钳制为 blocked");
    assert.equal(fail2.state.allRemainingBlocked, true, "U1 blocked 且 U4 依赖 U1 时应标记 allRemainingBlocked: true");

    // 解锁完成 U1 & U4，但缺 morning-report.md 仍拒绝 night completed
    const dirtyFile = path.join(repo, "uncommitted.js");
    fs.writeFileSync(dirtyFile, "export const z = 1;\n", "utf8");
    const withReceiptWarn = JSON.parse(
      (await runTool([
        "update-state",
        busDir,
        "--unit-upsert",
        JSON.stringify({
          id: "U1",
          role: "coder",
          status: "done",
          failures: 0,
          worktree: repo,
          receipt: "Return: STATUS: DONE | BRANCH: main | HEAD_SHA: 1234567",
        }),
      ])).stdout,
    );
    assert.ok(withReceiptWarn.receiptWarnings.some((w) => /DIRTY_WORKTREE/.test(w)));
    fs.rmSync(dirtyFile, { force: true });

    await runTool(["update-state", busDir, "--unit-upsert", JSON.stringify({ id: "U4", status: "done" })]);
    const rejectNoReport = await runTool(["update-state", busDir, "--status", "completed"], { allowFail: true });
    assert.notEqual(rejectNoReport.status, 0);
    assert.equal(JSON.parse(rejectNoReport.stderr).code, "MISSING_MORNING_REPORT");

    // 5. P0-5 + P1-1：resolve-model 生成 role-brief-<role>.md，且与 worktree-create 共享 delegate-id 幂等记账 + 超 100% 硬阻断
    const revModel = JSON.parse(
      (await runTool(
        ["resolve-model", "--harness", "pi", "--role", "reviewer", "--bus", busDir, "--unit", "U1", "--delegate-id", "del-1"],
        { env },
      )).stdout,
    );
    assert.equal(revModel.ok, true);
    assert.ok(revModel.briefFile && fs.existsSync(revModel.briefFile));
    assert.match(fs.readFileSync(revModel.briefFile, "utf8"), /订单幂等/);
    assert.match(revModel.expectedReturn, /NEEDS_HUMAN_REVIEW/);
    assert.equal(revModel.budget.delegatesDispatched, 1);

    // 相同 delegate-id 调 worktree-create 幂等不重复扣费
    const wt1 = JSON.parse(
      (await runTool(["worktree-create", repo, "night-pipeline", "lane-a", "HEAD", "--bus", busDir, "--delegate-id", "del-1"], { env })).stdout,
    );
    assert.equal(wt1.budget.delegatesDispatched, 1);

    // 第 2 次不同 delegate 达 2/2 上限
    const scoutModel = JSON.parse(
      (await runTool(["resolve-model", "--harness", "pi", "--role", "scout", "--bus", busDir, "--delegate-id", "del-2"], { env })).stdout,
    );
    assert.equal(scoutModel.budget.delegatesDispatched, 2);

    // 第 3 次派发超 100% (maxDelegates=2) -> resolve-model 与 worktree-create 均硬阻断
    const overModel = await runTool(
      ["resolve-model", "--harness", "pi", "--role", "scout", "--bus", busDir, "--delegate-id", "del-3"],
      { env, allowFail: true },
    );
    assert.notEqual(overModel.status, 0);
    assert.equal(JSON.parse(overModel.stderr).code, "BUDGET_EXHAUSTED");

    const overWt = await runTool(["worktree-create", repo, "night-pipeline", "lane-b", "HEAD", "--bus", busDir], { env, allowFail: true });
    assert.notEqual(overWt.status, 0);
    assert.equal(JSON.parse(overWt.stderr).code, "BUDGET_EXHAUSTED");

    execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wt1.worktreePath]);

    // 6. P1-2 + P1-3：doctor --repo --hud 输出 activeRuns / systemicFindings / hudLines，list-runs --hud 同样渲染面板
    for (let i = 0; i < 3; i++) {
      await runTool(["finding", "add", "--repo", repo, "--pattern", "flaky-clock", "--summary", `clock skew ${i}`]);
    }
    const docHud = JSON.parse((await runTool(["doctor", "--repo", repo, "--hud"], { env })).stdout);
    assert.equal(docHud.ok, true);
    assert.ok(docHud.activeRuns.some((r) => r.slug === "night-pipeline"));
    assert.ok(docHud.systemicFindings.some((f) => f.pattern === "flaky-clock" && f.openCount === 3));
    assert.ok(Array.isArray(docHud.hudLines) && docHud.hudLines.length >= 4);
    assert.match(docHud.hud, /ZEE HUD.*night-pipeline/);

    const listHud = JSON.parse((await runTool(["list-runs", "--repo", repo, "--hud"])).stdout);
    assert.ok(Array.isArray(listHud.hudLines) && listHud.hud.includes("night-pipeline"));

    // 写出晨报后成功标为 completed
    fs.writeFileSync(path.join(busDir, "morning-report.md"), "# 晨报\n全部 4 个单元已完成验证。\n", "utf8");
    const completedOk = JSON.parse((await runTool(["update-state", busDir, "--status", "completed"])).stdout);
    assert.equal(completedOk.state.status, "completed");

    // 7. P0-4 + P1-3：decisions.tsv 写前密钥脱敏、phase=audit supersede 折叠、AGY USER_INPUT/PLANNER_RESPONSE 转录解析与多词元排序
    const rawTok = `ghp_${"SecretTokenValue1234567890"}`;
    await runTool(["log-decision", busDir, "--unit", "U1", "--phase", "exec", "--decision", "old-retry-lock-choice", "--why", `leaked ${rawTok}`, "--result", "pass"]);
    const rawTsv = fs.readFileSync(path.join(busDir, "decisions.tsv"), "utf8");
    assert.doesNotMatch(rawTsv, /SecretTokenValue1234567890/);
    assert.match(rawTsv, /\[REDACTED\]/);

    // 追加 phase=audit 的 supersede 纠偏行
    await runTool(["log-decision", busDir, "--unit", "U1", "--phase", "audit", "--decision", "supersede old-retry-lock-choice with lease-v2", "--result", "corrected"]);

    fs.mkdirSync(path.join(repo, "docs", "adr"), { recursive: true });
    fs.writeFileSync(path.join(repo, "docs", "adr", "0001-retry-only.md"), "status: accepted\n# Retry backoff policy\n", "utf8");
    fs.writeFileSync(path.join(repo, "docs", "adr", "0002-retry-lock.md"), "status: accepted\n# Distributed retry-lock lease\n", "utf8");

    const agyLines = [
      JSON.stringify({ type: "SYSTEM_MESSAGE", source: "SYSTEM", content: "system noise retry lock" }),
      JSON.stringify({ type: "USER_INPUT", source: "USER", user_input: { items: [{ text: "请优化 retry lock 并发租约" }] } }),
      JSON.stringify({ type: "PLANNER_RESPONSE", source: "MODEL", planner_response: { response: "已定位 retry-lock 竞争窗口" } }),
      JSON.stringify({ type: "GENERIC", tool_calls: [{ name: "run_command", args: { CommandLine: "echo retry lock" } }] }),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(txDir, "agy-real.jsonl"), agyLines, "utf8");

    const rec = JSON.parse((await runTool(["recall", "--repo", repo, "--topic", "retry lock", "--transcripts-dir", txDir])).stdout);
    assert.equal(rec.ok, true);
    // 多词元命中率排序：同时命中 retry+lock 的 0002-retry-lock.md 排在仅命中 retry 的 0001-retry-only.md 之前
    assert.equal(rec.capsule.adrs[0].file, "0002-retry-lock.md");
    assert.equal(rec.capsule.adrs[1].file, "0001-retry-only.md");
    // 被 phase=audit supersede 的旧行默认折叠
    assert.equal(rec.capsule.supersededDecisionCount, 1);
    assert.equal(rec.capsule.decisions.some((d) => d.decision === "old-retry-lock-choice"), false);
    assert.equal(rec.capsule.decisions.some((d) => d.phase === "audit"), true);
    // AGY USER_INPUT 与 PLANNER_RESPONSE 均命中，SYSTEM_MESSAGE 与 GENERIC 被排除
    assert.equal(rec.capsule.transcriptHits.length, 2);
    assert.equal(rec.capsule.transcriptHits.some((h) => /system noise/.test(h.excerpt)), false);
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    fs.rmSync(txDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Batch R3：并行 --unit 原子 role-brief 隔离、--dry 零写盘、sandbox-export --mount-node-modules、doctor --repo 去重、patch-id 批处理、v2 reviewers[1..3] 切备与默认预算统一", async () => {
  const repo = initGitRepo("zee-r3-");
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-r3-nongit-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-r3-tmp-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  const healthPath = path.join(tmp, "provider-health.json");
  let busDir = "";
  let stdBusDir = "";
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen", family: "gemini" } },
              workhorse: { prefer: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra", family: "openai" } },
              adversary: { prefer: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5", family: "claude" } },
            },
          },
        },
      }),
      "utf8",
    );
    const env = { ZEE_CONFIG_PATH: cfgPath, ZEE_PROVIDER_HEALTH_PATH: healthPath };

    // 1. init-run 默认预算按 mode 统一（night=12, standard=40），且 renderCliHudSnapshot 对齐默认预算
    const nightInit = JSON.parse((await runTool(["init-run", repo, "r3-night", "--mode", "night"], { env })).stdout);
    busDir = nightInit.busDir;
    assert.equal(path.dirname(path.dirname(busDir)), TEST_RUNS_ROOT, "init-run 必须尊重 ZEE_RUNS_ROOT");
    const nightState0 = JSON.parse(fs.readFileSync(nightInit.statePath, "utf8"));
    assert.equal(nightState0.budget?.maxDelegates, 12);

    const stdInit = JSON.parse((await runTool(["init-run", repo, "r3-std"], { env })).stdout);
    stdBusDir = stdInit.busDir;
    const stdState0 = JSON.parse(fs.readFileSync(stdInit.statePath, "utf8"));
    assert.equal(stdState0.budget?.maxDelegates, 40);

    const hudNightDefault = renderCliHudSnapshot({ state: { slug: "n1", mode: "night", status: "running", delegatesDispatched: 0 } }).join("\n");
    const hudStdDefault = renderCliHudSnapshot({ state: { slug: "s1", mode: "standard", status: "running", delegatesDispatched: 0 } }).join("\n");
    assert.match(hudNightDefault, /0\/12/);
    assert.match(hudStdDefault, /0\/40/);

    // 兼容 --budget '{"maxSubagents": 6}' 覆盖默认 maxDelegates
    const subBudget = JSON.parse((await runTool(["update-state", stdBusDir, "--budget", JSON.stringify({ maxSubagents: 6 })])).stdout);
    assert.equal(subBudget.state.budget.maxDelegates, 6);

    await runTool([
      "update-state",
      busDir,
      "--status",
      "running",
      "--units",
      JSON.stringify([
        { id: "U1", title: "Alpha auth unit", status: "pending", files: ["src/alpha.ts"] },
        { id: "U2", title: "Beta billing unit", status: "pending", files: ["src/beta.ts"] },
      ]),
    ]);

    // 2. (b) resolve-model --bus ... --dry 严格零写盘（不写 briefFile，不改 state.json，不追加 events.jsonl）
    const artDir = path.join(busDir, "artifacts");
    const stateBeforeDry = fs.readFileSync(path.join(busDir, "state.json"), "utf8");
    const eventsPath = path.join(busDir, "events.jsonl");
    const eventsBeforeDry = fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "";
    assert.deepEqual(fs.readdirSync(artDir), []);

    const dryRes = JSON.parse(
      (await runTool(
        ["resolve-model", "--harness", "pi", "--role", "coder", "--bus", busDir, "--unit", "U1", "--delegate-id", "dry-1", "--dry"],
        { env },
      )).stdout,
    );
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.briefFile, undefined);
    assert.equal(dryRes.resolved.briefFile, undefined);
    assert.deepEqual(fs.readdirSync(artDir), [], "--dry 不得向 artifacts 目录写入任何文件");
    assert.equal(fs.readFileSync(path.join(busDir, "state.json"), "utf8"), stateBeforeDry, "--dry 不得修改 state.json");
    assert.equal(fs.existsSync(eventsPath) ? fs.readFileSync(eventsPath, "utf8") : "", eventsBeforeDry, "--dry 不得追加 events.jsonl");

    // 3. (a) 并行 --unit U1 与 --unit U2 生成独立 role-brief-<role>-<unit>.md 且互不覆盖、无临时文件残留
    const spawnResolveAsync = (args) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [ZEE_TOOL, ...args], {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, ZEE_RUNS_ROOT: TEST_RUNS_ROOT, ...env },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.stderr.on("data", (d) => (stderr += d));
        child.on("close", (code) => (code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(`exit=${code}: ${stderr}`))));
      });

    const [resU1, resU2] = await Promise.all([
      spawnResolveAsync(["resolve-model", "--harness", "pi", "--role", "coder", "--bus", busDir, "--unit", "U1", "--delegate-id", "par-u1"]),
      spawnResolveAsync(["resolve-model", "--harness", "pi", "--role", "coder", "--bus", busDir, "--unit", "U2", "--delegate-id", "par-u2"]),
    ]);
    assert.ok(resU1.briefFile && resU2.briefFile);
    assert.notEqual(resU1.briefFile, resU2.briefFile, "不同 --unit 必须产出互异的 briefFile 路径");
    assert.equal(path.basename(resU1.briefFile), "role-brief-coder-u1.md");
    assert.equal(path.basename(resU2.briefFile), "role-brief-coder-u2.md");
    assert.match(fs.readFileSync(resU1.briefFile, "utf8"), /Alpha auth unit/);
    assert.match(fs.readFileSync(resU2.briefFile, "utf8"), /Beta billing unit/);
    assert.equal(fs.readdirSync(artDir).some((n) => n.includes(".tmp.")), false, "原子写入后不得遗留 .tmp 文件");

    // 4. (c) sandbox-export --mount-node-modules 挂载软链/junction 不复制文件，且 sandbox-clean 不删源仓 node_modules
    fs.mkdirSync(path.join(repo, "node_modules", "sample-pkg"), { recursive: true });
    fs.writeFileSync(path.join(repo, "node_modules", "sample-pkg", "index.js"), "module.exports = 42;\n", "utf8");
    const sbxMount = JSON.parse(
      (await runTool(["sandbox-export", "--repo", repo, "--working-tree", "--prefix", "probe", "--mount-node-modules"])).stdout,
    );
    assert.equal(sbxMount.ok, true);
    assert.equal(sbxMount.mountedNodeModules, true);
    const mountedNm = path.join(sbxMount.sandboxDir, "node_modules");
    assert.equal(fs.lstatSync(mountedNm).isSymbolicLink(), true, "--mount-node-modules 必须创建符号链接/junction 而非深拷贝");
    assert.equal(fs.realpathSync(mountedNm), fs.realpathSync(path.join(repo, "node_modules")));
    assert.equal(fs.readFileSync(path.join(mountedNm, "sample-pkg", "index.js"), "utf8"), "module.exports = 42;\n");

    await runTool(["sandbox-clean", sbxMount.sandboxDir]);
    assert.equal(fs.existsSync(sbxMount.sandboxDir), false);
    assert.equal(
      fs.existsSync(path.join(repo, "node_modules", "sample-pkg", "index.js")),
      true,
      "sandbox-clean 严禁破坏源仓 node_modules",
    );

    // 非 Git 目录同样支持 --mount-node-modules，且默认不带该参数时不挂载
    fs.writeFileSync(path.join(nonGitDir, "app.js"), "console.log(1);\n", "utf8");
    fs.mkdirSync(path.join(nonGitDir, "node_modules", "ng-pkg"), { recursive: true });
    fs.writeFileSync(path.join(nonGitDir, "node_modules", "ng-pkg", "index.js"), "module.exports = 7;\n", "utf8");
    const ngNoMount = JSON.parse((await runTool(["sandbox-export", "--repo", nonGitDir, "--working-tree", "--prefix", "probe"])).stdout);
    assert.equal(ngNoMount.mountedNodeModules, false);
    assert.equal(fs.existsSync(path.join(ngNoMount.sandboxDir, "node_modules")), false);
    await runTool(["sandbox-clean", ngNoMount.sandboxDir]);

    const ngMount = JSON.parse(
      (await runTool(["sandbox-export", "--repo", nonGitDir, "--working-tree", "--prefix", "probe", "--mount-node-modules"])).stdout,
    );
    assert.equal(ngMount.mountedNodeModules, true);
    assert.equal(fs.lstatSync(path.join(ngMount.sandboxDir, "node_modules")).isSymbolicLink(), true);
    await runTool(["sandbox-clean", ngMount.sandboxDir]);
    assert.equal(fs.existsSync(path.join(nonGitDir, "node_modules", "ng-pkg", "index.js")), true);

    // 5. (d) doctor --repo 精简 repoStatus 冗余字段，同时保留顶层 activeRuns / systemicFindings / hudLines 与 repoStatus.hasHeadCommit
    for (let i = 0; i < 3; i++) {
      await runTool(["finding", "add", "--repo", repo, "--pattern", "dup-check", "--summary", `issue ${i}`]);
    }
    const docCompact = JSON.parse((await runTool(["doctor", "--repo", repo, "--hud"], { env })).stdout);
    assert.equal(docCompact.ok, true);
    assert.equal(docCompact.runsRoot, TEST_RUNS_ROOT);
    assert.equal(docCompact.repoStatus.hasHeadCommit, true);
    assert.ok(docCompact.activeRuns.some((r) => r.slug === "r3-night"));
    assert.ok(docCompact.systemicFindings.some((f) => f.pattern === "dup-check"));
    assert.ok(Array.isArray(docCompact.hudLines) && docCompact.hudLines.length >= 4);
    for (const droppedKey of ["activeRuns", "systemicFindings", "hudLines", "verifyCtlPath", "verifyFeaturesMap", "isGitRepo", "dirtyFilesCount"]) {
      assert.equal(Object.hasOwn(docCompact.repoStatus, droppedKey), false, `repoStatus 不应再重复包含 ${droppedKey}`);
    }
    assert.equal(docCompact.projectProfile.isGitRepo, true);
    assert.equal(typeof docCompact.projectProfile.dirtyFilesCount, "number");

    // 6. 批处理 isSquashMergedByPatchId：squash-merge 后的分支 worktree 必须被识别为 squash-patch-id 并安全回收
    const sqWt = JSON.parse((await runTool(["worktree-create", repo, "r3-sq", "sq-lane", "HEAD", "--branch", "feat-squash"])).stdout);
    fs.writeFileSync(path.join(sqWt.worktreePath, "feature.txt"), "squash feature line 1\n", "utf8");
    execFileSync("git", ["-C", sqWt.worktreePath, "add", "feature.txt"]);
    execFileSync("git", ["-C", sqWt.worktreePath, "commit", "-qm", "feat commit 1"]);
    fs.appendFileSync(path.join(sqWt.worktreePath, "feature.txt"), "squash feature line 2\n", "utf8");
    execFileSync("git", ["-C", sqWt.worktreePath, "add", "feature.txt"]);
    execFileSync("git", ["-C", sqWt.worktreePath, "commit", "-qm", "feat commit 2"]);

    // 主分支先有其他提交，再 squash-merge feat-squash，再追加一个提交
    fs.writeFileSync(path.join(repo, "main-only.txt"), "unrelated\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "main-only.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "main commit"]);
    execFileSync("git", ["-C", repo, "merge", "--squash", "feat-squash"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "squash feat-squash"]);
    fs.writeFileSync(path.join(repo, "after-squash.txt"), "after\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "after-squash.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-qm", "post squash"]);

    const sqClean = JSON.parse((await runTool(["cleanup-worktrees", repo, "--prune-safe"])).stdout);
    const sqInfo = sqClean.worktrees.find((w) => w.path === sqWt.worktreePath);
    assert.equal(sqInfo?.mergeMethod, "squash-patch-id");
    assert.equal(sqInfo?.pruned, true);
    assert.equal(fs.existsSync(sqWt.worktreePath), false);

    // 7. legacy v2 roles.reviewers[1..3] 异构与冷却回退迭代
    const v2CfgPath = path.join(tmp, "v2-config.json");
    fs.writeFileSync(
      v2CfgPath,
      JSON.stringify({
        version: 2,
        roles: {
          coder: {
            standard: { family: "openai", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } },
          },
          reviewers: [
            { family: "openai", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gpt-6.2-astra" } } },
            { family: "claude", bindings: { pi: { providerInstanceId: "magpie", model: "magpie-2/vm/claude-sonnet-5-5" } } },
            { family: "gemini", bindings: { pi: { providerInstanceId: "magpie", model: "auto/gemini-4-neon" } } },
          ],
        },
      }),
      "utf8",
    );
    const v2Env = { ZEE_CONFIG_PATH: v2CfgPath, ZEE_PROVIDER_HEALTH_PATH: healthPath };
    // reviewers[0] 与 authorFamily=openai 同家族 -> 切到 reviewers[1] (claude)
    const v2Cross = JSON.parse(
      (await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer", "--author-family", "openai"], { env: v2Env })).stdout,
    );
    assert.equal(v2Cross.resolved.family, "claude");
    assert.equal(v2Cross.resolved.binding.model, "magpie-2/vm/claude-sonnet-5-5");

    // 冷却 reviewers[1] (claude) -> 继续迭代切到 reviewers[2] (gemini)
    await runTool(["provider-health", "--record", "magpie/magpie-2/vm/claude-sonnet-5-5", "--kind", "rate_limit"], { env: v2Env });
    const v2SkipCooled = JSON.parse(
      (await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer", "--author-family", "openai"], { env: v2Env })).stdout,
    );
    assert.equal(v2SkipCooled.resolved.family, "gemini");
    assert.equal(v2SkipCooled.resolved.binding.model, "auto/gemini-4-neon");
  } finally {
    if (busDir) fs.rmSync(path.dirname(busDir), { recursive: true, force: true });
    if (stdBusDir) fs.rmSync(path.dirname(stdBusDir), { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolve-model 生成的审查员简报写明作者与审查模型家族", async () => {
  const repo = initGitRepo("zee-brief-family-");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-brief-family-tmp-"));
  const cfgPath = path.join(tmp, "zee-config.json");
  try {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 3,
        harnesses: {
          pi: {
            slots: {
              fast: { prefer: { providerInstanceId: "magpie", model: "auto/gemini-4-hydrogen", family: "gemini" } },
              workhorse: { prefer: { providerInstanceId: "magpie", model: "auto/claude-opus-5-5", family: "claude" } },
              adversary: { prefer: { providerInstanceId: "magpie", model: "auto/gpt-6-astra", family: "openai" } },
            },
          },
        },
      }),
      "utf8",
    );
    const env = { ZEE_CONFIG_PATH: cfgPath, ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json"), PI_MODEL: "" };
    const busDir = JSON.parse((await runTool(["init-run", repo, "brief-family"], { env })).stdout).busDir;
    const res = JSON.parse(
      (await runTool(["resolve-model", "--harness", "pi", "--role", "reviewer", "--bus", busDir, "--author-family", "claude"], { env })).stdout,
    );
    assert.equal(res.ok, true);
    const brief = fs.readFileSync(res.briefFile, "utf8");
    assert.match(brief, /作者模型家族：claude/);
    assert.match(brief, /本次审查模型家族：openai/);
    assert.match(brief, /不要标 `\[单家族降级\]`/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("recall 从仓库子目录调用也能找到运行（候选键包含 git 根）", async () => {
  const repo = initGitRepo("zee-recall-sub-");
  try {
    await runTool(["init-run", repo, "recall-sub"]);
    const sub = path.join(repo, "packages", "web");
    fs.mkdirSync(sub, { recursive: true });
    const fromRoot = JSON.parse((await runTool(["recall", "--repo", repo])).stdout);
    assert.ok(fromRoot.capsule.runs.some((r) => r.slug === "recall-sub"));
    const fromSub = JSON.parse((await runTool(["recall", "--repo", sub])).stdout);
    assert.ok(fromSub.capsule.runs.some((r) => r.slug === "recall-sub"), "从子目录 recall 应找到仓库根下的运行");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("配置读取：zee-config.json 缺失、损坏、类型异常与 zee.project.json 损坏时 resolve-model 与 doctor 的输出保持不变", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-cfg-read-")));
  try {
    const cfgDir = path.join(tmp, "cfg");
    fs.mkdirSync(path.join(cfgDir, "dirconf"), { recursive: true });
    const slot = (family, model, effort = "medium") => ({ prefer: { family, providerInstanceId: "magpie", model, effort } });
    const validCfg = {
      version: 3,
      harnesses: {
        pi: {
          slots: {
            fast: slot("gemini", "auto/gemini-4-hydrogen"),
            workhorse: slot("openai", "auto/gpt-6.2-astra"),
            adversary: slot("claude", "magpie-2/vm/claude-sonnet-5-5", "high"),
          },
        },
      },
    };
    const cfgBodies = { valid: JSON.stringify(validCfg), broken: "{", empty: "", null: "null", array: "[]" };
    for (const [name, body] of Object.entries(cfgBodies)) fs.writeFileSync(path.join(cfgDir, `${name}.json`), body, "utf8");
    const cfg = (name) => path.join(cfgDir, `${name}.json`);
    const missing = path.join(cfgDir, "nope.json");
    const dirConf = path.join(cfgDir, "dirconf");

    const projDir = (name) => path.join(tmp, "proj", name);
    const projBodies = { broken: "{", array: "[]", valid: JSON.stringify({ trustLevel: "T3", denyCommands: ["npm publish"] }) };
    for (const [name, body] of Object.entries(projBodies)) {
      fs.mkdirSync(path.join(projDir(name), ".agents"), { recursive: true });
      fs.writeFileSync(path.join(projDir(name), ".agents", "zee.project.json"), body, "utf8");
    }
    fs.mkdirSync(path.join(projDir("dir"), ".agents", "zee.project.json"), { recursive: true });
    fs.mkdirSync(projDir("none"), { recursive: true });

    const baseEnv = { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT, ZEE_PROVIDER_HEALTH_PATH: path.join(tmp, "health.json") };
    delete baseEnv.ZEE_CONFIG_PATH;
    const run = (args, extraEnv = {}) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [ZEE_TOOL, ...args], { cwd: tmp, env: { ...baseEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { err += d; });
        child.on("error", reject);
        child.on("close", (code) => {
          try {
            resolve({ code, json: JSON.parse(out) });
          } catch {
            reject(new Error(`${args.join(" ")} 输出不是 JSON（exit ${code}）：${out}\n${err}`));
          }
        });
      });
    const rm = (...extra) => ["resolve-model", "--harness", "pi", "--role", "coder", ...extra];
    const doctor = (...extra) => ["doctor", "--harness", "pi", ...extra];
    const jobs = {
      rmValid: run(rm("--config", cfg("valid"))),
      rmEnv: run(rm(), { ZEE_CONFIG_PATH: `  ${cfg("valid")}  ` }),
      rmRelative: run(rm("--config", "cfg/valid.json")),
      rmMissing: run(rm("--config", missing)),
      rmMissingSA: run(rm("--config", missing, "--allow-standalone")),
      rmEmptyFlag: run(rm("--config=")),
      rmBroken: run(rm("--config", cfg("broken"))),
      rmBrokenSA: run(rm("--config", cfg("broken"), "--allow-standalone")),
      rmEmpty: run(rm("--config", cfg("empty"))),
      rmDir: run(rm("--config", dirConf)),
      rmNull: run(rm("--config", cfg("null"), "--allow-standalone")),
      drValid: run(doctor("--config", cfg("valid"))),
      drMissing: run(doctor("--config", missing)),
      drBroken: run(doctor("--config", cfg("broken"))),
      drNull: run(doctor("--config", cfg("null"))),
      drArray: run(doctor("--config", cfg("array"))),
    };
    for (const name of ["none", "dir", "broken", "array", "valid"]) {
      jobs[`proj_${name}`] = run(doctor("--repo", projDir(name), "--config", cfg("valid")));
    }
    const r = Object.fromEntries(await Promise.all(Object.entries(jobs).map(async ([k, p]) => [k, await p])));
    const parseMsg = (text) => {
      try {
        JSON.parse(text);
      } catch (e) {
        return e.message;
      }
      throw new Error("应当解析失败");
    };
    const validArgs = { provider: "magpie", model: "auto/gpt-6.2-astra", thinkingLevel: "medium" };

    for (const k of ["rmValid", "rmEnv", "rmRelative"]) {
      assert.equal(r[k].code, 0, k);
      assert.deepEqual(r[k].json.resolved.subagentArgs, validArgs, k);
    }
    assert.equal(r.rmMissing.code, 1);
    assert.deepEqual(r.rmMissing.json, { ok: false, error: `未找到配置文件：${missing}`, configPath: missing });
    assert.equal(r.rmMissingSA.code, 0);
    assert.equal(r.rmMissingSA.json.standalone, true);
    assert.equal(r.rmMissingSA.json.configPath, missing);
    assert.equal(r.rmEmptyFlag.code, 1);
    assert.deepEqual(r.rmEmptyFlag.json, { ok: false, error: "未找到配置文件：", configPath: "" });
    for (const k of ["rmBroken", "rmBrokenSA"]) {
      assert.equal(r[k].code, 1, k);
      assert.deepEqual(r[k].json, { ok: false, error: `配置文件解析失败：${parseMsg("{")}`, configPath: cfg("broken") }, k);
    }
    assert.deepEqual(r.rmEmpty.json, { ok: false, error: `配置文件解析失败：${parseMsg("")}`, configPath: cfg("empty") });
    assert.equal(r.rmDir.code, 1);
    assert.equal(r.rmDir.json.configPath, dirConf);
    assert.match(r.rmDir.json.error, /^配置文件解析失败：/);
    assert.equal(r.rmNull.code, 1);
    assert.equal(r.rmNull.json.ok, false);

    assert.equal(r.drValid.json.configExists, true);
    assert.deepEqual(r.drValid.json.errors, []);
    assert.equal(r.drMissing.code, 0);
    assert.equal(r.drMissing.json.configExists, false);
    assert.equal(r.drMissing.json.configPath, missing);
    assert.ok(r.drMissing.json.warnings[0].startsWith(`未配置 ${missing}（`), r.drMissing.json.warnings[0]);
    assert.equal(r.drBroken.code, 1);
    assert.equal(r.drBroken.json.configExists, false);
    assert.deepEqual(r.drBroken.json.errors, [`配置文件解析失败: ${parseMsg("{")}`]);
    assert.equal(r.drNull.code, 1);
    assert.ok(r.drNull.json.errors.some((e) => e.includes("配置文件字段类型错误")), r.drNull.json.errors.join("\n"));
    assert.ok(!r.drNull.json.errors.some((e) => e.includes("配置文件解析失败")), r.drNull.json.errors.join("\n"));
    assert.equal(r.drArray.code, 1);
    assert.equal(r.drArray.json.configExists, true);
    assert.ok(r.drArray.json.errors.some((e) => e.includes("配置文件字段类型错误")), r.drArray.json.errors.join("\n"));
    assert.ok(!r.drArray.json.errors.some((e) => e.includes("配置文件解析失败")), r.drArray.json.errors.join("\n"));

    for (const name of ["none", "dir", "broken", "array"]) {
      assert.equal(r[`proj_${name}`].json.projectProfile.configuredTrust, null, name);
    }
    for (const name of ["dir", "broken", "array"]) {
      assert.ok(
        r[`proj_${name}`].json.warnings.some((w) => w.includes("[zee 配置告警]")),
        `${name}: 损坏的 zee.project.json 应在 doctor warnings 中告警`,
      );
    }
    assert.equal(r.proj_valid.json.projectProfile.configuredTrust, "T3");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("配置边界回归：UTF-8 BOM 读取、doctor 区分字段类型错误与 trustLevel 非字符串拒绝", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-cfg-p2-")));
  try {
    const slot = (family, model, effort = "medium") => ({ prefer: { family, providerInstanceId: "magpie", model, effort } });
    const validCfg = {
      version: 3,
      harnesses: {
        pi: {
          slots: {
            fast: slot("gemini", "auto/gemini-4-hydrogen"),
            workhorse: slot("openai", "auto/gpt-6.2-astra"),
            adversary: slot("claude", "magpie-2/vm/claude-sonnet-5-5", "high"),
          },
        },
      },
    };
    const bomCfgPath = path.join(tmp, "bom-config.json");
    fs.writeFileSync(bomCfgPath, `\uFEFF${JSON.stringify(validCfg)}`, "utf8");

    const badHarnessesPath = path.join(tmp, "bad-harnesses.json");
    fs.writeFileSync(badHarnessesPath, JSON.stringify({ version: 3, harnesses: "pi" }), "utf8");

    const badSlotsPath = path.join(tmp, "bad-slots.json");
    fs.writeFileSync(badSlotsPath, JSON.stringify({ version: 3, harnesses: { pi: { slots: "bad" } } }), "utf8");

    const bomRepo = path.join(tmp, "bom-repo");
    fs.mkdirSync(path.join(bomRepo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(bomRepo, ".agents", "zee.project.json"),
      `\uFEFF${JSON.stringify({ trustLevel: "T3", denyCommands: ["npm publish"] })}`,
      "utf8",
    );

    const arrTrustRepo = path.join(tmp, "arr-trust-repo");
    fs.mkdirSync(path.join(arrTrustRepo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(arrTrustRepo, ".agents", "zee.project.json"),
      JSON.stringify({ trustLevel: ["t3"], denyCommands: ["npm publish"] }),
      "utf8",
    );

    const rmBom = await runTool(["resolve-model", "--harness", "pi", "--role", "coder", "--config", bomCfgPath]);
    assert.equal(rmBom.status, 0);
    assert.equal(JSON.parse(rmBom.stdout).resolved.subagentArgs.model, "auto/gpt-6.2-astra");

    const drBom = await runTool(["doctor", "--harness", "pi", "--config", bomCfgPath, "--repo", bomRepo]);
    assert.equal(drBom.status, 0);
    assert.equal(JSON.parse(drBom.stdout).projectProfile.configuredTrust, "T3");

    for (const [label, cfgPath] of [["harnesses", badHarnessesPath], ["slots", badSlotsPath]]) {
      const dr = await runTool(["doctor", "--harness", "pi", "--config", cfgPath], { allowFail: true });
      const body = JSON.parse(dr.stdout);
      assert.equal(dr.status, 1, label);
      assert.ok(body.errors.some((e) => e.includes("配置文件字段类型错误")), `${label}: ${body.errors.join("; ")}`);
      assert.ok(!body.errors.some((e) => e.includes("配置文件解析失败")), `${label}: 不应误报解析失败`);
    }

    const drArrTrust = await runTool(["doctor", "--harness", "pi", "--config", bomCfgPath, "--repo", arrTrustRepo]);
    assert.equal(drArrTrust.status, 0);
    assert.equal(JSON.parse(drArrTrust.stdout).projectProfile.configuredTrust, null, 'trustLevel: ["t3"] 不应被当成 T3');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("进程内 run() 与 CLI 子进程输出、退出码一致，调用后恢复 process.env 与工作目录", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-run-io-")));
  const catalog = JSON.stringify(["auto/gpt-6.1-sol", "auto/claude-opus-5-5", "auto/gemini-4-hydrogen"]);
  try {
    // 1. 冒烟：同一组参数分别走 CLI 子进程与进程内 run()，stdout、stderr、退出码逐字一致
    const cases = [
      { args: ["--help"] },
      { args: ["no-such-cmd"] },
      { args: ["doctor", "--no-such-flag"] },
      { args: ["update-state", path.join(tmp, "missing-bus"), "--status", "running"] },
      { args: ["update-state", path.join(tmp, "missing-bus"), "--status", "done"] },
      { args: ["recommend-models", "--harness", "pi", "--budget", "medium"], input: catalog },
      { args: ["recommend-models", "--harness", "pi", "--budget", "huge"], input: catalog },
      { args: ["recommend-models", "--harness", "pi"], input: "" },
      { args: ["list-runs", tmp] },
    ];
    for (const { args, input } of cases) {
      const cli = runToolCli(args, { input });
      const inProc = await runTool(args, { input, allowFail: true });
      assert.deepEqual(inProc, cli, `run() 与 CLI 不一致：${args.join(" ")}`);
    }
    assert.equal(runToolCli(["--help"]).status, 0);
    assert.equal(runToolCli(["no-such-cmd"]).status, 1);
    assert.equal(JSON.parse(runToolCli(["update-state", path.join(tmp, "missing-bus")]).stderr).code, "STATE_NOT_FOUND");

    // 2. io.env 整体替换 process.env，结束后恢复原值；io.stdout / io.stderr 回调收到同样的输出
    process.env.ZEE_RUN_IO_PROBE = "keep";
    const envBefore = { ...process.env };
    const seen = [];
    const piHelp = await runZeeTool(["--help"], { env: { PI_CODING_AGENT: "true" }, stdout: (t) => seen.push(t) });
    assert.equal(piHelp.code, 0);
    assert.match(piHelp.stdout, /宿主: pi/);
    assert.equal(seen.join(""), piHelp.stdout);
    assert.deepEqual({ ...process.env }, envBefore);
    delete process.env.ZEE_RUN_IO_PROBE;

    // 3. 并发调用按顺序排队，各自看到自己的 env；前一个失败不影响后一个
    const [t3Help, bad, agyHelp] = await Promise.all([
      runZeeTool(["--help"], { env: { T3CODE_THREAD_ID: "t-1" } }),
      runZeeTool(["no-such-cmd"], { env: {} }),
      runZeeTool(["--help"], { env: { ANTIGRAVITY_AGENT: "1" } }),
    ]);
    assert.match(t3Help.stdout, /宿主: t3/);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stderr).code, "INVALID_ARGS");
    assert.match(agyHelp.stdout, /宿主: antigravity/);

    // 4. io.cwd 只在本次调用内生效；sandbox-clean 在沙盒内 chdir 后，调用方的工作目录仍复原
    const cwdBefore = process.cwd();
    const repo = initGitRepo("zee-run-cwd-");
    try {
      const recalled = await runZeeTool(["recall"], { cwd: repo, env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT } });
      assert.equal(recalled.code, 0, recalled.stderr);
      assert.equal(fs.realpathSync(JSON.parse(recalled.stdout).repoRoot), fs.realpathSync(repo));
      assert.equal(process.cwd(), cwdBefore);

      const sbx = JSON.parse((await runTool(["sandbox-export", "--repo", repo, "--prefix", "probe"])).stdout);
      const cleaned = await runZeeTool(["sandbox-clean", sbx.sandboxDir], { cwd: sbx.sandboxDir, env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT } });
      assert.equal(cleaned.code, 0, cleaned.stderr);
      assert.equal(fs.existsSync(sbx.sandboxDir), false);
      assert.equal(process.cwd(), cwdBefore);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("provider-health 默认路径与默认冷却时长在调用时读环境变量：进程内 run() 换 env 后与 CLI 一致", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-health-env-")));
  const homeA = path.join(tmp, "home-a");
  const homeB = path.join(tmp, "home-b");
  fs.mkdirSync(homeA, { recursive: true });
  fs.mkdirSync(homeB, { recursive: true });
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ZEE_COOLDOWN_429_MS: process.env.ZEE_COOLDOWN_429_MS };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    // 1. 模块在环境 A 下加载（新实例），之后在环境 B 下调用，默认值必须跟随环境 B
    process.env.HOME = homeA;
    process.env.USERPROFILE = homeA;
    process.env.ZEE_COOLDOWN_429_MS = "12000";
    const fresh = await import(`../skills/zee/scripts/lib/provider-health.mjs?env-probe=${Date.now()}`);
    process.env.HOME = homeB;
    process.env.USERPROFILE = homeB;
    delete process.env.ZEE_COOLDOWN_429_MS;
    const prevHealthPath = process.env.ZEE_PROVIDER_HEALTH_PATH;
    delete process.env.ZEE_PROVIDER_HEALTH_PATH;
    try {
      assert.equal(fresh.resolveProviderHealthPath(), path.join(homeB, ".local", "state", "zee", "provider-health.json"));
      assert.equal(fresh.classifyTransientProviderFailure({ errorMessage: "HTTP 429 Too Many Requests" }).ttlMs, 30 * 60 * 1000);
    } finally {
      if (prevHealthPath !== undefined) process.env.ZEE_PROVIDER_HEALTH_PATH = prevHealthPath;
    }
    restore();

    // 2. 进程内 run() 与 CLI 子进程在同一份 env 下写同一个默认文件、得到同一个 TTL
    const envB = { HOME: homeB, USERPROFILE: homeB, ZEE_PROVIDER_HEALTH_PATH: undefined, ZEE_COOLDOWN_429_MS: undefined };
    const args = ["provider-health", "--record", "review/probe", "--kind", "rate_limit"];
    const inProc = JSON.parse((await runTool(args, { env: envB })).stdout).recorded;
    const cliEnv = { ...envB };
    delete cliEnv.ZEE_PROVIDER_HEALTH_PATH;
    delete cliEnv.ZEE_COOLDOWN_429_MS;
    const cli = JSON.parse(runToolCli(args, { env: cliEnv }).stdout).recorded;
    const expectedPath = path.join(homeB, ".local", "state", "zee", "provider-health.json");
    assert.equal(inProc.healthPath, expectedPath);
    assert.equal(cli.healthPath, expectedPath);
    assert.equal(inProc.ttlMs, cli.ttlMs);
    assert.equal(fs.existsSync(path.join(homeA, ".local")), false);
  } finally {
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cleanup-worktrees 分类矩阵：各类 worktree 的 bucket、合并方式、合并目标与 --prune-safe 回收结果保持不变", async () => {
  const repo = initGitRepo("zee-wt-matrix-");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const wtRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zee-wt-matrix-wts-")));
  const wt = (name) => path.join(wtRoot, name);
  const commitIn = (dir, file) => {
    fs.writeFileSync(path.join(dir, file), `${file}\n`, "utf8");
    execFileSync("git", ["-C", dir, "add", file]);
    execFileSync("git", ["-C", dir, "commit", "-qm", file]);
  };
  try {
    git("branch", "-M", "main");
    fs.writeFileSync(path.join(repo, ".gitignore"), "*.secret\n", "utf8");
    git("add", ".gitignore");
    git("commit", "-qm", "ignore");
    for (const b of ["merged", "squashed", "unmerged", "dirty", "ignored", "locked", "head-only"]) git("branch", b);
    git("worktree", "add", "-q", wt("merged"), "merged");
    git("worktree", "add", "-q", wt("squashed"), "squashed");
    commitIn(wt("squashed"), "sq.txt");
    git("merge", "-q", "--squash", "squashed");
    git("commit", "-qm", "squash squashed");
    git("worktree", "add", "-q", wt("unmerged"), "unmerged");
    commitIn(wt("unmerged"), "un.txt");
    git("worktree", "add", "-q", "--detach", wt("det-merged"), "main");
    git("worktree", "add", "-q", "--detach", wt("det-unmerged"), "main");
    commitIn(wt("det-unmerged"), "det.txt");
    git("worktree", "add", "-q", wt("dirty"), "dirty");
    fs.writeFileSync(path.join(wt("dirty"), "new.txt"), "x\n", "utf8");
    git("worktree", "add", "-q", wt("ignored"), "ignored");
    fs.writeFileSync(path.join(wt("ignored"), "local.secret"), "keep\n", "utf8");
    git("worktree", "add", "-q", wt("locked"), "locked");
    fs.writeFileSync(`${wt("locked")}.zee-lock.json`, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
    // 主仓切到领先 main 的分支：checkedBaseRefs 变成 [HEAD, main]，只并入 HEAD 的 worktree 记为 mergedInto=HEAD
    git("checkout", "-q", "-b", "trunk-ahead");
    commitIn(repo, "ahead.txt");
    git("worktree", "add", "-q", wt("head-only"), "head-only");
    execFileSync("git", ["-C", wt("head-only"), "reset", "-q", "--hard", "trunk-ahead"]);

    const pick = (out) => Object.fromEntries(out.worktrees.map((w) => [
      w.path === repo ? "(primary)" : path.basename(w.path),
      [w.bucket, w.mergedIntoBase, w.mergedInto, w.mergeMethod, w.dirtyFiles, w.ignoredFiles, w.activeLocked, Boolean(w.statusUnknown), w.pruned],
    ]));
    const expected = {
      "(primary)": ["primary", false, null, null, 0, 0, false, false, false],
      merged: ["safe_to_prune", true, "HEAD", "ancestor", 0, 0, false, false, false],
      squashed: ["safe_to_prune", true, "HEAD", "squash-patch-id", 0, 0, false, false, false],
      unmerged: ["review_unmerged", false, null, null, 0, 0, false, false, false],
      "det-merged": ["safe_to_prune", true, "HEAD", "ancestor", 0, 0, false, false, false],
      "det-unmerged": ["review_unmerged_detached", false, null, null, 0, 0, false, false, false],
      dirty: ["keep_dirty", true, "HEAD", "ancestor", 1, 0, false, false, false],
      ignored: ["keep_dirty", true, "HEAD", "ancestor", 0, 1, false, false, false],
      locked: ["active_hold", true, "HEAD", "ancestor", 0, 0, true, false, false],
      "head-only": ["safe_to_prune", true, "HEAD", "ancestor", 0, 0, false, false, false],
    };

    const readOnly = JSON.parse((await runTool(["cleanup-worktrees", repo])).stdout);
    assert.equal(readOnly.readOnly, true);
    assert.equal(readOnly.baseRef, "main");
    assert.deepEqual(readOnly.checkedBaseRefs, ["HEAD", "main"]);
    assert.equal(readOnly.worktrees[0].path, repo, "主仓排第一");
    assert.deepEqual(pick(readOnly), expected);

    // 显式 --base main：只并入 HEAD 的 worktree 不算已合并；squash 只认 main
    const explicit = JSON.parse((await runTool(["cleanup-worktrees", repo, "--base", "main"])).stdout);
    assert.deepEqual(explicit.checkedBaseRefs, ["main"]);
    assert.equal(explicit.baseRef, "main");
    const ex = pick(explicit);
    assert.deepEqual(ex["head-only"], ["review_unmerged", false, null, null, 0, 0, false, false, false]);
    assert.deepEqual(ex.merged, ["safe_to_prune", true, "main", "ancestor", 0, 0, false, false, false]);
    assert.deepEqual(ex.squashed, ["safe_to_prune", true, "main", "squash-patch-id", 0, 0, false, false, false]);

    const pruned = JSON.parse((await runTool(["cleanup-worktrees", repo, "--prune-safe"])).stdout);
    assert.equal(pruned.readOnly, false);
    const prunedNames = ["merged", "squashed", "det-merged", "head-only"];
    assert.deepEqual(pruned.pruned, ["det-merged", "head-only", "merged", "squashed"].map(wt), "按 git worktree list 顺序回收");
    assert.equal(pruned.prunedCount, 4);
    const pp = pick(pruned);
    for (const name of prunedNames) assert.equal(pp[name][8], true, `${name} 应被回收`);
    for (const name of prunedNames) assert.equal(fs.existsSync(wt(name)), false);
    for (const name of ["unmerged", "det-unmerged", "dirty", "ignored", "locked"]) {
      assert.equal(fs.existsSync(wt(name)), true, `${name} 不得被回收`);
      assert.equal(pp[name][8], false);
    }
    assert.equal(fs.existsSync(path.join(wt("ignored"), "local.secret")), true);
    const after = JSON.parse((await runTool(["cleanup-worktrees", repo])).stdout);
    assert.deepEqual(Object.keys(pick(after)).sort(), ["(primary)", "det-unmerged", "dirty", "ignored", "locked", "unmerged"]);

    // 非 git 目录：报错文案与退出码不变
    const notRepo = fs.mkdtempSync(path.join(os.tmpdir(), "zee-wt-notrepo-"));
    try {
      const bad = await runTool(["cleanup-worktrees", notRepo], { allowFail: true });
      assert.equal(bad.status, 1);
      assert.equal(bad.stdout, "");
      assert.match(bad.stderr, /^检查失败：.+ 不是合法的 Git 仓库（/);
    } finally {
      fs.rmSync(notRepo, { recursive: true, force: true });
    }
  } finally {
    try { fs.rmSync(`${wt("locked")}.zee-lock.json`, { force: true }); } catch {}
    for (const name of fs.readdirSync(wtRoot)) {
      try { execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wt(name)], { stdio: "ignore" }); } catch {}
    }
    fs.rmSync(wtRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("cleanup-worktrees squash 判定：diff 的 stdout 与 stderr 合计超过 10MiB 时按未合并处理，diff 的 stderr 照常输出", () => {
  const repo = initGitRepo("zee-wt-buffer-");
  const wtPath = `${repo}-wt`;
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-wt-textconv-"));
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 80 * 1024 * 1024 });
  try {
    git(repo, "config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repo, ".gitattributes"), "a.txt diff=zeebuf\n");
    fs.writeFileSync(path.join(repo, "a.txt"), "base\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "base");
    git(repo, "worktree", "add", "-qb", "feature", wtPath);
    fs.appendFileSync(path.join(wtPath, "a.txt"), `${"x".repeat(6 * 1024 * 1024)}\n`);
    git(wtPath, "add", ".");
    git(wtPath, "commit", "-qm", "big change");
    git(repo, "merge", "--squash", "feature");
    git(repo, "commit", "-qm", "squashed");
    // textconv 每次向 stderr 写 3MiB：diff 两次调用共 6MiB stderr，加 6MiB stdout，单流都不到 10MiB，合计超过
    const helper = path.join(helperDir, "textconv.cjs").replace(/\\/g, "/");
    fs.writeFileSync(helper, "const fs=require('node:fs');fs.writeFileSync(2,Buffer.alloc(3*1024*1024,'w'));process.stdout.write(fs.readFileSync(process.argv[2]));\n");
    git(repo, "config", "diff.zeebuf.textconv", `"${process.execPath.replace(/\\/g, "/")}" "${helper}"`);

    // 用子进程跑真实 CLI：旧实现的 diff stderr 直接写到进程 stderr，进程内 run() 收不到
    const res = spawnSync(process.execPath, [ZEE_TOOL, "cleanup-worktrees", repo, "--prune-safe"], {
      encoding: "utf8",
      maxBuffer: 80 * 1024 * 1024,
      env: { ...TOOL_BASE_ENV, ZEE_RUNS_ROOT: TEST_RUNS_ROOT },
    });
    assert.equal(res.status, 0, res.stderr.slice(0, 500));
    const feature = JSON.parse(res.stdout).worktrees.find((w) => w.branch === "feature");
    assert.equal(feature.mergedIntoBase, false);
    assert.equal(feature.bucket, "review_unmerged");
    assert.equal(feature.pruned, false);
    assert.equal(fs.existsSync(wtPath), true);
    assert.ok(res.stderr.includes("w".repeat(4096)), "diff 的 stderr 应转发到 zee-tool 的 stderr");
  } finally {
    try { execFileSync("git", ["-C", repo, "worktree", "remove", "--force", wtPath], { stdio: "ignore" }); } catch {}
    fs.rmSync(wtPath, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});
