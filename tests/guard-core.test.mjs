import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RUNS_ROOT,
  assembleRoleBrief,
  checkBudgetGate,
  checkProjectDenyCommands,
  clearGuardCaches,
  enforcePiRoleTools,
  evaluateDestructiveCommand,
  evaluateNightContinuation,
  extractModelFamily,
  getAllNestedCommands,
  getInvalidProjectConfigWarning,
  getRunsRoot,
  isAllowedZeeTmpPath,
  isProtectedGateOrRiskPath,
  isReadOnlyRoleWriteAllowed,
  isWriteAllowedUnderGate,
  normalizeCutoffRatio,
  readProjectConfigCached,
  resolveDefaultMaxDelegates,
  stripHeredocBodies,
  tokenizeShell,
  verifyWorkerReceipt,
} from "../skills/zee/scripts/lib/guard-core.mjs";
import { renderCliHudSnapshot } from "../skills/zee/scripts/lib/hud-render.mjs";
import { recordModelCooldown } from "../skills/zee/scripts/lib/provider-health.mjs";
import {
  appendBusEvent,
  clearRepoCaches,
  detectHostConversationId,
  isWorktreeActiveLocked,
  redactSensitiveText,
  repoKeyCandidates,
  repoKeyFor,
  resolveGitRoot,
  resolveRealPath,
} from "../skills/zee/scripts/lib/repo-utils.mjs";
import {
  addDelegateUsage,
  countDelegateDispatch,
  createRunStateIfAbsent,
  getNightStaleMs,
  hasRunState,
  isDelegateCounted,
  isRunningNightRun,
  isRunStale,
  listRunEntries,
  matchesRunConversation,
  pickLatestRun,
  readRunState,
  releaseDelegateDispatch,
  runStatePath,
  withRunStateLock,
} from "../skills/zee/scripts/lib/run-store.mjs";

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

test("evaluateDestructiveCommand 拦截项目根、包装前缀、find、双引号替换、heredoc 正文与 mirror 推送，且防误拦", () => {
  const repo = makeTempRepo();
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
    const sub = path.join(repo, "packages", "web");
    fs.mkdirSync(sub, { recursive: true });
    const repoSlash = repo.replace(/\\/g, "/");
    const mustBlock = [
      "rm -rf ./*",
      "rm -rf *",
      "rm -rf .",
      `rm -rf "${repoSlash}"`,
      `cd .. && rm -rf ${path.basename(repo)}`,
      'rm -rf "$PWD"',
      "rm -rf ${PWD}/*",
      'command rm -rf "$HOME"',
      "exec rm -rf ~",
      "nohup rm -rf ~",
      "time rm -rf ~",
      "nice -n 5 rm -rf ~",
      "timeout -s KILL 30 rm -rf ~",
      'find "$HOME" -delete',
      "find ~ -exec rm -rf {} +",
      "find . -delete",
      "find / -mindepth 1 -delete",
      'echo "$(rm -rf "$HOME")"',
      'cat <<EOF\n$(rm -rf "$HOME")\nEOF',
      "cat <<EOF > note.md\n'`rm -rf ~`'\nEOF",
      "bash <<'EOF'\nrm -rf \"$HOME\"\nEOF",
      "cat <<'EOF' | sudo bash -s\nrm -rf ~\nEOF",
      "psql <<'SQL'\nDROP DATABASE prod;\nSQL",
      "git push --mirror origin",
    ];
    if (process.platform === "win32") mustBlock.push("rm -rf /c/", "rm -rf /c/Windows", "rm -rf /cygdrive/c/Users");
    for (const cmd of mustBlock) assert.ok(evaluateDestructiveCommand(cmd, repo), `必须拦截: ${cmd}`);
    assert.ok(evaluateDestructiveCommand("rm -rf ./*", sub), "会话目录本身也受保护");
    assert.ok(evaluateDestructiveCommand("rm -rf ../..", sub), "会话目录的祖先（仓库根）受保护");

    const mustAllow = [
      "rm -rf ./dist",
      "rm -rf dist/*",
      "rm -rf node_modules",
      "rm -rf ../other-worktree",
      "cd dist && rm -rf ./*",
      "find . -name '*.pyc' -delete",
      "find . -type d -empty -delete",
      "find ~ -name '*.tmp' -delete",
      "git push --all origin",
      "command -v rm",
      "echo '$(rm -rf ~)'",
      "cat <<EOF > note.md\nrm -rf ~ 只是文本\nEOF",
      "cat <<'EOF'\n$(rm -rf ~)\nEOF",
      "bash scripts/build.sh <<EOF\nrm -rf ~\nEOF",
      'psql -c "SELECT 1" | grep "DROP DATABASE prod"',
    ];
    for (const cmd of mustAllow) assert.equal(evaluateDestructiveCommand(cmd, repo), null, `不得误拦: ${cmd}`);

    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "zee.project.json"), JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");
    assert.ok(checkProjectDenyCommands("bash <<'EOF'\nnpm publish\nEOF", repo));
    assert.ok(checkProjectDenyCommands("timeout 60 npm publish", repo));
    assert.ok(checkProjectDenyCommands('echo "$(npm publish)"', repo));
    assert.equal(checkProjectDenyCommands("cat <<'EOF' > RELEASE.md\nnpm publish\nEOF", repo), null);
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

test("Batch R1: getRunsRoot / resolveDefaultMaxDelegates / readProjectConfigCached / resolveGitRoot 缓存与 worktree 回归", () => {
  const prevRunsRoot = process.env.ZEE_RUNS_ROOT;
  const customRuns = makeTempRepo();
  const repo = makeTempRepo();
  const worktreeParent = makeTempRepo();
  const nonGitDir = makeTempRepo();
  try {
    // 1. ZEE_RUNS_ROOT 动态覆盖 getRunsRoot() 并生效于读写白名单守卫
    process.env.ZEE_RUNS_ROOT = customRuns;
    assert.equal(getRunsRoot(), path.resolve(customRuns));
    const isolatedBusFile = path.join(customRuns, "run-isolated", "report.md");
    assert.equal(isReadOnlyRoleWriteAllowed(isolatedBusFile, repo), true);
    assert.equal(isWriteAllowedUnderGate(isolatedBusFile, repo, "review"), true);

    delete process.env.ZEE_RUNS_ROOT;
    assert.equal(getRunsRoot(), path.join(os.homedir(), ".local", "state", "zee", "runs"));

    // 2. resolveDefaultMaxDelegates 统一默认配额（night: 12 / 其余: 40）并在 checkBudgetGate 中生效
    assert.equal(resolveDefaultMaxDelegates("night"), 12);
    assert.equal(resolveDefaultMaxDelegates("NIGHT"), 12);
    assert.equal(resolveDefaultMaxDelegates("standard"), 40);
    assert.equal(resolveDefaultMaxDelegates(""), 40);
    assert.equal(resolveDefaultMaxDelegates(undefined), 40);

    const now = Date.now();
    const nightOk = checkBudgetGate(null, {
      now,
      state: { mode: "night", createdAt: new Date(now).toISOString(), delegatesDispatched: 11 },
    });
    assert.equal(nightOk.metrics.maxDelegates, 12);
    assert.equal(nightOk.allowed, true);
    assert.equal(nightOk.warning, true);

    const nightBlocked = checkBudgetGate(null, {
      now,
      state: { mode: "night", createdAt: new Date(now).toISOString(), delegatesDispatched: 12 },
    });
    assert.equal(nightBlocked.metrics.maxDelegates, 12);
    assert.equal(nightBlocked.allowed, false);

    const stdOk = checkBudgetGate(null, {
      now,
      state: { mode: "standard", createdAt: new Date(now).toISOString(), delegatesDispatched: 12 },
    });
    assert.equal(stdOk.metrics.maxDelegates, 40);
    assert.equal(stdOk.allowed, true);
    assert.equal(stdOk.warning, false);

    const stdBlocked = checkBudgetGate(null, {
      now,
      state: { mode: "standard", createdAt: new Date(now).toISOString(), delegatesDispatched: 40 },
    });
    assert.equal(stdBlocked.metrics.maxDelegates, 40);
    assert.equal(stdBlocked.allowed, false);

    // 3. readProjectConfigCached mtime 缓存命中、变更失效、非法 JSON 与 clearGuardCaches()
    clearGuardCaches();
    const projFile = path.join(repo, ".agents", "zee.project.json");
    assert.equal(readProjectConfigCached(projFile), null);

    fs.mkdirSync(path.dirname(projFile), { recursive: true });
    fs.writeFileSync(projFile, JSON.stringify({ denyCommands: ["npm publish"], riskPaths: ["src/core/"] }), "utf8");
    const cfg1 = readProjectConfigCached(projFile);
    const cfg2 = readProjectConfigCached(projFile);
    assert.deepEqual(cfg1, { denyCommands: ["npm publish"], riskPaths: ["src/core/"] });
    assert.equal(cfg1, cfg2, "相同 mtime/size 应命中缓存对象");

    // 修改文件并推进 mtime，应立即刷新缓存
    fs.writeFileSync(projFile, JSON.stringify({ denyCommands: ["npm publish", "deploy-prod"] }), "utf8");
    const futureSec = (Date.now() + 5000) / 1000;
    fs.utimesSync(projFile, futureSec, futureSec);
    const cfg3 = readProjectConfigCached(projFile);
    assert.deepEqual(cfg3, { denyCommands: ["npm publish", "deploy-prod"] });
    assert.notEqual(cfg3, cfg1);

    clearGuardCaches();
    const cfg4 = readProjectConfigCached(projFile);
    assert.deepEqual(cfg4, cfg3);
    assert.notEqual(cfg4, cfg3, "clearGuardCaches 后应重新读取磁盘");

    fs.writeFileSync(projFile, "{ invalid json", "utf8");
    const futureSec2 = (Date.now() + 10000) / 1000;
    fs.utimesSync(projFile, futureSec2, futureSec2);
    assert.equal(readProjectConfigCached(projFile), null);

    // 恢复合法配置用于后续性能检查
    fs.writeFileSync(projFile, JSON.stringify({ denyCommands: ["npm publish"] }), "utf8");
    const futureSec3 = (Date.now() + 15000) / 1000;
    fs.utimesSync(projFile, futureSec3, futureSec3);

    // 4. resolveGitRoot 快速路径、worktree gitfile 回退、clearRepoCaches() 与高频热路径性能
    clearRepoCaches();
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    const subDir = path.join(repo, "packages", "api");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "index.js"), "export const ok = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    assert.equal(resolveGitRoot(subDir), resolveRealPath(repo));
    assert.equal(resolveGitRoot(path.join(subDir, "index.js")), resolveRealPath(repo));
    assert.equal(isAllowedZeeTmpPath(path.join(repo, "src", "evil.ts"), subDir, resolveRealPath(repo)), false);
    assert.equal(isAllowedZeeTmpPath(path.join(os.tmpdir(), "zee-ok-r1", "note.md"), subDir, resolveRealPath(repo)), true);

    // worktree (.git 为文件而非目录) 应回退 git rev-parse 并准确返回 worktree 根路径
    const wtDir = path.join(worktreeParent, "wt-branch");
    execFileSync("git", ["worktree", "add", "-q", "-b", "wt-r1", wtDir], { cwd: repo });
    const wtSubDir = path.join(wtDir, "packages", "api");
    assert.equal(fs.lstatSync(path.join(wtDir, ".git")).isFile(), true);
    assert.equal(resolveGitRoot(wtSubDir), resolveRealPath(wtDir));

    // non-git -> git init + clearRepoCaches()
    assert.equal(resolveGitRoot(nonGitDir), null);
    execFileSync("git", ["init", "-q"], { cwd: nonGitDir });
    clearRepoCaches();
    assert.equal(resolveGitRoot(nonGitDir), resolveRealPath(nonGitDir));

    // 高频 checkProjectDenyCommands 热路径应走缓存，无反复 git 子进程开销
    const t0 = performance.now();
    for (let i = 0; i < 50; i++) {
      assert.equal(checkProjectDenyCommands("npm run test", subDir), null);
    }
    const avgMs = (performance.now() - t0) / 50;
    assert.ok(avgMs < 2.0, `缓存命中后 checkProjectDenyCommands 平均耗时应远低于 2ms/call，实际 ${avgMs.toFixed(3)}ms`);
  } finally {
    if (prevRunsRoot === undefined) delete process.env.ZEE_RUNS_ROOT;
    else process.env.ZEE_RUNS_ROOT = prevRunsRoot;
    clearRepoCaches();
    clearGuardCaches();
    try {
      execFileSync("git", ["worktree", "prune"], { cwd: repo, stdio: "ignore" });
    } catch {}
    fs.rmSync(customRuns, { recursive: true, force: true });
    fs.rmSync(worktreeParent, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("evaluateDestructiveCommand 拦截删除远端受保护主干分支", () => {
  const repo = makeTempRepo();
  try {
    for (const cmd of [
      "git push --delete origin main",
      "git push origin --delete main",
      "git push -d origin master",
      "git push origin :main",
      "git push origin :refs/heads/main",
      "git push origin +:main",
      "git push -fd origin main",
      'bash -c "git push origin --delete main"',
    ]) {
      assert.ok(evaluateDestructiveCommand(cmd, repo), `必须拦截: ${cmd}`);
    }
    for (const cmd of [
      "git push origin --delete feature/x",
      "git push origin :feature/x",
      "git push -d origin v1.0.0",
      "git push origin main",
      "git push -u origin feature/x",
      "git push origin main:main",
    ]) {
      assert.equal(evaluateDestructiveCommand(cmd, repo), null, `不得误拦: ${cmd}`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("evaluateNightContinuation 把反复修改同一文件、在未跟踪目录里新增文件算作进展", () => {
  const repo = makeTempRepo();
  const busDir = makeTempRepo();
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "z@e.c"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "z"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "impl.ts"), "export const step = 0;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
    fs.writeFileSync(
      path.join(busDir, "state.json"),
      JSON.stringify({ repoRoot: repo, slug: "night-e2", mode: "night", status: "running", units: [{ id: "U1", status: "running" }] }),
      "utf8",
    );
    const evaluate = (n) => evaluateNightContinuation({ busDir, cwd: repo, executionNum: n, maxStagnant: 2 });

    // 1. 每轮都改同一个已跟踪文件的内容：状态行一直是 " M impl.ts"，但每轮都有真实进展
    for (let step = 1; step <= 3; step++) {
      fs.writeFileSync(path.join(repo, "impl.ts"), `export const step = ${step};\n`, "utf8");
      const res = evaluate(step);
      assert.equal(res.shouldContinue, true, `第 ${step} 轮修改了文件内容，不得判为停滞`);
      assert.equal(res.stagnantCount, 0);
    }

    // 2. 在同一个未跟踪目录里继续新增文件：普通 status 只显示 "?? notes/"
    fs.mkdirSync(path.join(repo, "notes"), { recursive: true });
    fs.writeFileSync(path.join(repo, "notes", "a.md"), "a\n", "utf8");
    assert.equal(evaluate(4).stagnantCount, 0);
    fs.writeFileSync(path.join(repo, "notes", "b.md"), "b\n", "utf8");
    assert.equal(evaluate(5).stagnantCount, 0, "未跟踪目录里新增文件应算作进展");

    // 3. 内容完全不变（原样重写）仍算停滞
    fs.writeFileSync(path.join(repo, "impl.ts"), "export const step = 3;\n", "utf8");
    assert.equal(evaluate(6).stagnantCount, 1, "原样重写不算进展");
    const stalled = evaluate(7);
    assert.equal(stalled.shouldContinue, false);
    assert.equal(stalled.stopReason, "stagnant_side_effects");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(busDir, { recursive: true, force: true });
  }
});

test("assembleRoleBrief 给审查员写明作者与审查模型家族", () => {
  const cross = assembleRoleBrief({ role: "reviewer", authorFamily: "claude", reviewerFamily: "auto/gpt-6-astra" });
  assert.match(cross.text, /## 跨家族审查上下文/);
  assert.match(cross.text, /作者模型家族：claude/);
  assert.match(cross.text, /本次审查模型家族：openai/);
  assert.match(cross.text, /不要标 `\[单家族降级\]`/);

  for (const brief of [
    assembleRoleBrief({ role: "judge", authorFamily: "claude", reviewerFamily: "claude-sonnet-5-5" }),
    assembleRoleBrief({ role: "reviewer", authorFamily: "claude", reviewerFamily: "openai", singleFamilyDegraded: true }),
    assembleRoleBrief({ role: "adversary", authorFamily: "claude" }),
  ]) {
    assert.match(brief.text, /## 跨家族审查上下文/);
    assert.match(brief.text, /报告首行标 `\[单家族降级\]`/);
  }
  assert.match(assembleRoleBrief({ role: "reviewer", authorFamily: "claude" }).text, /本次审查模型家族：未知/);

  // 角色卡 reviewer.md 里提到了这一段的名字，所以只检查段落标题
  assert.doesNotMatch(assembleRoleBrief({ role: "reviewer" }).text, /## 跨家族审查上下文/);
  assert.doesNotMatch(
    assembleRoleBrief({ role: "coder", authorFamily: "claude", reviewerFamily: "openai" }).text,
    /## 跨家族审查上下文/,
  );
});

test("isWorktreeActiveLocked：CLI 与 Pi 共用同一套锁判断", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-wt-lock-"));
  const wt = path.join(dir, "lane");
  const lockPath = `${wt}.zee-lock.json`;
  const writeLock = (data) => fs.writeFileSync(lockPath, JSON.stringify(data), "utf8");
  const ago = (ms) => new Date(Date.now() - ms).toISOString();
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const prevTtl = process.env.ZEE_WORKTREE_LOCK_TTL_MS;
  delete process.env.ZEE_WORKTREE_LOCK_TTL_MS;
  try {
    assert.equal(isWorktreeActiveLocked(wt), false, "没有锁文件");
    writeLock({ pid: process.pid, createdAt: ago(1000) });
    assert.equal(isWorktreeActiveLocked(wt), true, "持有者存活");
    writeLock({ pid: deadPid, createdAt: ago(1000) });
    assert.equal(isWorktreeActiveLocked(wt), false, "持有者已退出");
    writeLock({ role: "coder", createdAt: ago(60 * 1000) });
    assert.equal(isWorktreeActiveLocked(wt), true, "没有 pid 的锁在 2h 内视为占用");
    writeLock({ role: "coder", createdAt: ago(3 * 60 * 60 * 1000) });
    assert.equal(isWorktreeActiveLocked(wt), false, "没有 pid 的锁超过 2h 视为过期");
    writeLock({ pid: process.pid, createdAt: ago(13 * 60 * 60 * 1000) });
    assert.equal(isWorktreeActiveLocked(wt), false, "超过 TTL（默认 12h）时即使 PID 存活也视为过期");
    process.env.ZEE_WORKTREE_LOCK_TTL_MS = String(30 * 1000);
    writeLock({ role: "coder", createdAt: ago(60 * 1000) });
    assert.equal(isWorktreeActiveLocked(wt), false, "没有 pid 的锁也受 TTL 限制");
    fs.writeFileSync(lockPath, "{broken", "utf8");
    assert.equal(isWorktreeActiveLocked(wt), false, "锁文件损坏");
  } finally {
    if (prevTtl === undefined) delete process.env.ZEE_WORKTREE_LOCK_TTL_MS;
    else process.env.ZEE_WORKTREE_LOCK_TTL_MS = prevTtl;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateDestructiveCommand 跟踪 pushd、chdir、Push-Location 之后的目录", () => {
  const repo = makeTempRepo();
  const name = path.basename(repo);
  try {
    for (const cmd of [
      `pushd .. && rm -rf ${name}`,
      `chdir .. && rm -rf ${name}`,
      `Push-Location ..; Remove-Item -Recurse -Force ${name}`,
      `Push-Location -Path:..; Remove-Item -Recurse -Force ${name}`,
      `cd -P .. && rm -rf ${name}`,
    ]) {
      assert.ok(evaluateDestructiveCommand(cmd, repo), `必须拦截: ${cmd}`);
    }
    fs.mkdirSync(path.join(repo, "dist"), { recursive: true });
    for (const cmd of [
      "pushd dist && rm -rf ./*",
      "Push-Location dist; Remove-Item -Recurse -Force ./*",
      // pushd -n 只改目录栈，不切目录
      `pushd -n .. && rm -rf ${name}`,
    ]) {
      assert.equal(evaluateDestructiveCommand(cmd, repo), null, `不得误拦: ${cmd}`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("run-store：三种会话匹配规则、派发账本与用量累加", () => {
  const st = (conversationId) => (conversationId === undefined ? {} : { conversationId });
  // [请求会话, 运行会话, owner, visible, reminder]
  const cases = [
    ["", undefined, true, true, true],
    ["", "s1", false, true, true],
    [undefined, "s1", false, true, true],
    ["s1", undefined, false, true, false],
    ["s1", "s1", true, true, true],
    ["s1", "s2", false, false, false],
    ["  s1 ", " s1 ", true, true, true],
    ["s1", 42, false, true, false],
    ["", 42, true, true, true],
  ];
  for (const [cid, stateCid, owner, visible, reminder] of cases) {
    const label = `请求=${JSON.stringify(cid)} 运行=${JSON.stringify(stateCid)}`;
    assert.equal(matchesRunConversation(st(stateCid), cid, "owner"), owner, `owner ${label}`);
    assert.equal(matchesRunConversation(st(stateCid), cid, "visible"), visible, `visible ${label}`);
    assert.equal(matchesRunConversation(st(stateCid), cid, "reminder"), reminder, `reminder ${label}`);
  }
  assert.equal(matchesRunConversation({ conversationId: "s1" }, ""), false, "默认按 owner 规则");
  assert.throws(() => matchesRunConversation({}, "", "loose"), /未知的会话匹配规则/);

  assert.equal(isRunningNightRun({ mode: "NIGHT", status: "Running" }), true, "mode 与 status 不区分大小写");
  assert.equal(isRunningNightRun({ mode: "night", status: "planned" }), false);
  assert.equal(isRunningNightRun({ status: "running" }), false);
  assert.equal(isRunStale({ tsMs: 0 }, 1000, 5000), true);
  assert.equal(isRunStale({ tsMs: 4500 }, 1000, 5000), false);
  assert.equal(isRunStale({ tsMs: 0 }, 0, 5000), false, "maxAgeMs 为 0 时不过期");
  assert.equal(isRunStale({ tsMs: NaN }, 1000, 5000), false);
  const ordered = [{ slug: "a", tsMs: 5 }, { slug: "b", tsMs: 9 }, { slug: "c", tsMs: 9 }];
  assert.equal(pickLatestRun(ordered).slug, "b", "时间相同时先扫描到的胜出");
  assert.equal(pickLatestRun(ordered, (e) => e.slug !== "b").slug, "c");
  assert.equal(pickLatestRun(ordered, () => false), null);

  const state = { delegatesDispatched: 0, countedDelegateIds: ["", 7, "a"] };
  assert.equal(isDelegateCounted(state, " a "), true);
  assert.equal(countDelegateDispatch(state, "a"), false, "同一 delegateId 不重复计数");
  assert.equal(state.delegatesDispatched, 0);
  assert.equal(countDelegateDispatch(state, "b"), true);
  assert.deepEqual(state.countedDelegateIds, ["a", "b"], "计数时过滤非字符串与空 ID");
  assert.equal(state.delegatesDispatched, 1);
  const noIdState = { delegatesDispatched: 3 };
  assert.equal(countDelegateDispatch(noIdState, ""), true);
  assert.equal(noIdState.delegatesDispatched, 4);
  assert.equal("countedDelegateIds" in noIdState, false, "没有 delegateId 时不写 countedDelegateIds");
  for (let i = 0; i < 205; i++) countDelegateDispatch(state, `d${i}`);
  assert.equal(state.countedDelegateIds.length, 200, "countedDelegateIds 最多保留 200 个");
  assert.equal(state.countedDelegateIds.at(-1), "d204");
  assert.equal(state.delegatesDispatched, 206);
  assert.equal(releaseDelegateDispatch(state, "d204"), true);
  assert.equal(state.delegatesDispatched, 205);
  assert.equal(isDelegateCounted(state, "d204"), false);
  assert.equal(releaseDelegateDispatch(state, "d204"), false, "已撤销的 delegateId 不能再撤销");
  assert.equal(releaseDelegateDispatch(state, ""), false);
  const floorState = { delegatesDispatched: 0, countedDelegateIds: ["x"] };
  assert.equal(releaseDelegateDispatch(floorState, "x"), true);
  assert.equal(floorState.delegatesDispatched, 0, "计数不低于 0");

  const usageState = { usage: { costUsd: 0.1, inputTokens: 5, extra: "keep" } };
  addDelegateUsage(usageState, { cost: 0.2000004, input: 10, output: 20, cacheRead: 3, cacheWrite: 2, turns: 4 });
  addDelegateUsage(usageState, { cost: "x", input: "7" });
  assert.deepEqual(usageState.usage, {
    costUsd: 0.3,
    inputTokens: 22,
    outputTokens: 20,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
    totalTokens: 42,
    turns: 4,
    extra: "keep",
  });
});

test("run-store：state.json 只在锁内重读后写入，缺失、损坏与重复创建都有确定结果", () => {
  const busDir = fs.mkdtempSync(path.join(os.tmpdir(), "zee-run-store-"));
  const lockPath = () => `${runStatePath(busDir)}.lock`;
  try {
    assert.equal(hasRunState(busDir), false);
    assert.equal(readRunState(busDir), null);
    assert.equal(withRunStateLock(busDir, () => "ran"), null, "state.json 缺失时不调用回调");
    assert.equal(withRunStateLock(busDir, () => "ran", { missing: false }), false);

    const first = createRunStateIfAbsent(busDir, () => ({ runId: "r1", status: "initialized" }));
    assert.deepEqual(first, { state: { runId: "r1", status: "initialized" }, created: true });
    const second = createRunStateIfAbsent(busDir, () => ({ runId: "r2" }));
    assert.equal(second.created, false);
    assert.equal(second.state.runId, "r1", "已存在时不覆盖");
    assert.equal(hasRunState(busDir), true);

    const before = fs.readFileSync(runStatePath(busDir), "utf8");
    assert.equal(withRunStateLock(busDir, (st) => st.runId), "r1");
    assert.equal(fs.readFileSync(runStatePath(busDir), "utf8"), before, "不调用 commit 就不写");
    const written = withRunStateLock(busDir, (st, commit) => {
      st.status = "running";
      return commit();
    });
    assert.equal(written.status, "running");
    assert.ok(Date.parse(written.updatedAt) > 0, "commit 写入 updatedAt");
    assert.deepEqual(readRunState(busDir), written);
    withRunStateLock(busDir, (_st, commit) => commit({ runId: "r1", replaced: true }));
    assert.equal(readRunState(busDir).replaced, true, "commit 可以写入新对象");
    assert.equal(fs.existsSync(lockPath()), false, "锁文件已释放");

    fs.writeFileSync(runStatePath(busDir), "[1,2]", "utf8");
    assert.equal(readRunState(busDir), null, "数组不是合法状态");
    fs.writeFileSync(runStatePath(busDir), "{broken", "utf8");
    assert.equal(readRunState(busDir), null);
    assert.throws(() => withRunStateLock(busDir, () => "ran"), SyntaxError, "锁内读到损坏的 JSON 时抛错");
    assert.equal(fs.existsSync(lockPath()), false, "抛错后锁文件也已释放");
  } finally {
    fs.rmSync(busDir, { recursive: true, force: true });
  }
});

test("run-store：listRunEntries 按仓库与 git 根列出运行，跳过损坏条目与不是目录的仓库键", () => {
  const prevRunsRoot = process.env.ZEE_RUNS_ROOT;
  const prevStale = process.env.ZEE_NIGHT_STALE_MS;
  const runsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zee-run-store-runs-"));
  const repo = makeTempRepo();
  const outsider = makeTempRepo();
  try {
    process.env.ZEE_RUNS_ROOT = runsRoot;
    assert.equal(getRunsRoot(), path.resolve(runsRoot), "guard-core 再导出的 getRunsRoot 读取 ZEE_RUNS_ROOT");
    process.env.ZEE_NIGHT_STALE_MS = "5000";
    assert.equal(getNightStaleMs(), 5000);
    process.env.ZEE_NIGHT_STALE_MS = "abc";
    assert.equal(getNightStaleMs(), 24 * 60 * 60 * 1000);

    execFileSync("git", ["init", "-q"], { cwd: repo });
    const sub = path.join(repo, "packages", "web");
    fs.mkdirSync(sub, { recursive: true });
    clearRepoCaches();
    const repoDir = path.join(runsRoot, repoKeyFor(repo));
    const writeRun = (slug, content) => {
      fs.mkdirSync(path.join(repoDir, slug), { recursive: true });
      fs.writeFileSync(path.join(repoDir, slug, "state.json"), typeof content === "string" ? content : JSON.stringify(content), "utf8");
    };
    const iso = (agoMs) => new Date(Date.now() - agoMs).toISOString();
    writeRun("older", { slug: "older", status: "running", updatedAt: iso(60_000) });
    writeRun("newer", { slug: "newer", status: "running", createdAt: iso(1_000) });
    writeRun("array", "[1]");
    writeRun("broken", "{broken");
    writeRun("no-ts", { slug: "no-ts", status: "planned" });
    fs.mkdirSync(path.join(repoDir, "no-state"), { recursive: true });
    fs.writeFileSync(path.join(runsRoot, repoKeyFor(outsider)), "not a dir", "utf8");

    const fromSub = listRunEntries({ repoPaths: [sub] });
    assert.deepEqual(
      fromSub.map((e) => e.slug).sort(),
      ["newer", "no-ts", "older"],
      "子目录经 git 根找到运行，跳过损坏与缺失 state.json 的条目",
    );
    assert.deepEqual(listRunEntries({ repoPaths: [sub], includeGitRoot: false }), [], "不含 git 根时子目录找不到运行");
    assert.equal(listRunEntries({ repoPaths: [repo, sub, repo] }).length, 3, "同一运行目录只出现一次");
    assert.equal(listRunEntries({ all: true }).length, 3, "all 扫描全部仓库并跳过不是目录的仓库键");
    assert.deepEqual(listRunEntries({ repoPaths: [outsider] }), []);
    const byslug = Object.fromEntries(fromSub.map((e) => [e.slug, e]));
    assert.equal(byslug.newer.tsMs, Date.parse(byslug.newer.state.createdAt), "没有 updatedAt 时用 createdAt");
    assert.equal(byslug["no-ts"].tsMs, fs.statSync(byslug["no-ts"].statePath).mtimeMs, "没有时间字段时用 state.json 的修改时间");
    assert.equal(byslug.older.runDir, path.join(repoDir, "older"));
  } finally {
    if (prevRunsRoot === undefined) delete process.env.ZEE_RUNS_ROOT;
    else process.env.ZEE_RUNS_ROOT = prevRunsRoot;
    if (prevStale === undefined) delete process.env.ZEE_NIGHT_STALE_MS;
    else process.env.ZEE_NIGHT_STALE_MS = prevStale;
    fs.rmSync(runsRoot, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(outsider, { recursive: true, force: true });
  }
});

test("run-store：strict 模式把运行目录读失败报出来，默认模式跳过", () => {
  const prevRoot = process.env.ZEE_RUNS_ROOT;
  const runsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zee-runstore-strict-"));
  const repo = makeTempRepo();
  const other = makeTempRepo();
  const originalReaddir = fs.readdirSync;
  try {
    process.env.ZEE_RUNS_ROOT = runsRoot;
    const repoDir = path.join(runsRoot, repoKeyFor(repo));
    fs.mkdirSync(path.join(repoDir, "r1"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "r1", "state.json"), JSON.stringify({ status: "running", updatedAt: new Date().toISOString() }));
    assert.equal(listRunEntries({ repoPaths: [repo], strict: true }).length, 1);

    // 模拟权限不足：CLI 必须报错，不能当成“没有运行”
    fs.readdirSync = function (target, ...rest) {
      if (path.resolve(String(target)) === path.resolve(repoDir)) {
        const err = new Error(`EACCES: permission denied, scandir '${target}'`);
        err.code = "EACCES";
        throw err;
      }
      return originalReaddir.call(this, target, ...rest);
    };
    assert.deepEqual(listRunEntries({ repoPaths: [repo] }), []);
    assert.throws(() => listRunEntries({ repoPaths: [repo], strict: true }), /EACCES/);
    assert.throws(() => listRunEntries({ all: true, strict: true }), /EACCES/);
    fs.readdirSync = originalReaddir;

    // 仓库键不存在或是文件时，strict 模式同样跳过
    assert.deepEqual(listRunEntries({ repoPaths: [other], strict: true }), []);
    fs.writeFileSync(path.join(runsRoot, repoKeyFor(other)), "not a dir", "utf8");
    assert.deepEqual(listRunEntries({ repoPaths: [other], strict: true }), []);
  } finally {
    fs.readdirSync = originalReaddir;
    if (prevRoot === undefined) delete process.env.ZEE_RUNS_ROOT; else process.env.ZEE_RUNS_ROOT = prevRoot;
    for (const dir of [runsRoot, repo, other]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("shell 守卫语料：evaluateDestructiveCommand 对固化语料的判定保持不变", () => {
  const fixture = JSON.parse(
    fs.readFileSync(new URL("./fixtures/shell-guard-corpus.json", import.meta.url), "utf8"),
  );
  const { allow, block, win32Block } = fixture.destructive;
  // 语料里的 `cd .. && rm -rf zee` 依赖仓库目录名为 zee
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "zee-shell-corpus-"));
  const repo = path.join(parent, "zee");
  try {
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    for (const cmd of allow) {
      assert.equal(evaluateDestructiveCommand(cmd, repo), null, `不得误拦: ${cmd}`);
    }
    for (const cmd of block) {
      assert.ok(evaluateDestructiveCommand(cmd, repo), `必须拦截: ${cmd}`);
    }
    for (const cmd of win32Block) {
      const hit = Boolean(evaluateDestructiveCommand(cmd, repo));
      if (process.platform === "win32") assert.ok(hit, `Windows 上必须拦截: ${cmd}`);
    }
    assert.equal(allow.length + block.length + win32Block.length, 139);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("项目配置：zee.project.json 缺失、损坏、类型异常时 denyCommands、riskPaths、简报与缓存保持不变", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "zee-proj-cfg-"));
  try {
    const bodies = {
      broken: "{",
      empty: "",
      null: "null",
      array: "[]",
      number: "42",
      emptyObj: "{}",
      valid: JSON.stringify({ denyCommands: ["npm publish"], riskPaths: ["secret/**"], trustLevel: "T3" }),
      typeWrong: JSON.stringify({ denyCommands: "npm publish", riskPaths: "secret/**" }),
    };
    const projDir = (name) => path.join(parent, name);
    const projFile = (name) => path.join(projDir(name), ".agents", "zee.project.json");
    for (const name of [...Object.keys(bodies), "none", "dir"]) {
      for (const sub of ["secret", "docs", ".agents"]) fs.mkdirSync(path.join(projDir(name), sub), { recursive: true });
      fs.writeFileSync(path.join(projDir(name), "secret", "a.txt"), "x", "utf8");
    }
    for (const [name, body] of Object.entries(bodies)) fs.writeFileSync(projFile(name), body, "utf8");
    fs.mkdirSync(projFile("dir"));
    clearGuardCaches();
    const briefSection = (d) => {
      const text = assembleRoleBrief({ role: "coder", repoRoot: d }).text;
      const idx = text.indexOf("## 项目安全与门禁红线");
      return idx < 0 ? null : text.slice(idx).split("\n\n")[0];
    };

    for (const name of ["none", "dir", "broken", "empty", "null", "array", "number", "emptyObj", "typeWrong"]) {
      const d = projDir(name);
      assert.equal(checkProjectDenyCommands("npm publish --dry-run", d), null, `${name}: denyCommands`);
      assert.equal(isProtectedGateOrRiskPath(path.join(d, "secret", "a.txt"), d), null, `${name}: riskPaths`);
      assert.equal(briefSection(d), null, `${name}: 简报`);
    }
    for (const name of ["none", "dir", "broken", "empty", "null", "array", "number"]) {
      assert.equal(readProjectConfigCached(projFile(name)), null, `${name}: 读取`);
    }
    assert.deepEqual(readProjectConfigCached(projFile("emptyObj")), {});
    assert.deepEqual(readProjectConfigCached(projFile("typeWrong")), JSON.parse(bodies.typeWrong));

    const v = projDir("valid");
    assert.equal(
      checkProjectDenyCommands("npm publish --dry-run", v),
      '命中项目安全红线（.agents/zee.project.json denyCommands: "npm publish"），已硬拦截该命令。',
    );
    assert.equal(checkProjectDenyCommands("npm test", v), null);
    assert.deepEqual(isProtectedGateOrRiskPath(path.join(v, "secret", "a.txt"), v), {
      protected: true,
      ruleId: "riskPath:secret/**",
      relPath: "secret/a.txt",
    });
    assert.equal(isProtectedGateOrRiskPath(path.join(v, "docs", "x.md"), v), null);
    assert.equal(
      briefSection(v),
      "## 项目安全与门禁红线 (.agents/zee.project.json)\n- 严禁执行命令 (denyCommands): npm publish\n- 受保护高敏路径 (riskPaths): secret/**",
    );

    // 缓存：删除后返回 null，重建后读到新内容；按插入顺序最多保留 128 条
    const vf = projFile("valid");
    fs.rmSync(vf);
    assert.equal(readProjectConfigCached(vf), null);
    fs.writeFileSync(vf, JSON.stringify({ trustLevel: "T2" }), "utf8");
    assert.deepEqual(readProjectConfigCached(vf), { trustLevel: "T2" });
    clearGuardCaches();
    const lruDir = path.join(parent, "lru");
    fs.mkdirSync(lruDir);
    const lruFiles = Array.from({ length: 129 }, (_, i) => {
      const f = path.join(lruDir, `${i}.json`);
      fs.writeFileSync(f, JSON.stringify({ i }), "utf8");
      return f;
    });
    const first = lruFiles.slice(0, 128).map((f) => readProjectConfigCached(f));
    assert.equal(readProjectConfigCached(lruFiles[0]), first[0], "恰好 128 条时最早的一条仍在缓存中");
    assert.deepEqual(readProjectConfigCached(lruFiles[128]), { i: 128 });
    assert.equal(readProjectConfigCached(lruFiles[1]), first[1], "第 129 条只淘汰一条");
    const reread = readProjectConfigCached(lruFiles[0]);
    assert.deepEqual(reread, { i: 0 });
    assert.notEqual(reread, first[0], "第 129 条淘汰最早插入的一条（命中缓存不调整顺序），重新读盘");
  } finally {
    clearGuardCaches();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("项目配置损坏时 fail-closed 拦截、主会话告警、UTF-8 BOM 读取与 cutoffRatio 统一边界", () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "zee-proj-failclosed-"));
  try {
    const mkRepo = (name, body, asDir = false) => {
      const dir = path.join(parent, name);
      fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "app.js"), "console.log(1);\n", "utf8");
      const cfgPath = path.join(dir, ".agents", "zee.project.json");
      if (asDir) fs.mkdirSync(cfgPath);
      else if (body !== null) fs.writeFileSync(cfgPath, body, "utf8");
      return dir;
    };

    clearGuardCaches();

    // 1. 损坏、非对象、非普通文件、字段类型错：子代理 failClosedOnInvalidConfig=true 硬拦截，主会话 getInvalidProjectConfigWarning 告警
    const badCases = [
      ["brokenJson", "{"],
      ["emptyFile", ""],
      ["nullRoot", "null"],
      ["arrayRoot", "[]"],
      ["riskPathsString", JSON.stringify({ riskPaths: "secret/**" })],
      ["denyCommandsString", JSON.stringify({ denyCommands: "npm publish" })],
      ["dirConfig", null, true],
    ];
    for (const [name, body, asDir] of badCases) {
      const repo = mkRepo(name, body, Boolean(asDir));
      const target = path.join(repo, "src", "app.js");
      const hit = isProtectedGateOrRiskPath(target, repo, { failClosedOnInvalidConfig: true });
      assert.equal(hit?.protected, true, `${name}: riskPath 应 fail-closed 拦截`);
      assert.equal(hit?.ruleId, "gate:project-policy-invalid", `${name}: ruleId`);
      const deny = checkProjectDenyCommands("echo ok", repo, { failClosedOnInvalidConfig: true });
      assert.ok(deny && deny.includes(".agents/zee.project.json"), `${name}: denyCommands 应 fail-closed 拦截`);
      const warn = getInvalidProjectConfigWarning(repo);
      assert.ok(warn && warn.includes("[zee 配置告警]"), `${name}: 应产生配置告警`);
    }

    // 2. 缺失或合法配置（含 UTF-8 BOM）：不误拦普通路径和普通命令，且 BOM 配置规则生效
    const missingRepo = mkRepo("missing", null);
    assert.equal(isProtectedGateOrRiskPath(path.join(missingRepo, "src", "app.js"), missingRepo, { failClosedOnInvalidConfig: true }), null);
    assert.equal(checkProjectDenyCommands("echo ok", missingRepo, { failClosedOnInvalidConfig: true }), null);
    assert.equal(getInvalidProjectConfigWarning(missingRepo), null);

    const bomRepo = mkRepo(
      "bomValid",
      `\uFEFF${JSON.stringify({ denyCommands: ["npm publish"], riskPaths: ["secret/**"] })}`,
    );
    fs.mkdirSync(path.join(bomRepo, "secret"), { recursive: true });
    fs.writeFileSync(path.join(bomRepo, "secret", "key.txt"), "k", "utf8");
    assert.equal(getInvalidProjectConfigWarning(bomRepo), null);
    assert.equal(isProtectedGateOrRiskPath(path.join(bomRepo, "src", "app.js"), bomRepo, { failClosedOnInvalidConfig: true }), null);
    assert.equal(
      isProtectedGateOrRiskPath(path.join(bomRepo, "secret", "key.txt"), bomRepo, { failClosedOnInvalidConfig: true })?.ruleId,
      "riskPath:secret/**",
    );
    assert.match(checkProjectDenyCommands("npm publish", bomRepo, { failClosedOnInvalidConfig: true }) || "", /denyCommands/);

    // 3. cutoffRatio 统一边界：非正数与非法值回退 0.7，正数钳制在 0.5..0.95
    assert.equal(normalizeCutoffRatio(undefined), 0.7);
    assert.equal(normalizeCutoffRatio(0), 0.7);
    assert.equal(normalizeCutoffRatio(-0.2), 0.7);
    assert.equal(normalizeCutoffRatio("bad"), 0.7);
    assert.equal(normalizeCutoffRatio(0.3), 0.5);
    assert.equal(normalizeCutoffRatio(0.8), 0.8);
    assert.equal(normalizeCutoffRatio(0.99), 0.95);

    const now = Date.now();
    const gateLow = checkBudgetGate(null, {
      now,
      state: { createdAt: new Date(now).toISOString(), delegatesDispatched: 4, budget: { maxDelegates: 10, cutoffRatio: 0.3 } },
    });
    assert.equal(gateLow.metrics.cutoffRatio, 0.5);
    assert.equal(gateLow.metrics.cutoffAt, 5);
    assert.equal(gateLow.warning, false);

    const gateNeg = checkBudgetGate(null, {
      now,
      state: { createdAt: new Date(now).toISOString(), delegatesDispatched: 6, budget: { maxDelegates: 10, cutoffRatio: -0.2 } },
    });
    assert.equal(gateNeg.metrics.cutoffRatio, 0.7);
    assert.equal(gateNeg.metrics.cutoffAt, 7);
    assert.equal(gateNeg.warning, false);
  } finally {
    clearGuardCaches();
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test("审查 r6/cfg 回归：绝对路径包装器、PowerShell 反斜杠重定向、配置数组元素类型、.agents 目录保护", async () => {
  const { extractShellRedirectTargets, stripLeadingEnvAssignments } = await import("../skills/zee/scripts/lib/shell-parse.mjs");
  // 包装器按命令名识别，带路径与 .exe 后缀也剥离
  assert.deepEqual(stripLeadingEnvAssignments(tokenizeShell("/usr/bin/timeout 30 cp a b")), ["cp", "a", "b"]);
  assert.deepEqual(stripLeadingEnvAssignments(tokenizeShell("/usr/bin/env FOO=1 /usr/bin/sudo -u x rm f")), ["rm", "f"]);
  assert.deepEqual(stripLeadingEnvAssignments(tokenizeShell("C:/tools/nohup.exe touch f")), ["touch", "f"]);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "zee-r6-gc-"));
  try {
    assert.ok(evaluateDestructiveCommand("/usr/bin/sudo rm -rf /", tmp), "绝对路径 sudo 包装的删根命令必须拦截");
    assert.ok(evaluateDestructiveCommand("/usr/bin/timeout 5 rm -rf /", tmp), "绝对路径 timeout 包装的删根命令必须拦截");
    // 反斜杠只在后面跟 shell 特殊字符时才是转义；PowerShell 路径分隔符保留
    assert.deepEqual(extractShellRedirectTargets(String.raw`'changed' > .agents\zee.project.json`), [String.raw`.agents\zee.project.json`]);
    assert.deepEqual(extractShellRedirectTargets(String.raw`echo x > a\ b.txt`), ["a b.txt"]);
    assert.deepEqual(extractShellRedirectTargets(String.raw`echo x > "C:\dir\o.txt"`), [String.raw`C:\dir\o.txt`]);

    // 配置数组元素必须是非空字符串，否则按配置损坏处理
    fs.mkdirSync(path.join(tmp, ".agents"), { recursive: true });
    const cfg = path.join(tmp, ".agents", "zee.project.json");
    for (const body of ['{"riskPaths":[123]}', '{"riskPaths":[{"path":"src"}]}', '{"denyCommands":[null]}', '{"denyCommands":["ok", {"c":1}]}', '{"riskPaths":["  "]}']) {
      fs.writeFileSync(cfg, body, "utf8");
      clearGuardCaches();
      assert.ok(getInvalidProjectConfigWarning(tmp), `${body} 应告警`);
      const hit = isProtectedGateOrRiskPath("src/a.ts", tmp, { failClosedOnInvalidConfig: true });
      assert.equal(hit?.ruleId, "gate:project-policy-invalid", `${body} 子代理应硬拦截`);
      assert.match(checkProjectDenyCommands("echo ok", tmp, { failClosedOnInvalidConfig: true }) || "", /CONFIG_INVALID_SCHEMA|字符串/);
    }
    fs.writeFileSync(cfg, '{"riskPaths":["src/core"],"denyCommands":["npm publish"]}', "utf8");
    clearGuardCaches();
    assert.equal(getInvalidProjectConfigWarning(tmp), null);
    // 删除或移走 .agents 目录会让配置变成"缺失"，目录本身按门禁配置保护
    for (const p of [".agents", ".agents/", "sub/.agents"]) {
      assert.equal(isProtectedGateOrRiskPath(p, tmp)?.ruleId, "gate:project-policy", `${p} 应受保护`);
    }
    assert.equal(isProtectedGateOrRiskPath(".agents-old", tmp), null);
    assert.equal(isProtectedGateOrRiskPath("src/app.ts", tmp), null);
  } finally {
    clearGuardCaches();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
