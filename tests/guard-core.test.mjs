import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RUNS_ROOT,
  assembleRoleBrief,
  checkBudgetGate,
  checkProjectDenyCommands,
  enforcePiRoleTools,
  evaluateDestructiveCommand,
  evaluateNightContinuation,
  extractModelFamily,
  getAllNestedCommands,
  isAllowedZeeTmpPath,
  isProtectedGateOrRiskPath,
  isReadOnlyRoleWriteAllowed,
  isWriteAllowedUnderGate,
  stripHeredocBodies,
  tokenizeShell,
  verifyWorkerReceipt,
} from "../skills/zee/scripts/lib/guard-core.mjs";
import { renderCliHudSnapshot } from "../skills/zee/scripts/lib/hud-render.mjs";
import { recordModelCooldown } from "../skills/zee/scripts/lib/provider-health.mjs";
import {
  appendBusEvent,
  detectHostConversationId,
  redactSensitiveText,
  repoKeyCandidates,
  repoKeyFor,
  resolveGitRoot,
  resolveRealPath,
} from "../skills/zee/scripts/lib/repo-utils.mjs";

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zee-guard-test-"));
}

test("isWriteAllowedUnderGate 与 isReadOnlyRoleWriteAllowed 精准守卫规划/审查写路径", () => {
  const repo = makeTempRepo();
  try {
    assert.equal(isWriteAllowedUnderGate("plan.md", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate("SPEC.md", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate("DESIGN.md", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate(".agents/zee.project.json", repo, "plan"), true);
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), "{}\n", "utf8");
    assert.equal(
      isWriteAllowedUnderGate(".agents/zee.project.json", repo, "plan"),
      false,
      "已存在的 .agents/zee.project.json 在 plan 锁下禁止覆写",
    );
    fs.rmSync(path.join(repo, ".agents", "zee.project.json"), { force: true });
    assert.equal(isWriteAllowedUnderGate("docs/plans/arch.md", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate("docs/arch.md", repo, "plan"), false);
    assert.equal(isWriteAllowedUnderGate("GLOSSARY.md", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate("src/index.ts", repo, "plan"), false);

    // 废弃的 init-design 死分支已清理
    assert.equal(isWriteAllowedUnderGate("src/main.ts", repo, "init-design"), false);
    assert.equal(isWriteAllowedUnderGate("plan.md", repo, "init-design"), false);

    assert.equal(isWriteAllowedUnderGate("src/main.ts", repo, "review"), false);
    assert.equal(isWriteAllowedUnderGate("plan.md", repo, "review"), false);
    assert.equal(isWriteAllowedUnderGate(".agents/gardening-queue.jsonl", repo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate(".agents/gardening-queue.jsonl", repo, "review"), true);

    // Monorepo 子目录写路径同样锚定到 Git 仓库根目录
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const subDir = path.join(repo, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    assert.equal(isWriteAllowedUnderGate(path.join(repo, "plan.md"), subDir, "plan"), true);
    assert.equal(isWriteAllowedUnderGate(path.join(repo, ".agents", "gardening-queue.jsonl"), subDir, "review"), true);
    assert.equal(isWriteAllowedUnderGate(path.join(subDir, "src", "index.ts"), subDir, "plan"), false);
    // 即使仓库本身位于 os.tmpdir()/zee-*，从子目录写仓根越权源码也绝不能被误放行为临时目录
    assert.equal(isAllowedZeeTmpPath(path.join(repo, "src", "evil.ts"), subDir), false);
    assert.equal(isWriteAllowedUnderGate(path.join(repo, "src", "evil.ts"), subDir, "plan"), false);

    const busFile = path.join(RUNS_ROOT, "sample-run", "artifacts", "report.md");
    assert.equal(isReadOnlyRoleWriteAllowed(busFile, repo), true);
    assert.equal(isWriteAllowedUnderGate(busFile, repo, "review"), true);

    const tmpZeeFile = path.join(os.tmpdir(), "zee-rev-123", "notes.md");
    assert.equal(isAllowedZeeTmpPath(tmpZeeFile, repo), true);
    assert.equal(isReadOnlyRoleWriteAllowed(tmpZeeFile, repo), true);
    assert.equal(isReadOnlyRoleWriteAllowed("src/app.js", repo), false);

    const extraBus = makeTempRepo();
    try {
      assert.equal(isReadOnlyRoleWriteAllowed(path.join(extraBus, "audit.md"), repo, [extraBus]), true);
    } finally {
      fs.rmSync(extraBus, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("evaluateDestructiveCommand 识别 POSIX 与 Windows 高危删除、嵌套 Shell 与主干强推，且防误拦", () => {
  const repo = makeTempRepo();
  try {
    // POSIX 破坏性命令
    assert.ok(evaluateDestructiveCommand("rm -rf /", repo));
    assert.ok(evaluateDestructiveCommand("cd /etc && rm -rf .", repo));
    assert.ok(evaluateDestructiveCommand("rm -rf ~", repo));
    assert.ok(evaluateDestructiveCommand("git push --force origin main", repo));
    assert.ok(evaluateDestructiveCommand('psql -c "DROP DATABASE prod;"', repo));
    assert.ok(evaluateDestructiveCommand('bash -c "rm -rf /etc"', repo));

    // Windows 破坏性删除、PowerShell/CMD 嵌套与反引号
    assert.deepEqual(tokenizeShell('rm -rf "C:\\"'), ["rm", "-rf", "C:\\"]);
    assert.ok(evaluateDestructiveCommand("rm -rf C:\\", repo));
    assert.ok(evaluateDestructiveCommand('rm -rf "C:\\"', repo));
    assert.ok(evaluateDestructiveCommand("rm -rf C:\\Windows", repo));
    assert.ok(evaluateDestructiveCommand("Remove-Item -Recurse -Force C:\\", repo));
    assert.ok(evaluateDestructiveCommand("rm -Recurse -Force ~", repo));
    assert.ok(evaluateDestructiveCommand("rd /s /q C:\\Windows", repo));
    assert.ok(evaluateDestructiveCommand("del -Recurse -Force C:\\Windows", repo));
    assert.ok(evaluateDestructiveCommand("rmdir -Recurse -Force C:\\Windows", repo));
    assert.ok(evaluateDestructiveCommand("rd -Recurse -Force C:\\", repo));
    assert.ok(evaluateDestructiveCommand("erase -Recurse -Force ~", repo));
    assert.ok(evaluateDestructiveCommand("sudo -u root rm -rf /", repo));
    assert.ok(evaluateDestructiveCommand("env -u PATH rm -rf /", repo));
    assert.ok(evaluateDestructiveCommand("sudo -u root -g wheel rm -rf /etc", repo));
    assert.ok(evaluateDestructiveCommand('powershell -Command "rm -rf /"', repo));
    assert.ok(evaluateDestructiveCommand('cmd /c "git push --force origin main"', repo));
    assert.ok(evaluateDestructiveCommand("echo `rm -rf /`", repo));

    // 主干强推绕过、容器删库与管道跨段删库封堵
    assert.ok(evaluateDestructiveCommand("git push --force --all", repo));
    assert.ok(evaluateDestructiveCommand('docker exec db psql -c "DROP DATABASE prod"', repo));
    assert.ok(evaluateDestructiveCommand('echo "DROP DATABASE prod;" | psql', repo));
    assert.ok(evaluateDestructiveCommand('printf "DROP DATABASE prod;" | mysql -u root', repo));

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    assert.ok(evaluateDestructiveCommand("git push --force origin HEAD", repo));
    assert.ok(evaluateDestructiveCommand("git push --force -o ci.skip origin", repo));

    // 安全命令与防误拦
    assert.equal(evaluateDestructiveCommand("git status --short", repo), null);
    assert.equal(evaluateDestructiveCommand("node --test tests/*.test.mjs", repo), null);
    assert.equal(evaluateDestructiveCommand("rm -rf ./dist", repo), null);
    assert.equal(evaluateDestructiveCommand('echo bash -c "rm -rf /"', repo), null);
    assert.equal(evaluateDestructiveCommand('psql -c "SELECT 1" && echo "DROP DATABASE prod"', repo), null);
    assert.equal(evaluateDestructiveCommand('psql -c "SELECT 1" || echo "DROP DATABASE prod"', repo), null);

    const safeHeredoc = "cat <<'EOF'\nrm -rf /tmp/example\nDROP DATABASE test;\nEOF";
    assert.equal(stripHeredocBodies(safeHeredoc).includes("DROP DATABASE"), false);
    assert.equal(evaluateDestructiveCommand(safeHeredoc, repo), null);

    const nested = getAllNestedCommands('bash -lc "echo hi && rm -rf /tmp/foo"');
    assert.ok(nested.length >= 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("checkProjectDenyCommands 按词法边界拦截绝对路径与插旗绕过，且不误拦只读命令", () => {
  const repo = makeTempRepo();
  try {
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({ denyCommands: ["npm publish", "deploy-prod"] }),
      "utf8",
    );
    assert.ok(checkProjectDenyCommands("npm publish --access public", repo));
    assert.ok(checkProjectDenyCommands("/usr/bin/npm publish", repo));
    assert.ok(checkProjectDenyCommands("npm --tag next publish", repo));
    assert.ok(checkProjectDenyCommands("sudo -u deploy npm publish", repo));
    assert.ok(checkProjectDenyCommands("env -u PATH npm publish", repo));
    assert.ok(checkProjectDenyCommands("echo ok && deploy-prod --yes", repo));

    // Monorepo 子目录同样能向上找到仓库根的 .agents/zee.project.json denyCommands
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const subPkg = path.join(repo, "packages", "web");
    fs.mkdirSync(subPkg, { recursive: true });
    assert.ok(checkProjectDenyCommands("npm publish --access public", subPkg));
    assert.equal(checkProjectDenyCommands("npm run test", subPkg), null);

    assert.equal(checkProjectDenyCommands("npm run test", repo), null);
    assert.equal(checkProjectDenyCommands("cat README.md", repo), null);
    assert.equal(checkProjectDenyCommands("cat deploy-prod", repo), null);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("extractModelFamily 与 enforcePiRoleTools 行为准确", () => {
  assert.equal(extractModelFamily("magpie-2/vm/claude-sonnet-5-5"), "claude");
  assert.equal(extractModelFamily("auto/gpt-6.2-astra"), "openai");
  assert.equal(extractModelFamily("auto/gemini-4-hydrogen"), "gemini");
  assert.equal(extractModelFamily("neon"), "gemini");
  assert.equal(extractModelFamily("google/neon-4"), "gemini");
  assert.equal(extractModelFamily("carbon"), "gemini");
  assert.equal(extractModelFamily("auto/deepseek-v4.1-flash"), "deepseek");
  assert.equal(extractModelFamily("inherit-parent"), "");
  assert.equal(extractModelFamily("inherit"), "");
  assert.equal(extractModelFamily("auto"), "");

  assert.deepEqual(enforcePiRoleTools("architect", ["read", "edit", "bash", "powershell", "write"]), ["read", "write"]);
  assert.deepEqual(enforcePiRoleTools("architect", undefined), ["read", "grep", "find", "ls"]);
  assert.deepEqual(enforcePiRoleTools("architect", ["bash", "edit"]), ["read", "grep", "find", "ls"]);
  assert.deepEqual(enforcePiRoleTools("judge", undefined), ["read", "grep", "find", "ls"]);
  assert.deepEqual(enforcePiRoleTools("judge", ["bash"]), ["read", "grep", "find", "ls"]);
  assert.deepEqual(enforcePiRoleTools("scout", ["read", "bash", "write", "edit"]), ["read", "bash"]);
  assert.deepEqual(enforcePiRoleTools("scout", ["edit", "write"]), ["read", "grep", "find", "ls", "bash"]);
  assert.deepEqual(enforcePiRoleTools("reviewer", ["read", "write", "edit", "grep"]), ["read", "write", "grep"]);
  assert.deepEqual(enforcePiRoleTools("reviewer", ["edit"]), ["read", "grep", "find", "ls", "bash", "write"]);
  assert.deepEqual(enforcePiRoleTools("coder", ["read", "write", "edit", "bash"]), ["read", "write", "edit", "bash"]);
});

test("软链路径归一化：repoKeyFor / resolveGitRoot / isWriteAllowedUnderGate 在符号链接工作区下保持一致", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "zee-symlink-test-"));
  const realRepo = path.join(base, "real-app");
  const linkRepo = path.join(base, "alias-link");
  try {
    const subDir = path.join(realRepo, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: realRepo });
    fs.symlinkSync(realRepo, linkRepo, process.platform === "win32" ? "junction" : "dir");

    const linkSubDir = path.join(linkRepo, "packages", "web");
    assert.equal(resolveRealPath(linkRepo), resolveRealPath(realRepo));
    assert.equal(
      resolveRealPath(path.join(linkRepo, "docs", "plans", "not-created-yet.md")),
      path.join(resolveRealPath(realRepo), "docs", "plans", "not-created-yet.md"),
    );

    // 软链仓根与子目录 resolveGitRoot 的 repoKey 严格一致，避免总线哈希分裂
    const gitRootFromLinkSub = resolveGitRoot(linkSubDir);
    assert.equal(gitRootFromLinkSub, resolveRealPath(realRepo));
    assert.equal(repoKeyFor(linkRepo), repoKeyFor(realRepo));
    assert.equal(repoKeyFor(linkRepo), repoKeyFor(gitRootFromLinkSub));
    // 候选 key 保留逻辑路径 legacy key 作为历史总线兼容兜底
    const candidates = repoKeyCandidates(linkRepo);
    assert.equal(candidates[0], repoKeyFor(realRepo));
    assert.ok(candidates.length >= 2, "软链路径候选集应保留逻辑路径兜底 key");

    // 通过软链路径执行 plan/review 白名单校验，含尚待新建的目标文件
    assert.equal(isWriteAllowedUnderGate("docs/plans/arch.md", linkRepo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate("plan.md", linkRepo, "plan"), true);
    assert.equal(isWriteAllowedUnderGate(".agents/gardening-queue.jsonl", linkRepo, "review"), true);
    assert.equal(isWriteAllowedUnderGate("src/index.ts", linkRepo, "plan"), false);
    assert.equal(isWriteAllowedUnderGate(path.join(linkRepo, "src", "evil.ts"), linkSubDir, "plan"), false);

    // 白名单文件名若本身是指向非白名单源码的符号链接，应按真实目标拒绝逃逸
    fs.mkdirSync(path.join(realRepo, "src"), { recursive: true });
    const secretSrc = path.join(realRepo, "src", "secret.ts");
    fs.writeFileSync(secretSrc, "export const x = 1;\n", "utf8");
    const fakePlanLink = path.join(realRepo, "plan.md");
    try {
      fs.symlinkSync(secretSrc, fakePlanLink);
      assert.equal(isWriteAllowedUnderGate("plan.md", linkRepo, "plan"), false);
    } catch (err) {
      if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(err?.code)) throw err;
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("v5.4.0 redactSensitiveText / appendBusEvent / detectHostConversationId 与 provider-health 落盘脱敏", () => {
  const openAiKey = ["sk", "proj", "1234567890abcdefghij"].join("-");
  const anthropicKey = ["sk", "ant", "api03", "1234567890abcdef"].join("-");
  const ghpKey = `ghp_${"A1b2C3d4E5f6G7h8I9j0"}`;
  const ghoKey = `gho_${"Z9y8X7w6V5u4T3s2R1q0"}`;
  const ghPat = `github_pat_${"11ABCDEFG0123456789_abcdef"}`;
  const glPat = `glpat-${"1234567890abcdef"}`;
  const awsKey = `AKIA${"0123456789ABCDEF"}`;
  const googleKey = `AIza${"0123456789abcdefghijklmnopqrstuvwxyz_"}`.slice(0, 39);
  const slackKey = ["xoxb", "1234567890", "abcdefghij"].join("-");
  const pemHeader = ["BEGIN", "RSA", "PRIVATE", "KEY"].join(" ");
  const pemFooter = ["END", "RSA", "PRIVATE", "KEY"].join(" ");
  const pemBlock = `-----${pemHeader}-----\nMIIEpAIBAAKCAQEA1234567890\n-----${pemFooter}-----`;
  const bearerTok = `Bearer ${"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}`;
  const credUrl = "https://admin:s3cr3tPass@db.internal.example.com:5432/app";
  const apiKeyField = ["api", "key"].join("_");

  const raw = [
    openAiKey,
    anthropicKey,
    ghpKey,
    ghoKey,
    ghPat,
    glPat,
    awsKey,
    googleKey,
    slackKey,
    pemBlock,
    bearerTok,
    credUrl,
    `${apiKeyField}="my_super_secret_val"`,
    "password=topsecretpw123",
  ].join(" | ");

  const redacted = redactSensitiveText(raw);
  assert.doesNotMatch(redacted, /1234567890abcdef|s3cr3tPass|my_super_secret_val|topsecretpw123|MIIEpAIBAAKCAQEA/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /https:\/\/\[REDACTED\]@db\.internal\.example\.com/);

  // appendBusEvent 脱敏写盘 + 不存在目录静默返回 false
  const tmp = makeTempRepo();
  const healthFile = path.join(tmp, "provider-health.json");
  try {
    assert.equal(appendBusEvent(path.join(tmp, "nonexistent-bus"), { type: "noop" }), false);
    assert.equal(appendBusEvent(tmp, { type: "subagent_done", error: `err with ${openAiKey}`, [apiKeyField]: "raw_secret_val" }), true);
    const evLine = JSON.parse(fs.readFileSync(path.join(tmp, "events.jsonl"), "utf8").trim());
    assert.ok(evLine.ts);
    assert.equal(evLine.type, "subagent_done");
    assert.equal(evLine.api_key, "[REDACTED]");
    assert.doesNotMatch(evLine.error, /1234567890abcdef/);
    assert.match(evLine.error, /\[REDACTED\]/);

    // recordModelCooldown 落盘前对 errorSnippet / reason 脱敏
    recordModelCooldown(
      "magpie",
      "auto/gpt-6.2-astra",
      { kind: "rate_limit", reason: `429 key=${ghpKey}`, errorSnippet: `Auth failed: ${bearerTok} ${awsKey}` },
      healthFile,
    );
    const savedHealth = fs.readFileSync(healthFile, "utf8");
    assert.doesNotMatch(savedHealth, /A1b2C3d4E5f6|eyJhbGciOiJIUzI1NiIs|AKIA0123456789/);
    assert.match(savedHealth, /\[REDACTED\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // detectHostConversationId 严格优先级：explicit (none->null) > ANTIGRAVITY_CONVERSATION_ID > PI_SESSION_ID > T3CODE_THREAD_ID
  const prevEnv = {
    agy: process.env.ANTIGRAVITY_CONVERSATION_ID,
    pi: process.env.PI_SESSION_ID,
    t3: process.env.T3CODE_THREAD_ID,
  };
  try {
    process.env.ANTIGRAVITY_CONVERSATION_ID = "agy-cid-1";
    process.env.PI_SESSION_ID = "pi-sid-2";
    process.env.T3CODE_THREAD_ID = "t3-tid-3";
    assert.equal(detectHostConversationId("none"), null);
    assert.equal(detectHostConversationId("null"), null);
    assert.equal(detectHostConversationId("explicit-9"), "explicit-9");
    assert.equal(detectHostConversationId(undefined), "agy-cid-1");
    delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    assert.equal(detectHostConversationId(""), "pi-sid-2");
    delete process.env.PI_SESSION_ID;
    assert.equal(detectHostConversationId(undefined), "t3-tid-3");
    delete process.env.T3CODE_THREAD_ID;
    assert.equal(detectHostConversationId(undefined), null);
  } finally {
    if (prevEnv.agy === undefined) delete process.env.ANTIGRAVITY_CONVERSATION_ID;
    else process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnv.agy;
    if (prevEnv.pi === undefined) delete process.env.PI_SESSION_ID;
    else process.env.PI_SESSION_ID = prevEnv.pi;
    if (prevEnv.t3 === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = prevEnv.t3;
  }
});

test("v5.4.0 isProtectedGateOrRiskPath / checkBudgetGate / evaluateNightContinuation / assembleRoleBrief / verifyWorkerReceipt / HUD", () => {
  const repo = makeTempRepo();
  const busDir = makeTempRepo();
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".agents", "zee.project.json"),
      JSON.stringify({
        denyCommands: ["npm publish"],
        riskPaths: ["src/payments/", "src/auth/token.ts"],
      }),
      "utf8",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    // 1. 静态门禁 + 动态 riskPaths
    for (const p of [
      ".github/workflows/ci.yml",
      ".gitlab-ci.yml",
      "hooks.json",
      ".agents/hooks.json",
      ".agents/RULES.md",
      ".agents/verify-ctl.mjs",
      ".agents/zee.project.json",
      ".husky/pre-commit",
      "lefthook.yml",
      ".pre-commit-config.yaml",
      "eslint.config.mjs",
      "biome.json",
      "tsconfig.json",
      "vitest.config.ts",
      "playwright.config.ts",
      "pyproject.toml",
      "Cargo.toml",
      "src/payments/checkout.ts",
      "src/auth/token.ts",
    ]) {
      const hit = isProtectedGateOrRiskPath(p, repo);
      assert.equal(hit?.protected, true, `应保护路径: ${p}`);
      assert.ok(hit?.ruleId);
    }
    assert.equal(isProtectedGateOrRiskPath("src/components/Button.tsx", repo), null);

    // 2. checkBudgetGate：正常 / 70% 警告 / 100% 硬阻断（delegates, costUsd, durationMinutes）
    const now = Date.now();
    const statePath = path.join(busDir, "state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        slug: "b-test",
        mode: "night",
        status: "running",
        createdAt: new Date(now - 5 * 60_000).toISOString(),
        delegatesDispatched: 3,
        usage: { costUsd: 0.5 },
        budget: { maxDelegates: 10, maxCostUsd: 2.0, maxDurationMinutes: 60 },
      }),
      "utf8",
    );
    assert.equal(checkBudgetGate(busDir, { now }).allowed, true);
    assert.equal(checkBudgetGate(busDir, { now }).warning, false);

    const warn70 = checkBudgetGate(busDir, {
      now,
      state: { createdAt: new Date(now).toISOString(), delegatesDispatched: 7, budget: { maxDelegates: 10 } },
    });
    assert.equal(warn70.allowed, true);
    assert.equal(warn70.warning, true);
    assert.match(warn70.reason, /\[BUDGET_WARNING\]/);

    const blockDel = checkBudgetGate(busDir, {
      now,
      state: { createdAt: new Date(now).toISOString(), delegatesDispatched: 10, budget: { maxDelegates: 10 } },
    });
    assert.equal(blockDel.allowed, false);
    assert.match(blockDel.reason, /\[BUDGET_EXHAUSTED\]/);

    const blockCost = checkBudgetGate(busDir, {
      now,
      state: { createdAt: new Date(now).toISOString(), delegatesDispatched: 1, usage: { costUsd: 2.5 }, budget: { maxCostUsd: 2.0 } },
    });
    assert.equal(blockCost.allowed, false);
    assert.match(blockCost.reason, /\[BUDGET_EXHAUSTED\]/);

    const blockDur = checkBudgetGate(busDir, {
      now,
      state: { createdAt: new Date(now - 65 * 60_000).toISOString(), delegatesDispatched: 1, budget: { maxDurationMinutes: 60 } },
    });
    assert.equal(blockDur.allowed, false);
    assert.match(blockDur.reason, /\[BUDGET_EXHAUSTED\]/);

    // 3. evaluateNightContinuation：纯日志仅豁免 1 次 + 达上限/全阻塞转 handoff
    const nightSt = {
      repoRoot: repo,
      slug: "night-unit",
      mode: "night",
      status: "running",
      units: [{ id: "U1", status: "pending" }],
      readyParallelBatch: ["U1"],
    };
    fs.writeFileSync(statePath, JSON.stringify(nightSt), "utf8");
    const tsvPath = path.join(busDir, "decisions.tsv");
    fs.writeFileSync(tsvPath, "ts\tunit\tphase\tdecision\twhy\tevidence\tresult\n", "utf8");

    const c0 = evaluateNightContinuation({ busDir, cwd: repo, executionNum: 0 });
    assert.equal(c0.shouldContinue, true);
    assert.equal(c0.stagnantCount, 0);

    // 第一次纯追加日志 -> 给予 1 次豁免 (stagnantCount=0)
    fs.appendFileSync(tsvPath, "2026-12-03T00:00:00Z\tU1\tprobe\thyp1\tw\te\tpass\n", "utf8");
    const c1 = evaluateNightContinuation({ busDir, cwd: repo, executionNum: 1 });
    assert.equal(c1.shouldContinue, true);
    assert.equal(c1.stagnantCount, 0);

    // 连续第二次纯追加日志无代码/单元变化 -> 不再豁免，递增 stagnantCount
    fs.appendFileSync(tsvPath, "2026-12-03T00:01:00Z\tU1\tprobe\thyp2\tw\te\tpass\n", "utf8");
    const c2 = evaluateNightContinuation({ busDir, cwd: repo, executionNum: 2 });
    assert.equal(c2.stagnantCount, 1);
    fs.appendFileSync(tsvPath, "2026-12-03T00:02:00Z\tU1\tprobe\thyp3\tw\te\tpass\n", "utf8");
    const c3 = evaluateNightContinuation({ busDir, cwd: repo, executionNum: 3, maxStagnant: 2 });
    assert.equal(c3.shouldContinue, false);
    assert.equal(c3.transitionedToHandoff, false);

    // 达 maxContinuations -> 原子置为 handoff
    const cMax = evaluateNightContinuation({ busDir, cwd: repo, executionNum: 5, maxContinuations: 5 });
    assert.equal(cMax.shouldContinue, false);
    assert.equal(cMax.transitionedToHandoff, true);
    assert.equal(cMax.stopReason, "max_continuations_reached");
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).status, "handoff");

    // 4. assembleRoleBrief + verifyWorkerReceipt + renderCliHudSnapshot
    fs.writeFileSync(path.join(busDir, "plan.md"), "# Plan\n- 验收目标 A：实现幂等扣款\n", "utf8");
    const revBrief = assembleRoleBrief({
      role: "reviewer",
      repoRoot: repo,
      busDir,
      unit: { id: "U1", title: "扣款接口", files: ["src/pay.ts"] },
    });
    assert.match(revBrief.text, /\[zee-worker\]/);
    assert.match(revBrief.text, /npm publish/);
    assert.match(revBrief.text, /实现幂等扣款/);
    assert.match(revBrief.expectedReturn, /NEEDS_HUMAN_REVIEW/);

    // coder 未 commit 脏工作树触发告警，BLOCKED 态豁免
    fs.writeFileSync(path.join(repo, "dirty.js"), "export const d = 1;\n", "utf8");
    const badCoderReceipt = verifyWorkerReceipt({
      role: "coder",
      outputText: "finished\nReturn: STATUS: DONE | BRANCH: feat/x | HEAD_SHA: abc1234",
      worktreePath: repo,
    });
    assert.equal(badCoderReceipt.ok, false);
    assert.ok(badCoderReceipt.warnings.some((w) => /DIRTY_WORKTREE/.test(w)));

    const blockedCoderReceipt = verifyWorkerReceipt({
      role: "coder",
      outputText: "blocked\nReturn: STATUS: BLOCKED | BRANCH: feat/x | HEAD_SHA: abc1234 | UNCERTAINTIES: missing key",
      worktreePath: repo,
    });
    assert.equal(blockedCoderReceipt.ok, true);
    assert.equal(blockedCoderReceipt.status, "BLOCKED");

    const badRevReceipt = verifyWorkerReceipt({ role: "reviewer", outputText: "looks good to me" });
    assert.equal(badRevReceipt.ok, false);
    const humanRevReceipt = verifyWorkerReceipt({ role: "reviewer", outputText: "Return: VERDICT: NEEDS_HUMAN_REVIEW" });
    assert.equal(humanRevReceipt.ok, true);
    assert.equal(humanRevReceipt.verdict, "NEEDS_HUMAN_REVIEW");

    const hudLines = renderCliHudSnapshot({
      state: { ...nightSt, allRemainingBlocked: true, usage: { costUsd: 0.42 } },
      decisions: [{ unit: "U1", phase: "exec", decision: "retry", result: "blocked" }],
      events: [{ type: "night_handoff", stopReason: "all_remaining_units_blocked" }],
      maxWidth: 80,
    });
    assert.ok(hudLines.length >= 4);
    assert.match(hudLines.join("\n"), /ALL_REMAINING_BLOCKED/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(busDir, { recursive: true, force: true });
  }
});
