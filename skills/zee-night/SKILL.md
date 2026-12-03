---
name: zee-night
description: Zee 过夜无人值守循环：可验证性分级体检、DAG 并发推进、两败停损与中文晨报。仅 /zee-night 显式调用。
disable-model-invocation: true
---

# `/zee-night` — 过夜无人值守循环

完整启动前置、预算熔断、DAG 批次推进、终审与晨报协议以 `skills/zee/playbooks/overnight.md` 为单一事实源（直接读取该剧本执行；若本会话已运行 `doctor --repo` 直接复用结果，勿重复执行）。
