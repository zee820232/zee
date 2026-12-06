# 剧本：新功能与迭代开发 (`feature`)

适用场景：明确的新特性开发、全栈联调、中型模块扩展、从 `plan.md` 自动直通进入施工。

## 执行步骤
1. **查体检、信任分级与总线**：若本会话已跑 `<ZEE_TOOL> doctor --repo <repoRoot>` 直接复用 `projectProfile`（禁止重复执行），否则运行一次读取 `projectProfile`（免猜包管理器、测试/Lint/构建命令）；按 `effectiveTrust` 分级执行（`T1` 禁无人值守自动提交且关键写前确认，`T2` 常规自动驾驶并补齐可验证测试，`T3` 允许全自动过夜与 `--fuzz`）；若从规划延续则读 `<busDir>/plan.md` 与 `state.json`；若目录无 `.git` 或 `hasHeadCommit: false`，先跑 `<ZEE_TOOL> init-run <repoRoot> <slug> --ensure-git` 建立基线。
2. **契约先行**：跨前后端或跨模块改动先在 `plan.md` 锁定数据结构、公开接口与验收口径，避免并发互踩。
3. **按 DAG 就绪波次并发，禁止重复建 worktree**：
   - **单模块/小改**：主厨直接施工 + 立刻跑语法检查与窄单测（0 子代理）。
   - **≥2 个互不重叠单元**：优先按 `update-state` 返回的 `readyParallelBatch`（基于各 unit 的 `dependsOn` 与 `files`）分波派发；若 `allRemainingBlocked: true` 立即停损转交人工。派发前运行 `<ZEE_TOOL> resolve-model --role <role> --bus <busDir> --unit <id> --allow-standalone`（Pi 调 `zee_subagent` 时加 `--dry` 或传相同 `--delegate-id` 防重复记账），子代理直接消费返回的 `briefFile` 免手读 `worker.md`/`roles/*.md`。Pi 下用 `zee_subagent` 声明式 `worktree` 并行派发 `coder`/`ui`，T3 用 `delegate_task(isolation:"worktree")`，AGY 用 `invoke_subagent(TypeName:"self", Workspace:"share", Model:"inherit")`（纯只读侦察用 `TypeName:"research"`，严禁自定义 Agent），**勿提前手调 `worktree-create`**；仅无内置隔离的宿主才先手调 `worktree-create`。
4. **集成验收、外层上限与独立盲审**：
   - 合入变更并补齐外部行为回归单测（拒绝锁死内部实现的同义反复废测）；
   - 若项目已有 `.agents/verify-ctl.mjs` 直接实跑；若缺失，纯库类跑原生 `projectProfile.detectedCmds.test`，Web/CLI/服务类的 0→1 或核心新功能按 `verify.md` (`init`) 自动自举轻量 `.agents/verify-ctl.mjs` 并跑通；
   - **按风险与争议触发独立盲审**（常规确定性改动跑通实测后由主会话核对 diff 直接收口，**不按文件数一刀切拉盲审**）：仅当命中以下任一条件时，派独立 `reviewer` 实证对抗审查（`resolve-model --role reviewer --bus <busDir> --unit review --author-family <fam> --allow-standalone`，Pi 侧加 `--dry` 或透传 `delegateId`）——① 触及 `riskPaths` 或核心安全/门禁/资金/持久化删除逻辑；② 涉及并发、状态机、架构重设计或存在方案争议（2-Shape 取舍）；③ 多单元并行合流、0→1 建项或过夜无人值守；④ 用户显式要求审查。命中触发条件时，即使处于 `standalone: true` 单兵模式，也必须拉起全新干净上下文子代理（AGY `invoke_subagent(TypeName:"self", Model:"inherit")`、Pi `zee_subagent`、T3 `delegate_task`）首行标 `[单家族降级]` 独立盲审，严禁主会话原地自审。外层验证与审查返工硬上限：`maxVerifyRounds = 2`、`maxReviewRounds = 2`，超限立即停损转交人工拍板。
   - **返工派全新子代理**：验证或审查打回的单元，不续用原施工子代理（它带着上一轮的错误前提）；重新 `resolve-model` 派发全新子代理，任务里附原始 brief、上一轮报告与失败证据（命令、报错原文、审查条目）。
5. **落袋收口、非 Pi 防失忆检查点与园艺记账**：
   - 跑 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`（纯新增测试归 `testFilesAdded` 不误报，若 `requiresCountersign: true` 须核查 `GATE_CHANGE_RATIONALE:`）；
   - 审查或施工发现的非阻断 P2 坏味道/缺失 Seam，用 `<ZEE_TOOL> finding add --repo <repoRoot> --pattern <slug> --summary "<摘要>"` 入园艺队列，**不扩 scope 顺手大改**；
   - 允许提交上下文下主测跑绿先 `update-state`、`log-decision` 与小步 `git commit` 落袋（非 Pi 宿主每完成一个单元或遇到上下文压缩后，立即回读 `<busDir>/state.json` 与 `plan.md` 防失忆），最后 `cleanup-worktrees <repoRoot> --prune-safe` 清理已合入工作树。
   - **形式化保鲜**：`projectProfile.formalChecks[]` 中 `status` 为 `stale` / `unknown-commit` / `no-sync-commit` 的校验，收口前按 `../../zee-prove/SKILL.md` B 节复核并把结局（`IN_SYNC`/`UPDATED`/`BUG`/`BLOCKED`）写进交付；新增钱、权限、幂等、并发类承诺而无校验时，只记 `finding add --pattern formal-candidate`，由用户决定是否 `/zee-prove`。
