---
name: zee-arena
description: Zee 多模型竞速：2 个以上异构家族各自在独立工作树实现，跨家族裁判按隐藏评分表盲评，选底子后手工嫁接亮点再实机验证。仅 /zee-arena 显式调用。
disable-model-invocation: true
---

# `/zee-arena` — 多家族竞速与嫁接

同一个任务交给多个不同家族的模型各做一版，裁判盲评，挑一版当底子，把别家真正更好的 1–2 处手工移植进来，再实机验证。**不做平均、不拼接**。

## 1. 定框

- **产物**：说清要交付的东西（一个页面、一个模块、一份设计文档、一个修复），以及验收口径。
- **评分表**：3–6 条可判定的标准（如“移动端无溢出”“状态只有一个 Owner”“新增公开 API 最少”）。评分表**不发给选手**，只给裁判。
- **总线与体检** 若尚无 `projectProfile`，先用 `<ZEE_TOOL> doctor --repo <repoRoot>`，再 `init-run <repoRoot> arena-<slug>`。公开的 `<busDir>/plan.md` 只写产物和公开验收条件。评分表和模型对应表留在候选者不可读的位置，无法隔离时说明盲评局限。
- **选手**（至少 2 个异构家族）：`<ZEE_TOOL> resolve-model --role coder --bus <busDir> --unit cand-1 --allow-standalone`（Pi 调 `zee_subagent` 时加 `--dry` 或传同 `--delegate-id` 防重复记账）得第 1 选手（`workhorse` 主选）与 `briefFile`；其 `backup`、`adversary` 槽位中家族不同的模型依次补位，按 `model` 去重。记录 `repoCommit`、`bundleDigest` 和实际模型、推理档位，归因时一次只变一个条件。凑不齐时单家族换不同思考档位跑，报告首行标 `[单家族降级]`。

## 2. 扇出

同一条消息里并行派发全部选手，每人独立工作树：

| 宿主 | 派发方式 |
| :--- | :--- |
| Pi | `zee_subagent(role:"coder", provider, model, thinkingLevel, busDir, worktree:{repoRoot, slug:"arena-<slug>", lane:"cand-<n>", branch: "arena-<slug>-cand-<n>", baseRef:"HEAD"})`，省略 `timeoutMs` |
| AGY | `invoke_subagent(TypeName:"self", Workspace:"branch", Model:"inherit")`（单家族，首行标 `[单家族降级]`）；已在 `/swarm` 中可用 Gemini 4 异构面板 |
| T3 | `delegate_task(target: delegateTarget, isolation:"worktree")` |
| Codex / CC | 先 `<ZEE_TOOL> worktree-create <repoRoot> arena-<slug> cand-<n> HEAD`，再原生 subagent / `Agent` |

任务提示按“静态契约在前、动态变量在后”顺序装配：直接消费 `briefFile`（无 `briefFile` 时附 `skills/zee/worker.md` 与 `skills/zee/roles/coder.md`，UI 任务用 `roles/ui.md`），后接产物描述、验收口径与独立分支信息，传递提交与推送的授权范围。仅在用户明确授权时提交，工作者不推送。返回 `工作树路径 / 差异与新增文件或获准的提交 / 自测命令与结果 / 放弃过的方案及理由`。某选手失败或超时就按 N-1 继续，记录掉队。

## 3. 跨家族盲评

- `<ZEE_TOOL> resolve-model --role judge --author-family <主会话家族> --bus <busDir> --unit judge --allow-standalone`（Pi 侧加 `--dry` 或同 `delegateId`），派 1 个只读裁判消费 `briefFile`。候选只用 `cand-1`、`cand-2` 标签，不透露模型名。
- 先用相同输入和独立验收排除不符合公开条件的版本，超时或未交付仍计入总数。仅当主观差异会改变选择时，把前两名交换顺序再盲评一次。赢家翻转则记平局，以可复验证据决定 `BASE` 和 `GRAFT`。裁判不可用时报告缺口。

## 4. 选底子

主会话先读每个候选的 `git diff --stat` 与裁判标注的 `BASE`/`GRAFT` 关键行段，仅精读排名前 1–2 名候选的完整改动（禁止把全部 N 版大文件整份塞入主会话上下文），逐条核对打分（可与裁判不同，但要写理由）。同分时选**更容易继续扩展、公开 API 更小**的一版。

## 5. 嫁接

- 从每个落选版本最多取 1–2 处确实更好的做法，在底子上**手工**重写进去，保持整体一致；不整块复制。
- 各版本基本一致 = 共识，不嫁接。
- 各版本分歧大到无法比较 = 任务定义有问题，停损交由用户重定产物描述或先 `/zee-reframe`，不做折中平均。

## 6. 验证与收口

- 按 `skills/zee/playbooks/verify.md` 实跑（UI 改版必跑真实渲染 + 双视口 + `--fuzz`），并跑 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`。若嫁接引入失败，**最多回第 5 步返工 1 次**；仍失败或属底子缺陷时立即停损并汇报人工（禁止自动重跑整轮第 1 步陷入死循环）。
- 通过后保留差异和实测证据。仅在用户明确授权后按范围暂存、提交或推送。确认无待交接的改动后用 `<ZEE_TOOL> cleanup-worktrees <repoRoot> --prune-safe` 回收候选工作树（未合入的候选分支保留，报告里列出）。

## 输出（合成说明）

- **底子**：哪一版、为什么；裁判结论（或“已跳过”及原因）
- **嫁接**：每处来自哪一版、改了什么
- **放弃**：没采用的亮点及理由；掉队选手
- **验证**：命令与退出码；候选分支名，方便回看
