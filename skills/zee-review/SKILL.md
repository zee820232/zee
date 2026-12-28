---
name: zee-review
description: Zee 只读跨家族实证对抗审查与爆炸半径校验（--strict 隔离沙盒对抗 / --quick 聚焦 diff 快审）。仅 /zee-review 显式调用。
disable-model-invocation: true
---

# `/zee-review` — 跨家族实证对抗审查

完整评审标准以 `skills/zee/roles/reviewer.md` 为单一事实源（全程只读，绝不修改业务源码；外层审查返工硬上限 `maxReviewRounds = 2`，超限转人工）：

- **共有前置**：① 对照原始需求与 `<busDir>/plan.md` 验收标准逐条核验完整性（漏做核心需求直接 `CHANGES_REQUESTED`）；② 必跑 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`，若 `requiresCountersign: true` 须核验 `GATE_CHANGE_RATIONALE:`。③ 涉及已登记校验时在原仓库重跑 `doctor --repo <repoRoot>`。核对 `formalChecks` 中的 `changedFiles` 和 `missingFiles`，改名、删除或基线不明时要求提供 `zee-prove maintain` 复核证据。
- **`--quick`**：不建外部沙盒，聚焦本次 diff 与门禁异常，输出 `VERDICT: APPROVE | CHANGES_REQUESTED | NEEDS_HUMAN_REVIEW` 与经实证的 `P0/P1` 清单。
- **`--strict`（默认）**：
  1. `<ZEE_TOOL> sandbox-export --repo <repoRoot> --working-tree --prefix rev` 建隔离沙盒；
  2. `<ZEE_TOOL> resolve-model --role reviewer --author-family <作者家族> --bus <busDir> --unit review --allow-standalone`（Pi 调 `zee_subagent` 时加 `--dry` 或传同 `--delegate-id`，省略 `timeoutMs`），派发全新干净上下文子代理并直接消费 `briefFile`（附原始需求与 `<busDir>/plan.md`；`standalone: true` 或单家族首行标 `[单家族降级]`，严禁主会话原地自审）；
  3. 切备复用同一 `sandboxDir`，收尾 `<ZEE_TOOL> sandbox-clean <sandboxDir>`，输出三态 `VERDICT`（含无法沙盒验证时标 `NEEDS_HUMAN_REVIEW`）、分级实证清单与 `Attention ≤3`。
