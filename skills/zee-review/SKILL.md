---
name: zee-review
description: Zee 只读跨家族实证对抗审查与爆炸半径校验（支持 --strict 隔离沙盒对抗与 --quick 聚焦 diff 快审）。仅在用户显式调用 /zee-review 时激活。
disable-model-invocation: true
---

# `/zee-review` — 跨家族实证对抗审查

遵循 `skills/zee/roles/reviewer.md`，按档位执行只读审查（绝不修改业务源码）：

- **共有前置**：
  1. **原始需求与验收口径核验（第 1 步）**：先对照用户原始需求目标与 `<busDir>/plan.md`（若存在）验收标准逐条核验完整性；凡漏做核心需求且未显式拆单记录的，直接判 `CHANGES_REQUESTED`（禁止仅因当前 `git diff` 无报错就给 `APPROVE`）。
  2. **门禁与防作弊核查**：必跑 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`（或指定 `--base`/`--head`），核对门禁改动、`suppressionsAdded`、`secretsAdded` 与 `\uFFFD` 乱码；若 `requiresCountersign: true`，必须校验是否存在合法 `GATE_CHANGE_RATIONALE:` 及其理由真实性，否则判 `CHANGES_REQUESTED`。
- **`--quick`（小 diff 单轮快审）**：
  1. 不建外部沙盒，先对照原始需求目标核验无漏做，再聚焦本次 `git diff` 与变更文件检查真实逻辑边界、安全红线与 `gate-tamper-diff` 异常。
  2. 输出精简 `VERDICT: APPROVE | CHANGES_REQUESTED | NEEDS_HUMAN_REVIEW`、“使其安全的唯一关键事实”与经核实的 `P0/P1` 清单（需求完整且零缺陷直接 `APPROVE`）。
- **`--strict`（默认，跨家族隔离对抗审查）**：
  1. 执行 `<ZEE_TOOL> sandbox-export --repo <repoRoot> --working-tree --prefix rev` 拿到只读隔离 `sandboxDir`。
  2. 调用 `<ZEE_TOOL> resolve-model --role reviewer --author-family <作者家族> --allow-standalone` 解析异构 `adversary` 模型；派发全新干净上下文 `reviewer` 子代理（附原始需求目标与 `<busDir>/plan.md` 验收标准、聚焦本次 diff、Pi 下传入 `authorFamily` 并**省略 `timeoutMs`**；`standalone: true` 或单家族宿主须拉起独立子代理并在首行标 `[单家族降级]`，严禁主会话原地自审）。
  3. **实证准入**：未附可复现命令/输出或精确调用链的臆测与纯风格挑刺一律剔除；必须点名并验证“使其安全的唯一关键事实”及证据等级（`L1–L5`）；若高危外部集成/生产凭证路径在隔离沙盒内物理无法实跑验证，标 `NEEDS_HUMAN_REVIEW` 列明人工核验项；非阻断 P2 坏味道用 `finding add` 写入园艺队列。
  4. 若首模型 429/超时切备，复用同一 `sandboxDir`；全部结束后统一 `<ZEE_TOOL> sandbox-clean <sandboxDir>`，输出 `VERDICT: APPROVE | CHANGES_REQUESTED | NEEDS_HUMAN_REVIEW`、需求完整性结论、分级实证清单与 `Attention` 风险点名（≤3 条）。
