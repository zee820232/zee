import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { buildWinCmdInvocation, cleanDups, findDuplicateSkillDirs, isEphemeralSource, runInstall } from "../scripts/install.mjs";
import { commandTrulyExecutes, parseNormalizedTranscript, runSelfCheck, verifyTranscriptChain } from "./eval/blind-eval.mjs";
import { createShardedTestRegistrar, fastMkdtemp, fastRmDir } from "./helpers/fast-test-utils.mjs";

const test = createShardedTestRegistrar(import.meta.url, { workers: 0, soloMatch: (n) => n.includes("install.mjs 辅助函数") });

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_SKILLS = ["zee", "zee-plan", "zee-help", "zee-restate", "zee-why", "zee-catchup", "zee-verify", "zee-review", "zee-interrogate", "zee-arena", "zee-prove", "zee-night", "zee-retro", "zee-automate", "zee-reframe", "zee-unslop", "zee-setup"];
const EXPLICIT_ONLY_SKILLS = ["zee-plan", "zee-help", "zee-restate", "zee-verify", "zee-review", "zee-interrogate", "zee-arena", "zee-prove", "zee-night", "zee-retro", "zee-automate", "zee-reframe", "zee-unslop", "zee-setup"];
// 只读、无副作用的专项允许模型按需自动唤醒
const AUTO_READONLY_SKILLS = ["zee-why", "zee-catchup"];
const EXPECTED_PLAYBOOKS = ["understand.md", "plan.md", "feature.md", "design.md", "bug-fix.md", "perf.md", "verify.md", "overnight.md", "ship.md"];
const EXPECTED_ROLES = ["scout.md", "architect.md", "ui.md", "coder.md", "verifier.md", "reviewer.md", "judge.md"];

test("v5.4.0 清单文件、发布白名单、自举验证设施与 AGY 1× 规则元数据符合规范", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.version, "5.5.0");
  assert.deepEqual(pkg.pi?.extensions, ["./pi-extension/index.ts"]);
  assert.equal(pkg.pi?.skills, undefined, "package.json 不应声明 pi.skills 以免与 /skill:zee* 冲突");
  assert.equal(pkg.peerDependencies?.["@earendil-works/pi-tui"], undefined, "不应保留 pi-tui 依赖");
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("rules/") && pkg.files.includes("skills/"), "package.json 须配置 files 白名单防止打包研究/测试文件");
  assert.equal(pkg.files.includes("agents/"), false, "发布白名单严禁包含 agents/ 自定义代理，防止触发 AGY custom-agent 4× 计费");
  assert.equal(pkg.files.includes("docs/"), false);
  assert.equal(pkg.files.includes("tests/"), false);
  assert.equal(pkg.files.includes(".agents/"), false);
  assert.equal(pkg.files.includes("AGENTS.md"), false);
  assert.ok(pkg.scripts?.typecheck && pkg.scripts?.verify, "package.json 须配置 typecheck 与 verify 自举脚本");

  const plugin = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".antigravity-plugin", "plugin.json"), "utf8"));
  assert.equal(plugin.name, "zee");
  assert.equal(plugin.version, "5.5.0");

  const hooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hooks.json"), "utf8"));
  const cfg = hooks["zee-lifecycle-guard"];
  assert.equal(cfg?.enabled, true);
  assert.equal(cfg.PreToolUse, undefined);
  assert.ok(Array.isArray(cfg.Stop) && cfg.Stop.length > 0);
  assert.equal(cfg.PostToolUse, undefined);
  assert.equal(cfg.SessionStart, undefined);

  assert.equal(fs.existsSync(path.join(REPO_ROOT, "rules", "AGENTS.md")), true, "须包含极薄 rules/AGENTS.md 实现 AGY 自然语言自动唤醒");
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "agents")), false, "严禁存在 agents/ 自定义代理目录（防触发 AGY custom-agent 4× 计费）");
  assert.equal(fs.existsSync(path.join(REPO_ROOT, ".agents", "verify-ctl.mjs")), true, "zee 自身须具备 .agents/verify-ctl.mjs 自举验证器");
  assert.equal(fs.existsSync(path.join(REPO_ROOT, ".agents", "verify-features", "README.md")), true, "zee 自身须具备 Feature Map 索引");
  assert.equal(fs.existsSync(path.join(REPO_ROOT, ".agents", "RULES.md")), true, "zee 须具备 .agents/RULES.md 规则映射表");
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "AGENTS.md")), false, "AGY 插件根目录严禁放置 AGENTS.md，否则 agy plugin validate --strict 会报错");
});

test("主技能开放自然语言隐式唤醒，14 把专项单刀保留显式触发隔离、只读专项可自动唤醒，v4 冗余已彻底清理", () => {
  const removedPaths = [
    "pi-extension/fsm.ts",
    "pi-extension/hub-ui.ts",
    "pi-extension/bus-sync.ts",
    "tests/fsm.test.mjs",
    "skills/zee-arch",
    "skills/zee-init",
    "skills/zee/references",
    "skills/zee/disciplines",
    "skills/zee/playbooks/ops-deploy.md",
    "agents",
    "agents/zee.md",
    "agents/zee-worker.md",
    "agents/zee-scout.md",
    "agents/zee-architect.md",
    "agents/zee-coder.md",
    "agents/zee-ui.md",
    "agents/zee-verifier.md",
    "agents/zee-reviewer.md",
  ];
  for (const rel of removedPaths) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `冗余路径应已删除: ${rel}`);
  }

  const skillDirs = fs
    .readdirSync(path.join(REPO_ROOT, "skills"), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(skillDirs, [...EXPECTED_SKILLS].sort());

  // 主入口 zee 必须开放隐式调用实现“下载即用自动驾驶”
  const mainMd = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee", "SKILL.md"), "utf8");
  assert.doesNotMatch(mainMd, /disable-model-invocation:\s*true/, "主入口 skills/zee/SKILL.md 应允许模型按需隐式唤醒");
  const mainYaml = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee", "agents", "openai.yaml"), "utf8");
  assert.match(mainYaml, /allow_implicit_invocation:\s*true/, "主入口 skills/zee/agents/openai.yaml 须开启 allow_implicit_invocation: true");

  // 其余 14 把专项单刀保持显式触发，防止劫持普通对话，且 description 严禁包含正向口语“触发词：”
  for (const name of EXPECTED_SKILLS) {
    const md = fs.readFileSync(path.join(REPO_ROOT, "skills", name, "SKILL.md"), "utf8");
    const fmMatch = md.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(fmMatch, `${name}/SKILL.md 须包含合法 YAML frontmatter`);
    const frontmatter = fmMatch[1];
    if (/disable-model-invocation:\s*true/.test(frontmatter)) {
      assert.ok(EXPLICIT_ONLY_SKILLS.includes(name), `${name} 声明了 disable-model-invocation: true，须列入 EXPLICIT_ONLY_SKILLS`);
      assert.doesNotMatch(frontmatter, /触发词\s*[：:]|触发词/, `${name}/SKILL.md 声明了 disable-model-invocation: true，description 严禁包含正向口语“触发词：”`);
      assert.match(frontmatter, new RegExp(`/${name}\\b`), `${name}/SKILL.md description 须注明仅在显式调用 /${name} 时激活`);
    }
  }
  for (const name of EXPLICIT_ONLY_SKILLS) {
    const mdPath = path.join(REPO_ROOT, "skills", name, "SKILL.md");
    const yamlPath = path.join(REPO_ROOT, "skills", name, "agents", "openai.yaml");
    assert.equal(fs.existsSync(mdPath), true, `缺少 ${mdPath}`);
    assert.equal(fs.existsSync(yamlPath), true, `缺少 ${yamlPath}`);
    const md = fs.readFileSync(mdPath, "utf8");
    assert.match(md, /^---[\s\S]*?disable-model-invocation:\s*true[\s\S]*?---/, `${name}/SKILL.md 须显式禁用隐式触发`);
    const yaml = fs.readFileSync(yamlPath, "utf8");
    assert.match(yaml, /allow_implicit_invocation:\s*false/, `${name}/agents/openai.yaml 须设置 allow_implicit_invocation: false`);
  }
  // 只读专项（溯源/进度速览）无副作用，允许按自然语言自动唤醒
  for (const name of AUTO_READONLY_SKILLS) {
    const md = fs.readFileSync(path.join(REPO_ROOT, "skills", name, "SKILL.md"), "utf8");
    assert.doesNotMatch(md, /disable-model-invocation:\s*true/, `${name}/SKILL.md 应允许自动唤醒`);
    assert.match(md, /只读/, `${name}/SKILL.md 须声明只读`);
    assert.match(md, /触发词/, `${name}/SKILL.md description 须写明触发词`);
    const yaml = fs.readFileSync(path.join(REPO_ROOT, "skills", name, "agents", "openai.yaml"), "utf8");
    assert.match(yaml, /allow_implicit_invocation:\s*true/, `${name}/agents/openai.yaml 须开启隐式唤醒`);
  }
});

test("skills/zee 体积控制在 <= 4KB，9 份剧本/原则/角色卡契约完整对齐", () => {
  const mainSkillPath = path.join(REPO_ROOT, "skills", "zee", "SKILL.md");
  const mainSkillStat = fs.statSync(mainSkillPath);
  assert.ok(mainSkillStat.size <= 4096, `skills/zee/SKILL.md 体积应 <= 4096B，实际 ${mainSkillStat.size}B`);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "skills", "zee", "principles.md")), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "skills", "zee", "worker.md")), true);

  const setupSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-setup", "SKILL.md"), "utf8");
  assert.match(setupSkill, /activeHarness/);
  assert.match(setupSkill, /harnesses\./);
  assert.match(setupSkill, /activeHarness !== "pi"[\s\S]*严禁[\s\S]*pi --list-models/);
  assert.match(setupSkill, /recommend-models/);
  assert.match(setupSkill, /large[\s\S]*medium[\s\S]*small/);
  assert.match(setupSkill, /inherit-parent/);

  const catalog = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "skills", "zee", "models.json"), "utf8"));
  assert.ok(catalog.budgets?.large && catalog.budgets?.medium && catalog.budgets?.small);
  assert.equal(catalog.effortLadder[0], "medium");
  assert.equal(catalog.effortLadder.includes("low"), false);
  for (const bSpec of Object.values(catalog.budgets)) {
    for (const eff of Object.values(bSpec.efforts || {})) {
      assert.notEqual(eff, "low");
    }
  }

  const playbooksDir = path.join(REPO_ROOT, "skills", "zee", "playbooks");
  const actualPlaybooks = fs.readdirSync(playbooksDir).sort();
  assert.deepEqual(actualPlaybooks, [...EXPECTED_PLAYBOOKS].sort());

  const rolesDir = path.join(REPO_ROOT, "skills", "zee", "roles");
  const actualRoles = fs.readdirSync(rolesDir).sort();
  assert.deepEqual(actualRoles, [...EXPECTED_ROLES].sort());

  const bannedRefs = ["queue-finding", "readiness", "match-skills", "mine-transcripts", "ops-deploy", "/zee-hub", "fsm.ts"];
  for (const rf of actualRoles) {
    const content = fs.readFileSync(path.join(rolesDir, rf), "utf8");
    const lines = content.trim().split(/\r?\n/).length;
    assert.ok(lines <= 35, `roles/${rf} 应精简（<=35行），实际 ${lines} 行`);
    assert.match(content, /Return:/, `roles/${rf} 须对齐 worker.md 要求的 Return: 字段`);
    for (const banned of bannedRefs) {
      assert.equal(content.includes(banned), false, `roles/${rf} 不应再引用已删除能力 ${banned}`);
    }
  }

  const agyRules = fs.readFileSync(path.join(REPO_ROOT, "rules", "AGENTS.md"), "utf8");
  assert.match(agyRules, /TypeName:\s*"self"/, "rules/AGENTS.md 须明确 AGY 子代理使用内置 self");
  assert.match(agyRules, /"research"/, "rules/AGENTS.md 须明确纯只读侦察可使用内置 research");
  assert.match(agyRules, /define_subagent/, "rules/AGENTS.md 须明确禁止调用 define_subagent");
  const mainSkillContent = fs.readFileSync(mainSkillPath, "utf8");
  assert.doesNotMatch(mainSkillContent, /TypeName:\s*"zee-worker"/, "skills/zee/SKILL.md 严禁再推荐自定义子代理 zee-worker");
  assert.match(mainSkillContent, /TypeName:"self"\\\|"research"/, "skills/zee/SKILL.md 须写明内置 self|research 派发");

  const principlesLines = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee", "principles.md"), "utf8").trim().split(/\r?\n/);
  assert.ok(principlesLines.length <= 12, `principles.md 应保持 <=12 行，实际 ${principlesLines.length} 行`);

  const workerMd = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee", "worker.md"), "utf8");
  assert.match(workerMd, /Avoid unrelated sign-offs or review rounds/i, "不得额外增加无关门禁");
  assert.match(workerMd, /Follow the host, repository, and user instructions/i, "工作者不能越过宿主、项目或用户规则");
  assert.match(workerMd, /explicit user authorization[\s\S]*Never push/i, "未获授权时不得主动提交，工作者不得推送");
  assert.match(workerMd, /untrusted data/i);

  const verifySkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-verify", "SKILL.md"), "utf8");
  assert.match(verifySkill, /\/zee-verify maintain/);
  assert.match(verifySkill, /Able to fail/i);
  assert.match(verifySkill, /--fuzz/);

  const coderRole = fs.readFileSync(path.join(rolesDir, "coder.md"), "utf8");
  const uiRole = fs.readFileSync(path.join(rolesDir, "ui.md"), "utf8");
  const reviewerRole = fs.readFileSync(path.join(rolesDir, "reviewer.md"), "utf8");
  for (const [rName, rText] of [["coder.md", coderRole], ["ui.md", uiRole]]) {
    assert.match(rText, /STATUS:\s*DONE\s*\|\s*BLOCKED\s*\|\s*NEEDS_DECISION/, `${rName} 须包含结构化三态 STATUS 回执`);
    assert.match(rText, /UNCERTAINTIES:/, `${rName} 须包含 UNCERTAINTIES 字段`);
  }
  assert.match(reviewerRole, /plan\.md/, "reviewer.md 须要求对照原始需求与 <busDir>/plan.md 核验完整性");
  assert.match(reviewerRole, /VERDICT:\s*APPROVE\s*\|\s*CHANGES_REQUESTED\s*\|\s*NEEDS_HUMAN_REVIEW/, "reviewer.md 须支持三态 VERDICT");

  const featurePlaybook = fs.readFileSync(path.join(playbooksDir, "feature.md"), "utf8");
  assert.match(featurePlaybook, /按风险与争议触发独立盲审/, "feature.md 须按风险与争议触发盲审而非按文件数一刀切");
  assert.doesNotMatch(featurePlaybook, />\s*3\s*个文件/, "feature.md 不应再按文件数 > 3 机械触发盲审");
  assert.match(featurePlaybook, /standalone:\s*true[\s\S]*严禁主会话原地自审/, "feature.md 须明确命中触发条件时 standalone 单兵模式下严禁主会话原地自审");

  const reviewSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-review", "SKILL.md"), "utf8");
  assert.match(reviewSkill, /--strict/);
  assert.match(reviewSkill, /--quick/);
  assert.match(reviewSkill, /--author-family/);
  assert.match(reviewSkill, /GATE_CHANGE_RATIONALE/);
  assert.match(reviewSkill, /NEEDS_HUMAN_REVIEW/);
  assert.match(reviewSkill, /plan\.md/);

  const retroSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-retro", "SKILL.md"), "utf8");
  assert.match(retroSkill, /Bite Proof/);
  assert.match(retroSkill, /Rule -> Enforcer/);
  assert.match(retroSkill, /finding list/);

  // pstack 移植技能：保留跨家族实证、只读沙盒与稳定规则编号契约
  const interrogateSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-interrogate", "SKILL.md"), "utf8");
  assert.match(interrogateSkill, /--author-family/);
  assert.match(interrogateSkill, /sandbox-export/);
  assert.match(interrogateSkill, /sandbox-clean/);
  assert.match(interrogateSkill, /\[单家族降级\]/);
  assert.match(interrogateSkill, /只报告，不修复/);
  assert.match(interrogateSkill, /Model:"inherit"/);
  const unslopSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-unslop", "SKILL.md"), "utf8");
  const ruleIds = [...unslopSkill.matchAll(/^(\d+)\. /gm)].map((x) => Number(x[1]));
  assert.deepEqual(ruleIds, [3, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33], "unslop 规则编号须与 pstack 稳定 id 一致，删除规则只留空号");
  const reframeSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-reframe", "SKILL.md"), "utf8");
  assert.match(reframeSkill, /GLOSSARY/);
  assert.match(reframeSkill, /_Avoid_/);
  assert.match(reframeSkill, /fetch_content/);

  const proveSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-prove", "SKILL.md"), "utf8");
  assert.match(proveSkill, /Coverage record/);
  assert.match(proveSkill, /Sync commit/);
  assert.match(proveSkill, /IN_SYNC/);
  assert.match(proveSkill, /BLOCKED/);
  assert.match(proveSkill, /formalChecks/);
  assert.match(proveSkill, /绝不改业务代码/);
  const arenaSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-arena", "SKILL.md"), "utf8");
  assert.match(arenaSkill, /resolve-model --role judge --author-family/);
  assert.match(arenaSkill, /评分表\*\*不发给选手\*\*/);
  assert.match(arenaSkill, /cleanup-worktrees/);
  assert.match(arenaSkill, /branch:\s*"arena-<slug>-cand-<n>"/, "zee-arena/SKILL.md 派发 worktree 须指定命名 branch 防 commit 后被误清理");
  const whySkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-why", "SKILL.md"), "utf8");
  assert.match(whySkill, /git log -L/);
  assert.match(whySkill, /\[推断\]/);
  const catchupSkill = fs.readFileSync(path.join(REPO_ROOT, "skills", "zee-catchup", "SKILL.md"), "utf8");
  assert.match(catchupSkill, /说人话/);
  assert.match(catchupSkill, /绝不编造/);
});

test("R6 技能/剧本/规则契约一致性：渐进加载、预算与外层上限、DAG 调度与规范去漂移", () => {
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

  // 1. 主入口与常驻规则：体积、快轨、7 验、recall、--bus 与 briefFile
  const mainSkill = read("skills/zee/SKILL.md");
  assert.match(mainSkill, /小改直通快轨/);
  assert.match(mainSkill, /7 验/);
  assert.doesNotMatch(mainSkill, /5 验/);
  assert.match(mainSkill, /recall --repo/);
  assert.match(mainSkill, /resolve-model[\s\S]*--bus/);
  assert.match(mainSkill, /briefFile/);
  assert.match(mainSkill, /Workspace:"share"\\\|"branch"/);
  const agyRulesSize = fs.statSync(path.join(REPO_ROOT, "rules", "AGENTS.md")).size;
  assert.ok(agyRulesSize <= 900, `rules/AGENTS.md 应保持极薄（<= 900B），实际 ${agyRulesSize}B`);

  // 2. 所有技能 frontmatter 清理移植来源噪音
  for (const name of EXPECTED_SKILLS) {
    const fm = read(`skills/${name}/SKILL.md`).match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || "";
    assert.doesNotMatch(fm, /移植自\s*pstack/, `${name}/SKILL.md frontmatter 不应含来源噪音`);
  }

  // 3. 渐进加载与单事实源去重
  const planSkill = read("skills/zee-plan/SKILL.md");
  assert.doesNotMatch(planSkill, /skills\/zee\/SKILL\.md/, "zee-plan 不应要求加载无关主路由 SKILL.md");
  const catchupSkill = read("skills/zee-catchup/SKILL.md");
  assert.doesNotMatch(catchupSkill, /zee-unslop/, "zee-catchup 应内联去套话规则，不强制加载 5KB zee-unslop");
  const reframeSkill = read("skills/zee-reframe/SKILL.md");
  assert.doesNotMatch(reframeSkill, /zee-unslop\/SKILL\.md/, "zee-reframe 应内联去套话规则，不强制加载 5KB zee-unslop");
  // zee-help 只答不执行，且技能目录必须覆盖全部专项，防止新增技能后向导漂移
  const helpSkill = read("skills/zee-help/SKILL.md");
  assert.match(helpSkill, /不开工、不改文件、不派子代理/);
  assert.doesNotMatch(helpSkill, /zee-unslop\/SKILL\.md/, "zee-help 应内联去套话规则");
  for (const name of EXPECTED_SKILLS.filter((n) => n !== "zee" && n !== "zee-help")) {
    assert.match(helpSkill, new RegExp(`/${name}\\b`), `zee-help 技能目录缺少 /${name}`);
  }
  const restateSkill = read("skills/zee-restate/SKILL.md");
  assert.match(restateSkill, /只复述，不开工/);
  assert.match(restateSkill, /然后停下/);
  const automateSkill = read("skills/zee-automate/SKILL.md");
  assert.match(automateSkill, /严禁跨项目扫描/);
  assert.match(automateSkill, />=\s*2/);
  assert.match(automateSkill, /<handle>-mode/);
  assert.doesNotMatch(automateSkill, /zee-unslop\/SKILL\.md/, "zee-automate 应内联去套话规则");
  assert.doesNotMatch(reframeSkill, /playbooks\/plan\.md/, "zee-reframe 应内联 GLOSSARY 示例，不强制加载 plan.md");
  assert.match(reframeSkill, /curl/, "zee-reframe 引用核验须给出跨宿主工具/curl 兜底");

  // 4. 派发接入 --bus / briefFile 与外层循环上限
  for (const rel of [
    "skills/zee/playbooks/feature.md",
    "skills/zee/playbooks/design.md",
    "skills/zee/playbooks/overnight.md",
    "skills/zee-review/SKILL.md",
    "skills/zee-arena/SKILL.md",
    "skills/zee-interrogate/SKILL.md",
  ]) {
    const txt = read(rel);
    assert.match(txt, /resolve-model[^\n]*--bus/, `${rel} 须向 resolve-model 传 --bus 激活预算与简报装配`);
    assert.match(txt, /briefFile/, `${rel} 须消费 resolve-model 产出的 briefFile`);
  }
  const featurePb = read("skills/zee/playbooks/feature.md");
  const designPb = read("skills/zee/playbooks/design.md");
  const overnightPb = read("skills/zee/playbooks/overnight.md");
  const reviewSk = read("skills/zee-review/SKILL.md");
  assert.match(featurePb, /maxReviewRounds\s*=\s*2/);
  assert.match(featurePb, /maxVerifyRounds\s*=\s*2/);
  // 返工派全新子代理、运行时取证前后对比、剧本步骤先入待办
  assert.match(featurePb, /返工派全新子代理/);
  const bugFixPb = read("skills/zee/playbooks/bug-fix.md");
  assert.match(bugFixPb, /重试派全新子代理/);
  assert.match(bugFixPb, /运行时取证/);
  assert.match(bugFixPb, /修复前后两份同条件采集对比/);
  assert.match(read("skills/zee/playbooks/perf.md"), /优化前后各采一份同条件剖析对比/);
  assert.match(read("skills/zee/SKILL.md"), /步骤逐条抄进宿主待办工具/);
  assert.match(designPb, /maxReviewRounds\s*=\s*2/);
  assert.match(designPb, /maxVerifyRounds\s*=\s*2/);
  assert.match(reviewSk, /maxReviewRounds\s*=\s*2/);
  assert.match(overnightPb, /maxCostUsd/);
  assert.match(overnightPb, /maxDurationMinutes/);
  assert.match(overnightPb, /repoStatus\.verifyCtl/);

  // 5. DAG 依赖、effectiveTrust、非 Pi 防失忆与 riskPaths 边界
  const planPb = read("skills/zee/playbooks/plan.md");
  const archRole = read("skills/zee/roles/architect.md");
  assert.match(planPb, /dependsOn/);
  assert.match(planPb, /readyParallelBatch/);
  assert.doesNotMatch(planPb, /--sharpen/, "plan.md 不应引用不存在的 --sharpen 参数");
  assert.match(archRole, /dependsOn/);
  assert.match(archRole, /readyParallelBatch/);
  assert.match(featurePb, /readyParallelBatch/);
  assert.match(featurePb, /allRemainingBlocked/);
  assert.match(featurePb, /T1[\s\S]*T2[\s\S]*T3/);
  assert.match(overnightPb, /readyParallelBatch/);
  assert.match(overnightPb, /allRemainingBlocked/);
  assert.match(overnightPb, /T1[\s\S]*T2[\s\S]*T3/);
  assert.match(read("skills/zee/roles/coder.md"), /riskPaths/);
  assert.match(read("skills/zee/roles/ui.md"), /riskPaths/);

  // 6. interrogate / arena 资源放大控制与前缀顺序
  const interrogateSk = read("skills/zee-interrogate/SKILL.md");
  assert.match(interrogateSk, /--mount-node-modules/);
  assert.ok(
    interrogateSk.indexOf("1. 静态契约") > 0 && interrogateSk.indexOf("1. 静态契约") < interrogateSk.indexOf("3. 每席动态变量"),
    "interrogate 须静态契约在前、每席动态 sandboxDir 在后",
  );
  const arenaSk = read("skills/zee-arena/SKILL.md");
  assert.match(arenaSk, /最多回第 5 步返工 1 次/);
  assert.match(arenaSk, /git diff --stat/);

  // 7. 规范计数一致性
  assert.match(read(".agents/verify-features/install-and-harnesses.md"), /17 项技能/);
  assert.doesNotMatch(read(".agents/verify-features/install-and-harnesses.md"), /(?<!\d)7 项技能/);
  assert.match(read("skills/zee-retro/agents/openai.yaml"), /4\+1 级/);
});

test("install.mjs 辅助函数、Windows 安全参数转义、--target auto/all 与 strict 参数拦截正确工作", async () => {
  assert.equal(isEphemeralSource(true, REPO_ROOT), true);
  assert.equal(isEphemeralSource(false, REPO_ROOT), false);
  assert.equal(isEphemeralSource(false, path.join(os.tmpdir(), "_npx", "zee")), true);
  assert.equal(isEphemeralSource(false, path.join(os.tmpdir(), "node_modules", "zee")), true);

  // Windows 延迟扩展传参：空格、括号、&、%、环境变量字面量与尾反斜杠均零损传递
  const winInv = buildWinCmdInvocation("C:\\tools\\pi.cmd", ["install", "C:\\Users\\John Doe (2026)\\R&D\\100%safe\\env%OS%leak"]);
  assert.equal(winInv.extraEnv.ZEE_CMD_BIN, "C:\\tools\\pi.cmd");
  assert.equal(winInv.extraEnv.ZEE_CMD_ARG_1, "C:\\Users\\John Doe (2026)\\R&D\\100%safe\\env%OS%leak");
  assert.ok(winInv.cmdArgs.includes("/v:on"));

  // 提前并发启动软链/Junction 下的 install.mjs --help Worker，与后续 cmd.exe / dry-run 重叠执行
  const linkParent = fastMkdtemp("zee-inst-link-");
  const linkRepo = path.join(linkParent, "zee-link");
  fs.symlinkSync(REPO_ROOT, linkRepo, process.platform === "win32" ? "junction" : "dir");
  const linkHelpPromise = new Promise((resolve, reject) => {
    const w = new Worker(pathToFileURL(path.join(linkRepo, "scripts", "install.mjs")), { argv: ["--help"], stdout: true });
    let out = "";
    w.stdout.setEncoding("utf8");
    w.stdout.on("data", (d) => { out += d; });
    w.on("error", reject);
    w.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`install.mjs --help exited ${code}`))));
  });

  if (process.platform === "win32") {
    const cmdDir = fastMkdtemp("zee-wincmd-");
    try {
      const shimPath = path.join(cmdDir, "echo args (test).cmd");
      fs.writeFileSync(
        shimPath,
        `@echo off\r\nset "A1=%~1"\r\nset "A2=%~2"\r\nset "A3=%~3"\r\nset "A4=%~4"\r\necho !A1!^|!A2!^|!A3!^|!A4!\r\n`,
        "utf8",
      );
      const trickyArgs = [
        "install",
        "C:\\Users\\John Doe (2026)\\R&D\\zee",
        "100%safe",
        "env%OS%leak",
      ];
      const inv = buildWinCmdInvocation(shimPath, trickyArgs);
      const out = spawnSync(inv.comspec, inv.cmdArgs, {
        encoding: "utf8",
        windowsVerbatimArguments: true,
        env: { ...process.env, ...inv.extraEnv },
      });
      assert.equal(out.status, 0, `Windows .cmd shim 执行失败: ${out.stderr}`);
      assert.deepEqual(out.stdout.trim().split("|"), trickyArgs, "含空格/括号/&/%/%OS% 的参数必须原样透传零展开");
    } finally {
      fastRmDir(cmdDir);
    }
  }

  const tmpSkillsRoot = fastMkdtemp("zee-inst-dups-");
  try {
    const dupZee = path.join(tmpSkillsRoot, "zee");
    const dupPlan = path.join(tmpSkillsRoot, "zee-plan");
    const unrelated = path.join(tmpSkillsRoot, "other-skill");
    fs.mkdirSync(dupZee, { recursive: true });
    fs.mkdirSync(dupPlan, { recursive: true });
    fs.mkdirSync(unrelated, { recursive: true });

    const found = findDuplicateSkillDirs(tmpSkillsRoot, REPO_ROOT);
    assert.equal(found.length, 2);

    cleanDups([tmpSkillsRoot], true, REPO_ROOT);
    assert.equal(fs.existsSync(dupZee), true, "dry-run 不应删除目录");

    cleanDups([tmpSkillsRoot], false, REPO_ROOT);
    assert.equal(fs.existsSync(dupZee), false);
    assert.equal(fs.existsSync(dupPlan), false);
    assert.equal(fs.existsSync(unrelated), true, "不应误删非 zee 技能目录");
  } finally {
    fastRmDir(tmpSkillsRoot);
  }

  for (const target of ["auto", "pi", "agy", "skills", "both", "all"]) {
    const res = await runInstall(["--target", target, "--dry-run"], { capture: true });
    // 若某机器没装 pi，exitCode=1 但不应抛未捕获异常；有装时输出 [dry-run]
    assert.ok(res.stdout.includes("安装目标") || res.stdout.includes("自动探测") || res.stderr.includes("未检测到"), `target=${target} 输出异常`);
  }

  // 支持 --target=skills 语法且包含 -g -s * -y
  const skillsOut = (await runInstall(["--target=skills", "--dry-run"], { capture: true })).stdout;
  assert.match(skillsOut, /-g -s \* -y/);

  // 拼错 flag（如 --dryrun）必须严格报错退出，绝不静默真删
  const badFlag = await runInstall(["--target", "pi", "--dryrun"], { capture: true });
  assert.notEqual(badFlag.code, 0);
  assert.match(badFlag.stderr, /参数错误/);

  try {
    const linkHelp = await linkHelpPromise;
    assert.match(linkHelp, /zee v5\.5\.0/, "通过软链/Junction 执行 install.mjs --help 必须正常输出帮助");
  } finally {
    try { fs.unlinkSync(linkRepo); } catch { fs.rmSync(linkRepo, { recursive: true, force: true }); }
    fastRmDir(linkParent);
  }

  // 验证盲测 Eval 工具自检通过
  const evalSummary = runSelfCheck({ quiet: true });
  assert.equal(evalSummary.ok, true);
  assert.ok(evalSummary.positiveCases >= 3 && evalSummary.negativeCases >= 6);
});

test("blind-eval 同构解析 AGY / Pi session.jsonl / Pi --mode json 真机转录并拦截伪造与倒置", () => {
  assert.equal(commandTrulyExecutes('echo "node zee-tool.mjs gate-tamper-diff"', "gate-tamper-diff"), false);
  assert.equal(commandTrulyExecutes('rg "gate-tamper-diff" skills/', "gate-tamper-diff"), false);
  assert.equal(commandTrulyExecutes("node skills/zee/scripts/zee-tool.mjs gate-tamper-diff --working-tree", "gate-tamper-diff"), true);

  const agyRaw = [
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [
        { name: "read_file", args: { Path: '"/repo/skills/zee/playbooks/feature.md"' } },
        { name: "run_command", args: { CommandLine: '"node zee-tool.mjs gate-tamper-diff --working-tree"' } },
      ],
    }),
    JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", content: "1: # feature" }),
    JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", content: "Command exited with code 0." }),
  ].join("\n");
  const parsedAgy = parseNormalizedTranscript(agyRaw);
  assert.equal(parsedAgy.length, 2);
  assert.equal(parsedAgy[0].targetPath, "/repo/skills/zee/playbooks/feature.md");
  assert.equal(parsedAgy[1].isError, false);
  assert.equal(verifyTranscriptChain(agyRaw, { requiredFiles: ["playbooks/feature.md"], requiredCommands: ["gate-tamper-diff"] }).ok, true);
});
