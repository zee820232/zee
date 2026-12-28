# Zee v5.5.0

**下载即用 · 全场景零干扰自动驾驶工程工作流** — 面向 Pi CLI、Google Antigravity (AGY)、Codex、Claude Code 与 T3 Code 的极简多模型工程系统。

## 核心特点

1. **下载即可用，零配置自然语言自动唤醒**：
   - 安装后无需先跑复杂配置或背诵斜杠命令：Pi 默认开启 `auto` 模式、AGY 内置极薄 `rules/AGENTS.md`、主技能 `skills/zee` 开放自然语言隐式调用，零配置文件自动单兵直通，纯问答绝不劫持。
2. **五大高频场景全自动无干扰直通**：
   - **创建项目（0→1）**：自动体检目录，无 Git/HEAD 时 `init-run --ensure-git` 自举基线，按 RGDD 轻前置（用户视角用法 + `GLOSSARY.md` `_Avoid_` + 3 条件 ADR）直接施工并自举 `.agents/verify-ctl.mjs` 与 Feature Map；
   - **新增需求**：`doctor --repo` 秒出 `projectProfile`（包管理器/测试/Lint/形态、`effectiveTrust` 与信任闸门缺口），小改直做、多域并发 worktree + 实机验证 + 跨家族审查；
   - **修改设计（UI / 交互 / 架构改版）**：专属 `design.md` 剧本，先锁基线契约；UI 改版必跑真实渲染 + 桌面/移动双视口 + `--fuzz` 探索压测消灭肉身代理；架构重设计走 2-Shape 对比与小步迁移；
   - **Bug 修复**：用 `recall` 单仓召回历史 `decisions`/园艺簇/ADR 防重踩旧坑、多报错先聚类再修、并发偶发连跑验证、两败自动转轨 `understand` 溯源；
   - **性能迭代**：冻结基准 7 验（含物理极限算术）+ 7 条性能口诀由廉至贵排序 + 成对 `--predicate`（目标+最小轮次）+ 独立副本内的单变量 `hillclimb` 爬坡，试验失败只清理副本。
3. **跨平台确定性基础设施与自我进化飞轮**：
   - 零依赖 CLI 原语（`zee-tool.mjs`）：包含 Windows 安全的 UUID 原子文件锁、跨平台 `guard-core.mjs`、区分纯新增测试与篡改门禁的 `gate-tamper-diff`、园艺缓冲队列 `finding add|list|resolve`、单仓只读召回 `recall`、`trustLevel` 可验证性硬闸门与外部副作用守夜止损（`agy-guard.mjs`），配套反观察者效应盲测 `tests/eval/blind-eval.mjs`。

## 30 秒安装与开箱自检

```bash
# 推荐：自动探测本机已装的 pi / agy / npx 一键全装（不破坏跨宿主 ~/.agents/skills）
node scripts/install.mjs --target auto

# 或指定单一/多目标：auto | pi | agy | skills | both | all（可先加 --dry-run 预览）
node scripts/install.mjs --target agy --dry-run

# 零配置开箱体检、类型/语法自检与全链路自举验证
node skills/zee/scripts/zee-tool.mjs doctor --repo .
npm run typecheck && npm test && npm run verify
```

装完直接用自然语言发需求即可自动运行；如需开启多模型异构分工与跨家族审查，按需运行 `/zee-setup` 写入 `~/.agents/zee-config.json`。

## 查历史和核对单元

以下命令适用于 PowerShell 和 Git Bash。在目标仓库中运行，工具安装在别处时替换脚本路径。

```sh
node skills/zee/scripts/zee-tool.mjs recall --repo . --topic "文件锁" --related
node skills/zee/scripts/zee-tool.mjs doctor --repo . --with-recall --topic "为什么要加文件锁" --related
```

- 已有体检结果时用第一条。两项都需要时用第二条，原体检字段保留，历史结果在 `recall`。不加 `--related` 时仍走原搜索。直接决策无命中时，开启该选项才会另列最多三条 `capsule.relatedDecisions`，先核实原文再引用。合并入口不读聊天记录。
- [计划样例](skills/zee/playbooks/plan.md) 约定每个单元的依赖、文件、公开验收条件和验证入口。选模传 `--bus` 和 `--unit`，核对 `unitMatched`，按返回的 `briefFile` 取简报。Pi 在 `--dry` 时不写文件，把 `resolved.subagentArgs` 连同 `role` 和任务交给 `zee_subagent`。显式给出的任务目录、单元和派发编号会一并传递。同次派发在多个入口复用同一个 `--delegate-id` 或 `delegateId`。
- `init-run` 在任务目录保存技能清单，`state.json` 保留起始版本，`events.jsonl` 记录后续选模和派发。查看[同题对照方法及证据边界](tests/eval/README.md)。
- 写码单元分配时登记具体 `files`，回报时传本轮 `changedFiles`（仓库相对路径）。Pi 写入成功后就给出语法错误位置。其他宿主在 `update-state` 收到完成回报时，自动检查本单元改过的 JS、可擦除类型的 TS 和严格 JSON。目录或通配范围须给具体清单。快检只解析源码，不执行项目。它不能替代编译、功能测试或验收。
- 已获明确提交授权后，在 PowerShell 或 Git Bash 运行 `node skills/zee/scripts/zee-tool.mjs quick-check --repo . --staged` 核对暂存版。只读 Git 索引，不装钩子。退出码 `0` 表示所选文件都能解析，`1` 表示发现错误，`2` 表示无可核实文件或覆盖不完整。默认每批最多 32 个文件、单份 512 KiB、合计 2 MiB。按 `skipped` 原因分批或补项目专用验证。
- [返工与验收流程](skills/zee/playbooks/overnight.md)只带一条最短的实测失败样例、摘要和证据位置。独立验收未核实时暂停派发，不算代码失败。
- [按改动范围回读和受限行为验证](skills/zee/feedback.md)提供 `read-changes` 和 `local-check` 两个入口。Pi 会提示重复读取，保留原文。公开样例仅供同轮排错，交付仍要通过独立验收。

## 区分命令受阻和测试失败

在目标执行器里用第一次必要读取验证可用性。需要单独检查时，可在 PowerShell 或 Git Bash 运行 `node skills/zee/scripts/zee-tool.mjs doctor --repo "." --probe-execution read`。已获写权限且确实要验证写入时才用 `write`，它在指定目录独占创建一个临时文件，回读后删除。控制台能运行不代表另一个受限执行器也能运行。

用 `update-state` 回报时，把单次 Codex 或 Pi 的原始事件存成 UTF-8 JSONL，用 `--execution-log <文件>` 绑定一个单元。批量上报把每个单元自己的事件数组放进 `executionEvents`。用 `role` 和 `receipt` 传角色与最终回执。Pi 返回 `details.status=blocked` 时检查 `details.unitReport`。`recorded` 已回写，`stale` 须核对新状态，只有 `manual` 才在核实后回写 `status:blocked` 和 `blockedReason`（取 `details.stopReason`）。状态只保留执行与回执摘要。原始记录可能有隐私，请妥善保存在本地。

- `environment_blocked` 表示有明确的宿主启动错误。保留已消耗的用量，暂停该单元，不算代码失败。真实非零退出仍按实际检查结果处置。
- `execution_uncertain` 表示执行中断或可能已有部分操作。先确认改动和外部副作用。两类受阻都要在同一执行环境重新探测，用新 `attempt`、`status:pending` 和成功执行记录恢复。结果不明时还要声明 `effectsChecked:true`。不要重放未经核实的写操作。
- `scout`（含 `fast`）完成时需列出来源，如 `src/app.mjs:42`，末行写 `Return: VERDICT: DONE`。必要材料缺失就说明原因，末行写 `Return: VERDICT: BLOCKED`。格式检查无法判断引用是否属实，验收时仍须核对原文。

## 快捷命令（按需直达专项模式）

- `/zee` — 全场景自动驾驶主入口（9 份按需剧本：`plan` / `feature` / `design` / `bug-fix` / `perf` / `understand` / `verify` / `overnight` / `ship`）
- `/zee-plan` — 显式纯规划模式（原型探针、2-Shape 对比、落盘 `plan.md` 与 `units` 后停门等确认）
- `/zee-help` — 不知道用哪个技能、怎么写需求、跑偏了怎么救时问它：只回答并给一条可直接发送的示例话术，不开工
- `/zee-restate` — 用自己的话复述你的目标和要解决的问题，确认理解没错再开工（只复述不执行）
- `/zee-why` — 只读溯源：从提交、PR 与决策记录回答“为什么这样写”（**可自动唤醒**）
- `/zee-mode`（Pi）— 切换 `auto`（默认）| `strict` | `off` | `status`
- `/zee-hud`（Pi）— 编辑器上方的单行 Todo 圆角卡片：展示任务勾选状态、正在做什么、子代理名字、模型与耗时；`auto`（默认，有活动任务或子代理时展开）| `on` | `off` | `status`
- `/zee-catchup` — 只读进度速览：大白话讲清做了什么、哪些等你拍板；`plain` 把上一条回复说成人话（**可自动唤醒**）
- `/zee-verify` — `init` 自建并双向验真 `.agents/verify-ctl.mjs`、`maintain` 防腐保鲜、`run [--fuzz]` 实机验收与防篡改
- `/zee-review` — 只读跨家族实证对抗审查与爆炸半径校验（`--strict` / `--quick`）
- `/zee-interrogate` — 多家族异构 adversary 各自在隔离沙盒里设法打破改动或设计，只保留主会话复跑实证的发现（只报告不修复）
- `/zee-arena` — 多家族模型各在独立工作树里做一版，跨家族裁判按隐藏评分表盲评，选底子后手工嫁接亮点再实机验证
- `/zee-prove` — 形式化验证：为“坏了伤用户、测试又难碰到”的承诺（不重复扣款、终态不回退、并发不丢数据）建可穷举重跑的项目内校验技能；`/zee-prove maintain` 在代码变更后复核（收口时核对基准提交，改名或删除覆盖文件也会提醒复核）
- `/zee-night` — 过夜无人值守循环。按单元 `attempt` 和 `resultId` 识别重复与迟到的回报，默认两次不同尝试失败后交接。保留差异、`decisions.tsv` 和中文晨报，提交和推送分别需要用户明确授权。
- `/zee-retro` — 实跑验盘 + 跨 Run 决策与园艺队列聚类 + 4+1 级环境固化（架构/Lint/测试/文档/Skill + Bite Proof）
- `/zee-automate` — 从本工作区历史会话与极简提问中提炼你的习惯，生成或更新个人 `<handle>-mode` 技能
- `/zee-reframe` — 教行内专家术语与邻近领域说法，用新术语重写需求描述并产出 `GLOSSARY.md` 片段（引用逐条打开核实）
- `/zee-unslop` — 中英文去 AI 腔改写（稳定编号规则，保留代码/命令/路径原样）
- `/zee-setup` — 按能力梯队与预算档位为当前宿主配置 `fast` / `workhorse` / `adversary` 三槽位（单宿主隔离）
