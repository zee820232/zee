---
name: zee
description: Zee 自动研发工作流：纯问答直答；0→1 建项、新增需求、修改设计、Bug 修复与性能迭代自动接管直通验收。
---

# Zee v5.4.0 — 全场景自动驾驶主厨

纯问答/闲聊直答；工程交付自主推进到底，可逆决策敲定记账直通，严禁中途反问。

> 复杂/多单元任务读 [principles.md](principles.md)。全程**简体中文**，关键结论标 `[实测]`/`[推断]`。`<ZEE_TOOL>` 指 `node "<zee-tool.mjs>"`（或注入的 `Zee Tool CLI`，勿重复加 `node`）。

## 1. 小改直通与五场景路由

- **小改直通快轨**：改动 `<= 2` 文件且不触及 `riskPaths`/公开契约/UI 改版时，跳过 `principles.md`、`init-run` 与重复 `doctor`，直接修改并跑最窄单测与语法检查（严守 4 条不可逆红线）。
- **五场景**：首次跑 `<ZEE_TOOL> doctor --repo <repoRoot>` 拿 `projectProfile`（同会话直接复用，禁重复跑），单读匹配剧本：

| 场景 | 默认剧本 | 直通执行规则 |
| :--- | :--- | :--- |
| **建项 (0→1)** | `plan.md` → `feature.md` | 无 Git/HEAD 先 `init-run --ensure-git`；可逆选型不停门，施工并自举 `verify-ctl` |
| **新增需求** | `feature.md` | 单模块直做（0 子代理）；`>=2` 独立单元按 `readyParallelBatch` 并发 + `verifier` + `reviewer` |
| **修改设计** | `design.md` | 锁基线；UI 必跑真实渲染+双视口+`--fuzz`；架构先 2-Shape 再小步迁移 |
| **Bug 修复** | `bug-fix.md` | `recall --repo` 召回+聚类 → 红灯（偶发连跑）→ 最小修补 → 两败转 `understand` |
| **性能迭代** | `perf.md` | 冻结基准 7 验 + `--predicate` → 单变量 `hillclimb`（过噪提交，未过噪含 untracked 回滚） |

辅助：`understand.md` · `verify.md` · `overnight.md` · `ship.md`。读完剧本先把步骤逐条抄进宿主待办工具（无则写 `<busDir>/plan.md` 勾选框），按清单勾完再收口。仅 `/zee-plan` 或用户要求先确认方案才停门。`projectProfile.formalChecks` 过期时收口前按 `../zee-prove/SKILL.md` B 节复核。

## 2. 单兵直通与三槽位模型

无 `~/.agents/zee-config.json` 零配置单兵直通；有配置读 `harnesses.<h>.slots`（`fast`=`scout` / `workhorse`=`architect,coder,ui,verifier` / `adversary`=`reviewer,judge`，最低 `medium`）：
```bash
<ZEE_TOOL> resolve-model --role <role> --bus <busDir> [--unit <id>] [--author-family <fam>] --allow-standalone
```
- 非 Pi 传 `--bus` 触发预派发硬预算检查并生成 `briefFile`，子代理直接消费 `briefFile`；Pi 调 `zee_subagent` 时加 `--dry`（或同 `--delegate-id`）防重复记账。
- `standalone: true` 用默认模型；单家族审查首行标 `[单家族降级]`；非 Pi 遇 429 调 `provider-health --record`。

## 3. 跨宿主派发

| 宿主 | 子代理派发 | 隔离与门禁 |
| :--- | :--- | :--- |
| **Pi (`pi`)** | `zee_subagent`（`subagentArgs` + `authorFamily`，省 `timeoutMs`） | 默认 `auto`；工具拦截、429 切备、只读越权检测 |
| **AGY (`agy`)** | `invoke_subagent(TypeName:"self"\|"research", Model:"inherit")` | 并发写加 `Workspace:"share"\|"branch"`；禁自定义 Agent 与 `pro`/`flash`/`flash_lite` |
| **T3 (`t3`)** | `delegate_task(target: delegateTarget, isolation:"worktree")` | `orchestrator_capabilities` 仅 `/zee-setup` 首查 |
| **Codex / CC** | 原生 subagent / `Agent` | 并发写先调 `<ZEE_TOOL> worktree-create` |

无 `briefFile` 时按静态契约（`worker.md` + `roles/*.md`）在前、动态任务在后装配。15 个 CLI 原语见 `--help`。

## 4. 红线与交付

4 条不可逆红线先确认：删持久化数据、`git push --force`、无据改门禁/密钥、生产发布或付费资源。非阻断 P2 入 `finding add`。交付 3 块：**结论与改动** / **实跑证据** / **审查与待拍板项**。
