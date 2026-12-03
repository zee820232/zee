---
name: zee-arena
description: Zee 多模型竞速（移植自 pstack arena）：同一个任务让 2 个以上不同家族的模型各自在独立工作树里做一版，跨家族裁判按隐藏评分表盲评，选一版做底子再手工嫁接其他版本的亮点，最后实机验证。仅在用户显式调用 /zee-arena 时激活。
disable-model-invocation: true
---

# `/zee-arena` — 多家族竞速与嫁接

同一个任务交给多个不同家族的模型各做一版，裁判盲评，挑一版当底子，把别家真正更好的 1–2 处手工移植进来，再实机验证。**不做平均、不拼接**。

## 1. 定框

- **产物**：说清要交付的东西（一个页面、一个模块、一份设计文档、一个修复），以及验收口径。
- **评分表**：3–6 条可判定的标准（如“移动端无溢出”“状态只有一个 Owner”“新增公开 API 最少”）。评分表**不发给选手**，只给裁判。
- **选手**（至少 2 个异构家族）：`<ZEE_TOOL> resolve-model --role coder --allow-standalone` 得第 1 选手（`workhorse` 主选）；其 `backup`、`adversary` 槽位中家族不同的模型依次补位，按 `model` 去重。凑不齐时单家族换不同思考档位跑，报告首行标 `[单家族降级]`。
- 运行 `<ZEE_TOOL> doctor --repo <repoRoot>` 与 `<ZEE_TOOL> init-run <repoRoot> arena-<slug>`，把产物、评分表、选手写入 `<busDir>/plan.md`。

## 2. 扇出

同一条消息里并行派发全部选手，每人独立工作树：

| 宿主 | 派发方式 |
| :--- | :--- |
| Pi | `zee_subagent(role:"coder", provider, model, thinkingLevel, busDir, worktree:{repoRoot, slug:"arena-<slug>", lane:"cand-<n>", branch: "arena-<slug>-cand-<n>", baseRef:"HEAD"})`，省略 `timeoutMs` |
| AGY | `invoke_subagent(TypeName:"self", Workspace:"branch", Model:"inherit")`（单家族，首行标 `[单家族降级]`）；已在 `/swarm` 中可用 Gemini 4 异构面板 |
| T3 | `delegate_task(target: delegateTarget, isolation:"worktree")` |
| Codex / CC | 先 `<ZEE_TOOL> worktree-create <repoRoot> arena-<slug> cand-<n> HEAD`，再原生 subagent / `Agent` |

任务提示附 `skills/zee/worker.md` 与 `skills/zee/roles/coder.md`（UI 任务用 `roles/ui.md`）、产物描述与验收口径，并要求：在自己的工作树内完成并本地提交；返回 `工作树路径 / 提交 / 自测命令与结果 / 放弃过的方案及理由`。某选手失败或超时就按 N-1 继续，记录掉队。

## 3. 跨家族盲评

- `<ZEE_TOOL> resolve-model --role judge --author-family <主会话家族> --allow-standalone`，派 1 个只读裁判（附 `roles/judge.md`）。候选只用 `cand-1`、`cand-2` 这样的标签，不透露模型名。
- 裁判逐条按评分表打分，给出 `BASE` 推荐与可嫁接的 `GRAFT` 点。裁判不可用时跳过并在报告里写明。

## 4. 选底子

主会话自己把每一版从头读到尾，逐条打分（可与裁判不同，但要写理由）。同分时选**更容易继续扩展、公开 API 更小**的一版。

## 5. 嫁接

- 从每个落选版本最多取 1–2 处确实更好的做法，在底子上**手工**重写进去，保持整体一致；不整块复制。
- 各版本基本一致 = 共识，不嫁接。
- 各版本分歧大到无法比较 = 任务定义有问题，回到第 1 步重写产物描述或先 `/zee-reframe`，再重跑；不做折中平均。

## 6. 验证与收口

- 按 `skills/zee/playbooks/verify.md` 实跑（UI 改版必跑真实渲染 + 双视口 + `--fuzz`），并跑 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`。失败就回到第 5 步（嫁接引入）或第 1 步（底子本身不对）。
- 通过后在主工作区精确暂存提交，`<ZEE_TOOL> cleanup-worktrees <repoRoot> --prune-safe` 回收候选工作树（未合入的候选分支保留，报告里列出）。

## 输出（合成说明）

- **底子**：哪一版、为什么；裁判结论（或“已跳过”及原因）
- **嫁接**：每处来自哪一版、改了什么
- **放弃**：没采用的亮点及理由；掉队选手
- **验证**：命令与退出码；候选分支名，方便回看
