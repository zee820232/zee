# Zee v5.4.0

**下载即用 · 全场景零干扰自动驾驶工程工作流** — 面向 Pi CLI、Google Antigravity (AGY)、Codex、Claude Code 与 T3 Code 的极简多模型工程系统。

## 核心特点

1. **下载即可用，零配置自然语言自动唤醒**：
   - 安装后无需先跑复杂配置或背诵斜杠命令：Pi 默认开启 `auto` 模式、AGY 内置极薄 `rules/AGENTS.md`、主技能 `skills/zee` 开放自然语言隐式调用，零配置文件自动单兵直通，纯问答绝不劫持。
2. **五大高频场景全自动无干扰直通**：
   - **创建项目（0→1）**：自动体检目录，无 Git/HEAD 时 `init-run --ensure-git` 自举基线，按 RGDD 轻前置（用户视角用法 + `GLOSSARY.md` `_Avoid_` + 3 条件 ADR）直接施工并自举 `.agents/verify-ctl.mjs` 与 Feature Map；
   - **新增需求**：`doctor --repo` 秒出 `projectProfile`（包管理器/测试/Lint/形态、`effectiveTrust` 与信任闸门缺口），小改直做、多域并发 worktree + 实机验证 + 跨家族审查；
   - **修改设计（UI / 交互 / 架构改版）**：专属 `design.md` 剧本，先锁基线契约；UI 改版必跑真实渲染 + 桌面/移动双视口 + `--fuzz` 探索压测消灭肉身代理；架构重设计走 2-Shape 对比与小步迁移；
   - **Bug 修复**：用 `recall` 单仓召回历史 `decisions`/园艺簇/ADR 防重踩旧坑、多报错先聚类再修、并发偶发连跑验证、两败自动转轨 `understand` 溯源；
   - **性能迭代**：冻结基准 7 验（含物理极限算术）+ 7 条性能口诀由廉至贵排序 + 成对 `--predicate`（目标+最小轮次）+ 单变量 `hillclimb` 爬坡。
3. **跨平台确定性基础设施与自我进化飞轮**：
   - 15 个零依赖 CLI 原语（`zee-tool.mjs`）：包含 Windows 安全的 UUID 原子文件锁、跨平台 `guard-core.mjs`、区分纯新增测试与篡改门禁的 `gate-tamper-diff`、园艺缓冲队列 `finding add|list|resolve`、单仓只读召回 `recall`、`trustLevel` 可验证性硬闸门与外部副作用守夜止损（`agy-guard.mjs`），配套反观察者效应盲测 `tests/eval/blind-eval.mjs`。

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

## 快捷命令（按需直达专项模式）

- `/zee` — 全场景自动驾驶主入口（9 份按需剧本：`plan` / `feature` / `design` / `bug-fix` / `perf` / `understand` / `verify` / `overnight` / `ship`）
- `/zee-plan` — 显式纯规划模式（原型探针、2-Shape 对比、落盘 `plan.md` 与 `units` 后停门等确认）
- `/zee-help` — 不知道用哪个技能、怎么写需求、跑偏了怎么救时问它：只回答并给一条可直接发送的示例话术，不开工
- `/zee-restate` — 用自己的话复述你的目标和要解决的问题，确认理解没错再开工（只复述不执行）
- `/zee-why` — 只读溯源：从提交、PR 与决策记录回答“为什么这样写”（**可自动唤醒**）
- `/zee-mode`（Pi）— 切换 `auto`（默认）| `strict` | `off` | `status`
- `/zee-hud`（Pi）— 编辑器上方的多行 HUD 仪表：运行总线单元进度、委派预算与 70% 截断线、每个运行中子代理的角色/任务摘要/模型/耗时/成本/在途工具、最近决策；`auto`（默认，有活动运行或子代理时展开）| `on` | `off` | `status`
- `/zee-catchup` — 只读进度速览：大白话讲清做了什么、哪些等你拍板；`plain` 把上一条回复说成人话（**可自动唤醒**）
- `/zee-verify` — `init` 自建并双向验真 `.agents/verify-ctl.mjs`、`maintain` 防腐保鲜、`run [--fuzz]` 实机验收与防篡改
- `/zee-review` — 只读跨家族实证对抗审查与爆炸半径校验（`--strict` / `--quick`）
- `/zee-interrogate` — 多家族异构 adversary 各自在隔离沙盒里设法打破改动或设计，只保留主会话复跑实证的发现（只报告不修复）
- `/zee-arena` — 多家族模型各在独立工作树里做一版，跨家族裁判按隐藏评分表盲评，选底子后手工嫁接亮点再实机验证
- `/zee-prove` — 形式化验证：为“坏了伤用户、测试又难碰到”的承诺（不重复扣款、终态不回退、并发不丢数据）建可穷举重跑的项目内校验技能；`/zee-prove maintain` 在代码变更后复核（`doctor` 发现过期时主流程自动复核）
- `/zee-night` — 过夜无人值守循环（两败停损 + `decisions.tsv` + `wip:` 接棒 + 3 分钟中文晨报）
- `/zee-retro` — 实跑验盘 + 跨 Run 决策与园艺队列聚类 + 4+1 级环境固化（架构/Lint/测试/文档/Skill + Bite Proof）
- `/zee-automate` — 从本工作区历史会话与极简提问中提炼你的习惯，生成或更新个人 `<handle>-mode` 技能
- `/zee-reframe` — 教行内专家术语与邻近领域说法，用新术语重写需求描述并产出 `GLOSSARY.md` 片段（引用逐条打开核实）
- `/zee-unslop` — 中英文去 AI 腔改写（稳定编号规则，保留代码/命令/路径原样）
- `/zee-setup` — 按能力梯队与预算档位为当前宿主配置 `fast` / `workhorse` / `adversary` 三槽位（单宿主隔离）
