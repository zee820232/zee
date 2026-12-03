---
name: zee-verify
description: Zee 无谎言验证全生命周期：init 生成并双向验真 .agents/verify-ctl.mjs、maintain 防腐保鲜、run [--fuzz] 实机验收与防篡改。仅 /zee-verify 显式调用。
disable-model-invocation: true
---

# `/zee-verify` — 实机验证全生命周期与门禁校验

完整协议以 `skills/zee/playbooks/verify.md` 为单一事实源（仅派发 `verifier` 子代理时消费 `resolve-model` 产出的 `briefFile`），按子命令执行：

- **`/zee-verify init`**：复用会话内已有 `doctor --repo`（未跑先跑一次），生成 `.agents/verify-ctl.mjs` + `.agents/verify-features/`，交付前完成三重验真（绿灯、故意破损 `Able to fail`、`cleanup` 保留 `<busDir>` 证据）。
- **`/zee-verify maintain`**：双波核对漂移并串行实跑全部映射功能，严格返回 `CLEAN | CHANGED | BLOCKED`（产品回归直报 `PRODUCT_REGRESSION`，绝不改业务源码凑绿）。
- **`/zee-verify run [--fuzz]`**（默认）：实跑验证脚本、UI 双视口真实渲染（触及前端时）、限时 `--fuzz` 与 `<ZEE_TOOL> gate-tamper-diff --repo <repoRoot> --working-tree`，未实跑一律标 `UNVERIFIED`。
