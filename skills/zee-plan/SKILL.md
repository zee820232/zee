---
name: zee-plan
description: Zee 显式只规划入口：原型探针、2-Shape 对比、极简权衡确认与带 DAG 依赖的原子 unit 落盘（带 plan 锁不写业务码）。仅 /zee-plan 显式调用。
disable-model-invocation: true
---

# `/zee-plan` — 显式规划与单元拆解

1. 遵循 `skills/zee/playbooks/plan.md`（纯规划模式，严禁修改业务源码；复杂多模块任务按需读 `skills/zee/principles.md`，勿加载无关主路由）。
2. 若本会话未跑 `<ZEE_TOOL> doctor --repo <repoRoot>` 先跑一次拿 `projectProfile`（已跑直接复用），再 `init-run <repoRoot> <slug>`（空目录加 `--ensure-git`）建 `<busDir>`。
3. 30 秒探针沙盒可裁决的分叉直接实测，仅一次性问清 3–5 个不可逆/产品权衡；将含 `id`/`dependsOn`/`files`/验收口径的 `units` 写 `<busDir>/plan.md` 并用 `update-state --status planned --units-file` 落盘后停门等确认。
