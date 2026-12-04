---
name: zee-interrogate
description: Zee 多家族对抗拷问：多个异构 adversary 各自在隔离沙盒里设法打破当前改动或设计，只保留主会话复跑实证的发现，只报告不修复。仅 /zee-interrogate 显式调用。
disable-model-invocation: true
---

# `/zee-interrogate` — 多家族实证对抗拷问

多个 adversary 设法打破一次改动或一份设计，只有被真实运行证明的发现才能留下。**只报告，不修复**（修复交给 `/zee` 的 `bug-fix.md`）。全程只读仓库，复现只在 `/tmp/zee-*` 沙盒里进行。

## 1. 圈定范围与意图

- **范围**：用户点名的文件、提交或设计文档；未点名时为当前分支相对基线分支 merge-base 到工作区（含未提交改动）的全部 diff。
- **意图**：用自己的话复述这次改动要达成的目标与要解决的问题，依据用户消息、提交信息和 PR 描述。意图不清时**不反问**，选最可能的解读并标 `[推断]`，在输出里写明。
- 若本会话未跑 `<ZEE_TOOL> doctor --repo <repoRoot>` 先跑一次取 `projectProfile`（已跑直接复用），再 `<ZEE_TOOL> init-run <repoRoot> interrogate-<slug>` 拿 `busDir`。

## 2. 选席位（至少 2 个异构家族）

1. `<ZEE_TOOL> resolve-model --role reviewer --author-family <作者家族> --bus <busDir> --unit seat-1 --allow-standalone`（Pi 调 `zee_subagent` 时加 `--dry` 或传同 `--delegate-id` 防重复记账）得第 1 席（`adversary` 主选）与 `briefFile`。
2. 其 `backup` 若家族不同于作者且不同于第 1 席，作第 2 席；否则依次取 `fast`、`workhorse` 槽位中家族不同于作者的模型。按 `model` 去重。
3. 凑不齐 2 个异构席位，或返回 `standalone: true` 时，以单席运行，报告首行标 `[单家族降级]`。

## 3. 扇出

每席先执行 `<ZEE_TOOL> sandbox-export --repo <repoRoot> --working-tree --prefix probe --mount-node-modules`，得各自独立的 `sandboxDir`（`--mount-node-modules` 只读复用顶层依赖，避免每席冷装 `npm install`；严禁在沙盒内执行改写依赖的包管理命令）。在同一条消息里并行派发全部席位：

| 宿主 | 派发方式 |
| :--- | :--- |
| Pi | `zee_subagent(role:"reviewer", provider, model, thinkingLevel, authorFamily, busDir)`，省略 `timeoutMs`；不传 `cwd`，仓库写入由 worker-guard 拦截，复现文件写进 `sandboxDir`（`/tmp/zee-*` 白名单） |
| AGY | `invoke_subagent(TypeName:"self", Model:"inherit")`（单家族，首行标 `[单家族降级]`）；已在 `/swarm` 中时可用 Gemini 4 异构面板 |
| T3 | `delegate_task(target: delegateTarget, isolation:"worktree")` |
| Codex / CC | 原生 subagent / `Agent` |

任务提示严格按**静态前缀在前、共享上下文在中、每席动态变量在后**顺序装配（提升同厂商多席前缀缓存复用）：
1. 静态契约：直接消费 `briefFile`（无 `briefFile` 时附 `skills/zee/worker.md` 与 `skills/zee/roles/reviewer.md`）+ 下方固定拷问简报：
   > 打破这次改动。每条发现都要用对真实代码的运行来证明，例如一个失败的测试、一个复现脚本，或一段显示错误行为的命令输出。对设计或方案，跑原型或探查当前代码树。复现脚本只放在你自己的 `sandboxDir` 里，不要改仓库。每条发现给出：标题、精确命令、它实际打印的输出、意图要求的输出、`file:line`。没有运行过的内容一律不报，包括风格、命名、结构，以及要等未来再改一次才会出问题的风险。零发现是合法结果。末尾 `Return: VERDICT: APPROVE | CHANGES_REQUESTED`。
2. 共享上下文：范围与意图。
3. 每席动态变量：该席独立 `sandboxDir`。

某席 429 或超时切备时复用同一 `sandboxDir`；某席无产出则按 N-1 继续并记录掉席。

## 4. 主会话复跑验证

- **若全部席位均无发现**：直接跳过主复跑沙盒，清理探测沙盒并输出 `VERDICT: APPROVE`。
- **仅当至少 1 席上报发现时**：主会话另建 `sandbox-export --repo <repoRoot> --working-tree --prefix verify --mount-node-modules` 沙盒，逐条复跑每个发现的命令。
- **保留**：输出确实显示该失败，且该失败违背意图。按影响定级 `P0`/`P1`，标 `[实测]` 与证据等级（`L4` 脚本实跑 / `L5` 真机复现）。
- **剔除**：复跑不出、输出与描述不符、或不违背意图的。真实存在但不阻断的 `P2` 坏味道用 `<ZEE_TOOL> finding add` 入园艺队列，不进结论。
- 共享同一根因的发现合并，并记下全部发现它的席位。各席发现的是不同失败，结论保留**所有**已验证发现，不挑某一席的清单。
- 结束后对全部沙盒执行 `<ZEE_TOOL> sandbox-clean <sandboxDir>`。

## 5. 输出

- **意图**：复述内容（`[推断]` 时注明）。
- **已验证发现**：每条给出命令、实际输出、如何违背意图、`file:line`、发现它的席位与模型。全部剔除时写“无已验证发现”。
- **剔除**：每席剔除的条数与原因。
- **席位**：实际参与的模型与家族，以及掉席、切备情况。
- 末尾 `VERDICT: APPROVE`（无已验证 `P0`/`P1`）或 `VERDICT: CHANGES_REQUESTED`。
