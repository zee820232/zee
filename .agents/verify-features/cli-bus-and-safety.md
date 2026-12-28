# CLI 状态总线、召回与信任闸门

覆盖 `zee-tool.mjs` 的 15 个确定性原语：总线初始化与并发更新、跨 Run 决策与文档召回、园艺队列、门禁防篡改及 `doctor` 信任档位硬校验。

## Sub-features

- `bus-lifecycle`：`init-run --ensure-git`、`update-state`、`log-decision`、`list-runs`
- `workspace-recall`：`recall --repo --topic` 聚合单仓决策、园艺簇、ADR 与词汇表
- `trust-gate`：`doctor --repo` 按可验证性硬校验并钳制 `trustLevel`（`T1/T2/T3`）
- `tamper-guard`：`gate-tamper-diff` 区分纯新增测试与篡改门禁、抑制注解、密钥与 `\uFFFD`

## 用户入口（全路径）

- 直接调用 `node skills/zee/scripts/zee-tool.mjs <subcommand>`
- 通过 `npm run verify` 执行全链路冒烟，使用 `node .agents/verify-ctl.mjs run --json` 获取机器可读报告
- 通过 `npm test`（`tests/zee-tool.test.mjs` 与 `tests/guard-core.test.mjs`）执行契约测试

## 驱动与可观测验收

- **环境体检**：运行 `node skills/zee/scripts/zee-tool.mjs doctor --repo .`；期望 `ok: true`、`projectProfile.verifiability === "ready"`、`projectProfile.effectiveTrust === "T3"`。
- **全链路冒烟**：运行 `node .agents/verify-ctl.mjs run --json`；期望退出码 `0` 且 `e2e-bus-smoke` 与 `unit-tests` 均为 `ok: true`。
- 在 PowerShell 或 Git Bash 运行 `node --test tests/reliability.test.mjs tests/verify-ctl.test.mjs tests/eval-evidence.test.mjs`。确认重复投递不重复记失败，受检路径消失后 `formalChecks` 提醒复核，损坏实验副本不改变原稿，失败报告的标准输出仍能解析为一份 JSON。

## Gotchas

- `zee-tool.mjs doctor` 依赖 `~/.local/state/zee/runs` 可写；若沙盒禁写家目录会返回 `busWritable: false`。
- Windows 下执行带嵌套 JSON 的 `update-state` 需通过 `--units-file` 规避 PowerShell 引号剥离。
- 按单元递增 `attempt`，每次尝试登记 `running`，回报结果沿用该编号和稳定的 `resultId`。缺结果 ID 时回退到派发 ID。完全匿名的旧调用无法辨认重发，连续两次失败仍按两次计算。派发计费与结果接收分开核对。
- `ignoredResults` 记录重复或过时回报。全批忽略不更新任务、预算或决策，收口用独立的 `update-state`。同一尝试结果冲突时报 `CONFLICTING_RESULT`，先复核原记录。夜跑完成前还需非空晨报。
- `--json` 只向标准输出写报告，诊断日志走标准错误。读取整个报告并核对退出码，不能只看其中一项为绿。
