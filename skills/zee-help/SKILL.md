---
name: zee-help
description: Zee 使用向导：不知道该用哪个技能、怎么写需求、跑偏了怎么救时问它，只回答并给一条可直接发送的示例话术，不开工。仅 /zee-help 显式调用。
disable-model-invocation: true
---

# `/zee-help` — 不知道用哪个就问我

只回答 zee 的用法问题，给一条能直接发送的示例话术，再给出处文件。**不开工、不改文件、不派子代理**：让用户自己发那条话术，省一轮 token。消息本身就是真实任务（“用 zee 做 X”）时也不动手，把它整理成一条可直接发送的需求还给用户。

## 0. 先弄清要什么

问题模糊时只问一次，给 5 个选项：**装好配好** / **开始一个任务** / **选哪个技能** / **跑偏了怎么救** / **改成我的习惯**。能从消息推断出来就不问。

答案依赖项目状态时，先跑一次 `<ZEE_TOOL> doctor --repo <repoRoot>`（本会话已跑过就复用）：

- `configExists: false` 或 `activeHarnessConfigured: false`：单兵可用；要多模型分工与跨家族审查先跑 `/zee-setup`。
- `repoStatus.verifyCtl: false`：先跑 `/zee-verify init`，否则“验证通过”无从说起。
- `projectProfile.formalChecks` 有过期项：`/zee-prove maintain`。
- `effectiveTrust` 为 `T1`：不要交给 `/zee-night` 过夜。

## 1. 装好配好

- 安装：`node scripts/install.mjs --target auto`，体检：`doctor --repo .`。
- 省钱：`/zee-setup` 选更小的预算档（`small`），或把槽位设成 `inherit-parent`；少开 `/zee-arena`、`/zee-interrogate` 这类多家族并发技能。

## 2. 开始一个任务

**直接用自然语言说需求就行，不用背命令。** 好需求 = 目标 + 能判定对错的完成检查。可补：要看什么证据、已知线索、真约束（“先复现再修”“别动公开接口”“零行为变化”“改完等我看”）。
不要写：怎么做、技能清单、步骤列表、你对原因的猜测。这些会把 agent 锁死在你的第一想法上。
一句话补救：重申目标，或点名原则（“先复现”“要真实运行输出”）。续聊说“继续”；换话题说“新任务：…”。

## 3. 选哪个技能

| 你想要 | 用 |
| :--- | :--- |
| 建项、加功能、改设计、修 Bug、调性能 | 直接说需求（自动 `/zee`） |
| 先出方案，确认后再写代码 | `/zee-plan` |
| 先确认 agent 理解对了你的目标 | `/zee-restate` |
| 为什么这样写、什么时候开始坏的 | `/zee-why`（可自动唤醒） |
| 离开后回来看进度、看不懂上一条回复 | `/zee-catchup`（`plain` 说人话） |
| 实机验证脚本建立、保鲜、验收 | `/zee-verify init` / `maintain` / `run [--fuzz]` |
| 审一遍改动 | `/zee-review`（`--quick` 快审） |
| 多个模型想办法打破它 | `/zee-interrogate` |
| 多个模型各做一版比稿 | `/zee-arena` |
| 关键承诺穷举证明（不重复扣款等） | `/zee-prove` |
| 睡前交一批活 | `/zee-night` |
| 复盘并把教训固化成 lint/测试/规则 | `/zee-retro` |
| 从历史会话提炼个人习惯，生成自己的 mode 技能 | `/zee-automate` |
| 学行内术语、重写需求 | `/zee-reframe` |
| 去 AI 腔 | `/zee-unslop` |

**易混辨析**：

- `/zee-why` 讲来历；“这块怎么跑的”直接问，走 `understand` 剧本。
- `/zee-review` 是一轮跨家族审查；`/zee-interrogate` 是多家族隔离沙盒专门找茬，只报告不修。
- `/zee-arena` 比的是实现；方案层面的取舍用 `/zee-plan` 的 2-Shape 对比。
- `/zee-catchup` 看本次进展；`recall` 查历史决策与旧坑（修 Bug 时自动跑）。
- `/zee-restate` 只复述不开工；`/zee-plan` 会落盘计划与 units。
- `/zee-retro` 把项目教训固化到 lint/测试/规则；`/zee-automate` 从历史会话提炼你的个人偏好，生成 `<handle>-mode` 技能。

**剧本没有命令，靠说法触发**：“提交/开 PR/处理评论”走 `ship`，“先摸清这个项目”走 `understand`，“跑个基准优化性能”走 `perf`，“验收一下”走 `verify`。

zee 没有的就直说没有，不硬凑。

## 4. 跑偏了怎么救

| 症状 | 做法 |
| :--- | :--- |
| 几轮后不按流程走了 | `/zee-mode status` 看模式，必要时重发 `/zee` |
| 新问题被当成上个任务的下一步 | 开头写“新任务：” |
| 改了 `zee-config.json` 没生效 | 开新会话 |
| 太贵 | 降预算档，少用多家族技能 |
| 技能没自动加载 | 显式敲 `/zee-xxx` |
| 并行子代理互相覆盖 | 让它们各用独立 worktree（`worktree-create`） |
| 过夜回来什么都没做 | 交代可判定的完成检查和退出条件，不要只给时长；先看晨报 `morning-report.md` |
| 拿“构建通过”冒充完成 | 要真实运行输出，跑 `/zee-verify run` |
| 卡在同一个错 | 说“两败转 understand”，先溯源再改 |

## 5. 改成我的习惯

偏好写进仓库 `.agents/RULES.md` 或全局 `AGENTS.md`；想从历史会话自动总结并生成个人 `<handle>-mode` 技能用 `/zee-automate`；反复出现的项目教训用 `/zee-retro` 固化成 lint、测试或规则。

## 回复格式

先给答案，最多一个代码块装示例话术，再列出处（如 `skills/zee/playbooks/bug-fix.md`）。保持短。遵守三项去套话铁律：禁破折号（`—`/`——`）与散文箭头、禁 AI 腔热词与抽象比喻、用主动短句说事实。
