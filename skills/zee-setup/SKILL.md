---
name: zee-setup
description: Zee 单宿主模型配置器：按能力梯队与预算阶梯（large/medium/small），为当前宿主推荐并写入 harnesses.<activeHarness>。仅 /zee-setup 显式调用。
disable-model-invocation: true
---

# `/zee-setup` — 单宿主能力梯队与预算分配

> 提示：Zee 零配置单兵开箱即用；仅当你希望启用多模型异构分工与跨家族对抗审查时才需按需运行本命令。

本命令采用 **能力优先 + 预算仅调思考档位**（预算阶梯：`large` / `medium` / `small`），将选定方案合并写入 `~/.agents/zee-config.json` 的 `harnesses.<activeHarness>` 分区，**严禁改动业务仓库源码**。

## 核心红线：单宿主隔离 + 禁止低智降级 / 测速竞速

1. **先识别当前宿主**：首先执行 `<ZEE_TOOL> doctor`，以 `activeHarness` 为唯一操作目标（`t3` / `antigravity` / `pi` / `codex` / `claude`）。
2. **严禁跨宿主嗅探或修改**：
   - **`activeHarness !== "pi"` 时**：**严禁**执行 `pi --list-models`、`pi.cmd`、`pi --print`，也**严禁**读写 `~/.pi/agent/settings.json`、`~/.omp/` 或插件 `tests/`。
   - **`activeHarness === "pi"` 时**：**严禁**调用 `orchestrator_capabilities` 或 `swarm`。
3. **禁止“低智模型 / `low` 思考档位 / 延迟测速”误配**：
   - **禁止**把 `deepseek`、`gemini-3.8`、`mini`/`lite`/`nano` 等轻量或非主力模型自动放进 `fast`/`workhorse`/`adversary`（仅作为 `optInModels` 列出，除非宿主无其他旗舰可选或用户点名指定）；
   - **最低思考档位为 `medium`，所有模型与所有槽位均禁止设置为 `low`**（阶梯仅使用 `medium < high < xhigh`）；
   - **禁止**发 `"reply ok"` 测速竞赛或因模型未回复精确 `"ok"` 字样而剔除旗舰（必须按 `skills/zee/models.json` 能力梯队打分，预算档位：`large`=`xhigh`/`high`，`medium`=`high`/`medium` 推荐，`small`=`medium`/`medium`）。

## 执行步骤

1. **按 `activeHarness` 获取候选清单并调用 `recommend-models`**：
   - **`pi`（Pi CLI）**：执行 `pi --list-models`（Windows 受 `.ps1` 策略限制改用 `pi.cmd --list-models`），直接通过管道传给确定性推荐引擎：
     ```bash
     pi --list-models | <ZEE_TOOL> recommend-models --harness pi --budget medium
     ```
     仅当用户明确要求验证连通性时才跑最小探活：且只需判 `exitCode === 0` 且 stdout 非空（绝不要求正文严格等于 `"ok"`）。
   - **`t3`（T3 Code）**：仅调用 `orchestrator_capabilities` **一次**（0 条 shell 探活），将完整 JSON 喂给 `<ZEE_TOOL> recommend-models --harness t3 --budget medium`。
   - **`antigravity`（独立 AGY CLI，无 T3 Code）**：0 条 shell 探活，严格遵守 Gemini 4 代际锁与 1× 内置代理原则（`invoke_subagent` 仅用内置 `self`/`research` 并固定 `Model: "inherit"`，严禁自定义 Agent；配 Gemini 4 `swarmModel`，标记 `singleFamily: true`；仅已在 `/swarm` 中时可调 `swarm(action="models")`）。
   - **`codex` / `claude` / `cursor` / `local`**：收集当前宿主可用 slug 传给 `recommend-models --harness <activeHarness> --budget medium`，或使用 `inherit-parent` 别名（如 `{"prefer":{"model":"inherit-parent","effort":"high"}}`；注意将 `adversary` 设为 `inherit-parent` 时 `doctor` 会提示未启用独立跨家族审查的 warning）。
2. **展示简体中文推荐表并一次确认**：
   - 列出推荐的 **预算档位**（默认 `medium`）、**3 槽位**（`fast` / `workhorse` / `adversary` 主+备）及可选 `inherit-parent` / `auto` 开关；若含 `optInModels` 单独附注一行等待用户确认（或按推荐直接写盘）。
   - 槽位推荐只作起点。用已获授权的本仓同题记录校准，固定输入、`bundleDigest`、宿主、工具和档位，比较首次通过数/全部派发数、中位耗时、全部费用/通过数。费用不全或零通过时不算单次成功成本。连通性探活不用于评定解题能力。
3. **合并写盘与验证**：
   - 读取现有 `~/.agents/zee-config.json`（若不存在则新建），**完整保留其他宿主的 `harnesses.<other>` 与旧版顶层 `slots` 不变**，将 `harnessConfig` 写入 `harnesses.<activeHarness>`（保持 `version: 3`, `authorizedFallback: true`）。
   - **仅当 `activeHarness === "pi"` 且 `~/.pi/agent/settings.json` 的 `defaultModel` 已失效时**，征得同意同步更新为健康 `workhorse` 模型。
   - 运行 `<ZEE_TOOL> doctor`、`resolve-model --role verifier`、`resolve-model --role reviewer` 验证全绿后汇报。
