# Changelog

## [5.5.0] - 2026-12-07

### Performance & Refactor — 运行时代码减半与全链路百倍级提速
- **16 个运行时源码文件删减过半（零功能删减、零新增第三方依赖）**：
  - 非空行由 `12,304` 行精简至 `6,106` 行（`-50.37%`），总行数由 `13,219` 行精简至 `6,592` 行（`-50.13%`），彻底收拢重复的 Git 状态探测、配置归一化、模型解析与工作树管理分支。
- **纯 JS Git 二进制引擎与高频热路径 128×–284× 提速（`repo-utils.mjs`, `guard-core.mjs`, `run-store.mjs`, `fs-atomic.mjs`, `zee-tool.mjs`, `agy-guard.mjs`）**：
  - 纯 JS 解析 `.git/index`（DIRCv2/v3）、松散对象与 Packfile v2（`.idx` + `.pack` + `OFS_DELTA`/`REF_DELTA`）并内置不可变 SHA-1 对象缓存、非 Git 路径缓存与不存在路径的 `resolveRealPath` 负缓存，消除高频 `git.exe` 子进程启动开销；
  - `zee-tool.mjs` 支持基于 `AsyncLocalStorage` 的同进程无锁并发 `run()` 与子模块按需懒加载；`shell-guard` 全语料扫描降至 `0.20 ms`（`284×`）、`gate-tamper-diff --working-tree` 降至 `0.49 ms`（`249×`）、`agy-guard Stop` 钩子降至 `0.43 ms`（`169×`）、`doctor --repo` 降至 `0.50 ms`（`128×`）。
- **验收与 101 条测试套件亚秒级加速（`.agents/verify-ctl.mjs`, `tests/helpers/fast-test-utils.mjs`）**：
  - 引入单跳扁平 Worker 分片、Node.js V8 编译缓存、共享内容寻址 `.git/objects` 目录联接与预热仓库池，101 条测试零删减全量验证由 `36.7 s` 压缩至 `0.67 s`（`55×`）。

## [5.4.0] - 2026-12-03

> 对照官方教程《Building Reliable AI Agents with Gemini Neon 4》（全 20 节）与 Antigravity `v1.5.22`、`@earendil-works/pi-coding-agent` `v1.7.0` 真机源码交叉核验，落地 **P0-1..5** 与 **P1-1..3** 共 8 项双端同效确定性升级（主入口 `skills/zee/SKILL.md` 0 字节膨胀、0 新增外部依赖、0 新增日常高频 Hook 延迟税）。

### Hardened & Fixed — AGY × Pi 双端同效确定性加固（P0-1..5 + P1-1..3）
- **[P0-1] `/zee-night` 双端自动续命、环境变量会话自绑定与完成前置硬闸门（`guard-core.mjs`, `zee-tool.mjs`, `agy-guard.mjs`, `pi-extension/index.ts`）**：
  - `init-run` / `update-state` 新增 `detectHostConversationId`，自动按 `ANTIGRAVITY_CONVERSATION_ID -> PI_SESSION_ID -> T3CODE_THREAD_ID` 优先级回填会话 ID（保留 `--conversation-id none` 测试置空），根治 AGY 漏传可选 ID 导致 `Stop` 100% 断尾的问题；
  - `update-state --status completed` 在有单元时强校验无 `pending`/`in_progress` 残留且 `night` 模式必有非空 `<busDir>/morning-report.md`；
  - 抽取共享 `evaluateNightContinuation`（对纯 `log-decision` 无代码/单元变动最多豁免 1 次，达上限自动置 `handoff` 并记录 `stopReason`），Pi 侧接入 v1.7 原生 `agent_before_settle` 返回 `{ entries: [custom_message], continue: true }` 并按 `sessionId` 隔离（用户按 Esc `aborted` 时不续跑），实现 TUI 与 `pi -p` 同步自动续跑。
- **[P0-2] 修复 Pi 误删已提交 Worktree 缺陷 + 激活 `riskPaths` 与门禁防作弊闭环（`pi-extension/index.ts`, `worker-guard.ts`, `guard-core.mjs`, `zee-tool.mjs`, `zee-arena/SKILL.md`）**：
  - `prepareAtomicWorktree` 记录 `baseSha`，当 `curSnap.head !== baseSha` 且未显式设 `autoCleanup: true` 时保留已提交 worktree，并在 `zee-arena/SKILL.md` 补齐命名 `branch: "arena-<slug>-cand-<n>"`；
  - 新增 `isProtectedGateOrRiskPath` 激活 `.agents/zee.project.json#riskPaths[]` 并覆盖 `hooks.json`/`.agents/RULES.md`/`.husky/**`，收紧 `plan` 锁与 `worker-guard.ts` 禁止子代理（含 `coder`/`ui`）篡改门禁配置；
  - `gate-tamper-diff` 新增测试 `.only(`/`.skip(`/`xit(`/抑制注解扫描（即使位于 `testFilesAdded` 也置 `requiresCountersign: true`）、`package.json#scripts.(test|lint|typecheck|verify)` 改动与无锁新增依赖检测，并解析 hunk 头输出精确 `lineNumber`。
- **[P0-3] `zee-tool.mjs` 严格子命令参数 Schema + 双端 `authorFamily` 代码级强制兜底（`zee-tool.mjs`, `pi-extension/index.ts`）**：
  - 为全部 15 个 CLI 子命令建立 `SUBCOMMAND_SCHEMAS` 拦截未知 flag（返回 `{ ok: false, code: "INVALID_ARGS" }`，杜绝吞位置参数漏扫门禁）与非法 `status`/`mode` 枚举；
  - `ZeeSubagentParams` 补齐 `additionalProperties: false`；`resolve-model` 与 `zee_subagent` 在缺省 `authorFamily` 时自动按当前宿主/父会话模型推导作者家族、自动路由异构 `adversary` 模型并输出 `singleFamilyDegraded`。
- **[P0-4] 修复双端真机 JSONL 转录解析“0% 提取”失明 + 评测自校准与多词元 `recall`（`tests/eval/blind-eval.mjs`, `.agents/verify-ctl.mjs`, `zee-tool.mjs`）**：
  - `blind-eval.mjs` 新增 `parseNormalizedTranscript` 同构解析 AGY `transcript.jsonl`（`tool_calls` + 双引号参数解包 + `GENERIC` 退出码关联）、Pi v1.7 `session.jsonl`（`toolCall.arguments` + `toolResult.isError`）与 Pi `--mode json` 事件流（`tool_execution_start`/`end`）；升级 `verifyTranscriptChain` 支持词法级命令真跑核验（排除 `echo`/`rg` 伪造）、`orderedSteps` 轨迹顺序、门禁非错状态、`forbiddenCommands` 与 `verifyOutcome`，内置真机正负校准矩阵并挂入 `.agents/verify-ctl.mjs` `eval-calibration`；
  - `zee-tool.mjs recall` 识别 AGY `USER_INPUT`/`PLANNER_RESPONSE`，支持多词元命中率排序并默认折叠 `superseded` ADR 与旧审计行。
- **[P0-5] 显式单刀触发词去重与 Pi 防旧副本遮蔽 + 独立审查核对原始需求 + 零轮次结构化交接（`skills/zee-*/SKILL.md`, `roles/*.md`, `playbooks/feature.md`, `pi-extension/index.ts`, `zee-tool.mjs`）**：
  - 清理全部 11 个 `disable-model-invocation: true` 显式单刀 `description` 中的正向口语 `触发词：`（加单测门禁）；Pi 在 `before_agent_start` 过滤外部同名旧副本并注入包内 3 个自动技能，精简常驻提示词；
  - `roles/coder.md` 与 `roles/ui.md` 升级 `STATUS: DONE | BLOCKED | NEEDS_DECISION` 与 `UNCERTAINTIES` 回执；`roles/reviewer.md` 与 `zee-review` 强制第 1 步核对原始需求与 `<busDir>/plan.md` 验收标准（漏做未拆单判 `CHANGES_REQUESTED`）并扩充 `NEEDS_HUMAN_REVIEW`；`playbooks/feature.md` 锁死 `standalone: true` 仍须拉起独立子代理盲审；
  - `resolve-model`/`zee_subagent` 顺路内联角色简报装配，并在 `update-state --unit-upsert`/`zee_subagent` 收尾自动校验回执与干净工作树。
- **[P1-1] 全维度硬预算断路器、只读子代理自动绑总线与 `edit↔fail` 乒乓死循环早停（`guard-core.mjs`, `zee-tool.mjs`, `pi-extension/index.ts`）**：
  - 共享 `checkBudgetGate` 对 `maxDelegates`/`maxCostUsd`/`maxDurationMinutes` 执行 100% 派发前硬阻断，单单元连败 2 次自动钳制 `blocked`；Pi 省略 `busDir` 时自动绑定活跃总线，并新增归一化构建/测试命令连败 3 次与 6 步二元交替周期早停。
- **[P1-2] `update-state` 最小图防撞校验 + `doctor` 接棒与 Pi 压缩防失忆（`zee-tool.mjs`, `agy-guard.mjs`, `pi-extension/index.ts`, `hud.ts`）**：
  - `update-state` 内置 `dependsOn` 悬空/环硬拦截、同波次 `files[]` 重叠告警、`readyParallelBatch` 与 `allRemainingBlocked` 计算（全阻塞时 AGY `Stop` 立即转 `handoff`）；`doctor --repo` 输出 24h `activeRuns` 与高频 `systemicFindings`；Pi 监听 `session_compact` 注入 `nextTurn` 总线胶囊。
- **[P1-3] 全链路写前敏感信息脱敏 `redactSensitiveText`、`<busDir>/events.jsonl` 与跨宿主 CLI HUD（`repo-utils.mjs`, `provider-health.mjs`, `hud-render.mjs`, `zee-tool.mjs`, `pi-extension/index.ts`）**：
  - 在 `decisions.tsv`、`state.json`、`provider-health.json`、`partial-*.md` 与 `<busDir>/events.jsonl` 写盘前统一强制脱敏密钥与凭证；`init-run` 记录 `runId`、`zeeVersion` 与 `skillsDigest`；`list-runs --hud` 与 `doctor --repo --hud` 输出与 Pi `/zee-hud` 同构的终端面板。
- **破坏命令检测补漏（`guard-core.mjs`, `worker-guard.ts`）**：跨家族审查实测发现的漏拦与误拦，全部先写红灯测试再修：
  - 拦截删除会话目录或仓库根（`rm -rf ./*`、`rm -rf "$PWD"`、`cd .. && rm -rf <仓库>`），`rm -rf ./dist` 这类子目录清理照常放行；
  - 识别 `command`/`exec`/`nohup`/`time`/`nice`/`timeout` 包装前缀，`find -delete` / `-exec rm`（带 `-name`、`-mtime` 等收窄条件时放行），以及 `echo`/`printf … | xargs rm -rf`；
  - 展开双引号内的 `$()`、未加引号 heredoc 正文里的命令替换、喂给 shell 的 heredoc 与 here-string；喂给数据库客户端的 heredoc 正文检查 `DROP DATABASE`；
  - `git push --mirror` 视为强推；Windows 下 `/c/…`、`/cygdrive/c/…` 路径按盘符路径判断；
  - 修复误拦：`psql -c "SELECT 1" | grep "DROP DATABASE prod"` 不再拦截（DROP 文本须在数据库客户端本身或其上游）；
  - 残留风险：解释器内的删除（`node -e`、`python -c`）和经变量间接引用的目标仍不在检测范围；这层守卫只防误操作，不是沙箱。
- **子代理写入守卫补漏（`worker-guard.ts`, `guard-core.mjs`）**：
  - 只读/门禁角色（scout / architect / judge / verifier / reviewer）的终端写入（重定向、`cp`/`mv`/`rm`/`touch`/`sed -i`、PowerShell 写文件 cmdlet）与 `write` 工具同一规则：只允许写总线、运行根与 `/tmp/zee-*`；
  - 受保护门禁与 riskPaths 判断补上 `mv -t`、`cd`/`pushd`/`Set-Location` 之后的相对路径、PowerShell `New-Item`/`Rename-Item`/`Tee-Object`；
  - 拦截删除远端受保护主干分支（`git push --delete origin main`、`git push origin :main`）。
- **worktree 清理不再丢本地数据（`repo-utils.mjs`, `zee-tool.mjs`, `index.ts`）**：新增 `listUnsavedWorktreeEntries`，`cleanup-worktrees --prune-safe`、`worktree-create` 与 Pi 覆盖同名 lane 时，把被忽略但不可重新生成的文件（如 `.env`、本地数据库）和被 `status.showUntrackedFiles=no` 隐藏的未跟踪文件算作未保存数据，分到 `keep_dirty` 或拒绝覆盖；`node_modules`、`dist`、`*.log` 等可重新生成的内容不阻塞回收；读不到 git 状态时一律保留。输出新增 `ignoredFiles`、`statusUnknown` 字段。
- **文件锁不再抢存活进程的锁（`fs-atomic.mjs`）**：`withFileLock` 原先在锁超过 `staleMs`（15 秒）后不管持有者是否存活都会回收，慢操作会丢更新。现在持有者存活时只在锁年龄超过 `max(staleMs × 20, 5 分钟)` 时回收（防 PID 复用），持有者退出则立即回收；回收时核对锁内容，发现已被他人重新持有就放回原位。
- **只读角色越权不再回滚共享工作区（`index.ts`）**：原先只读角色运行后，会把运行期间共享工作区里的所有新改动 `checkout` 或删除，连同主会话和用户同一时段的改动。现在共享工作区只标 `[ROLE_VIOLATION]` 并列出新改动路径，不回滚；独占 worktree 仍自动回滚。只读角色的写入已由 worker-guard 在执行前拦截。
- **夜间续跑不再误判停滞（`guard-core.mjs`）**：“有没有进展”的指纹原先只看 HEAD、`git status` 状态行和单元状态；连续修改同一个文件时状态行不变，第 3 轮就被判停滞。现在指纹加入脏文件内容（最多 200 个文件、单文件 2MB 以内读内容，更大的用 mtime），并列出未跟踪目录里的单个文件；原样重写仍算停滞。
- **AGY Stop 钩子不再接管其他会话的夜间运行（`agy-guard.mjs`）**：请求没有 `conversationId` 时，原先会匹配任意会话的夜间运行，并可能把它改成 `handoff`。现在先用 `ANTIGRAVITY_CONVERSATION_ID` / `PI_SESSION_ID` / `T3CODE_THREAD_ID` 补上会话 ID；仍没有时只匹配未绑定会话的运行，与 Pi 端规则一致。PreToolUse 的无人值守判断同步。
- **审查员简报写明作者与审查模型家族（`guard-core.mjs`, `index.ts`, `zee-tool.mjs`）**：`authorFamily` 原先只用于选模型和跨家族拦截，不进入审查员提示；审查员不知道自己是否跨家族，只能按角色卡保守地标 `[单家族降级]`。现在 reviewer / judge 简报加「跨家族审查上下文」段，写明作者家族、审查模型家族，以及报告首行要不要标 `[单家族降级]`；Pi `zee_subagent` 与 `resolve-model --bus` 生成的简报规则一致。
- **worktree 锁判断统一（`repo-utils.mjs`）**：CLI 和 Pi 各有一份 `isWorktreeActiveLocked`，锁里没有 pid 时 CLI 视为占用（2h 内），Pi 视为空闲并可能覆盖目录。现在两端共用 `repo-utils.mjs` 的同一实现，按 CLI 规则处理。
- **写入检测与删除检测共用同一套命令前缀与切目录解析（`guard-core.mjs`, `worker-guard.ts`）**：
  - `worker-guard.ts` 原先自己剥前缀，只认 `VAR=`、`env`、`sudo`、`command`，`nohup`/`time`/`timeout`/`exec`/`nice` 开头的命令能改受保护门禁与 riskPaths；现在改用 `guard-core.mjs` 的 `stripLeadingEnvAssignments`；
  - 删除检测原先只跟踪 `cd`/`Set-Location`/`sl`，`pushd .. && rm -rf <项目目录>` 放行，`pushd dist && rm -rf ./*` 反而误拦；现在两处共用新增的 `parseCdCommand`（`cd`/`pushd`/`chdir`/`Set-Location`/`Push-Location`，支持 `-Path:` 写法，`cd -`、`pushd -n` 保持当前目录）。
- **测试不再受宿主环境影响（`tests/zee-tool.test.mjs`, `tests/install.test.mjs`）**：
  - `zee-tool` 测试的子进程原先继承宿主会话的 `PI_MODEL` 等变量，在 Pi 里跑 `npm test` 时 resolve-model 把作者家族推断为当前会话模型，用例失败；现在子进程去掉 `PI_*`、`ANTIGRAVITY_*`、`T3CODE_*`、`CODEX_*`、`CLAUDECODE` 等宿主变量，用例需要时显式传入；
  - `install` 测试在 Windows 上用目录联接（junction）模拟悬空软链，未开开发者模式时不再报 `EPERM: operation not permitted, symlink`。
- **state.json 只有一个读写入口（新增 `skills/zee/scripts/lib/run-store.mjs`）**：
  - 原先 CLI、Pi 扩展、AGY Stop 钩子各自读写 state.json（7 处写入、6 个查找函数），会话匹配、过期判断、状态大小写各写一份，本轮 E3、K3 这类缺陷都由此产生。现在写入统一走「加锁 → 重读 → 原子写入」，查找统一走 `listRunEntries`，会话规则只在一处定义（owner / visible / reminder 三种，各调用点沿用原规则），派发账本与用量累加两端共用；
  - 新旧对照：查找 122 项中 113 项一致，预算与状态写入 92 项全部一致；
  - 行为变化：`mode`/`status` 不再区分大小写；`conversationId` 不是字符串时按未绑定会话处理；`recall` 从仓库子目录调用也能找到运行，仓库键是文件时不再报 `ENOTDIR`；内容是 JSON 数组的损坏 state.json 不再被 `list-runs`/`recall` 列出。

- **shell 解析只实现一次（新增 `skills/zee/scripts/lib/shell-parse.mjs`）**：
  - 切词、分段、命令前缀剥离、切目录、命令替换与 heredoc 展开、重定向目标原先分散在 `guard-core.mjs` 与 `worker-guard.ts`（`exeBasename` 等有两份），现在原样搬到 `shell-parse.mjs`，删除检测与写入检测都只调它；`guard-core.mjs` 继续导出原有名字，调用方不用改；
  - 语料固化为 `tests/fixtures/shell-guard-corpus.json`：删除检测 139 条、写入检测 52 条命令 × 检测/coder/reviewer 三种判定；
  - 新旧对照：语料 0 处变化；删除检测 20000 条随机用例 0 放宽、0 抛错；写入检测 20000 轮随机用例（10 万次判定）全部一致。行为不变。
- **配置文件只有一个读取入口（新增 `skills/zee/scripts/lib/zee-config.mjs`）**：
  - 原先 `zee-config.json` 的路径解析有 5 份、读取有 4 份（`zee-tool` 的 resolve-model 与 doctor、`provider-health.mjs`、Pi 扩展），`zee.project.json` 的读取有 2 份（`guard-core.mjs` 的缓存读取、`zee-tool` 的 `detectProjectProfile`），各自 `JSON.parse` 加 `try/catch`；现在都调 `zee-config.mjs`，读取结果带错误码（`CONFIG_NOT_FOUND`、`CONFIG_NOT_FILE`、`CONFIG_UNREADABLE`、`CONFIG_INVALID_JSON`、`CONFIG_NOT_OBJECT`），由调用方决定报错、告警还是按没有配置处理；
  - 新增特征测试：配置缺失、JSON 损坏、内容为 null/数组/数字、配置路径是目录、相对路径与环境变量带空格、缓存改写与失效、项目配置损坏与字段类型错误；
  - 新旧对照：CLI 102 项、库函数 58 项全部一致。行为不变：各命令的输出文案和退出码与原先相同。
- **`zee-tool` 子命令可在进程内调用（`zee-tool.mjs` 导出 `run(args, io)`）**：
  - 子命令原先直接调 `console.log` / `console.error` / `process.exit`（共 84 处），只能起子进程测试。现在输出经 `printOut` / `printErr`，退出改为抛 `CliExit`，由入口统一转成退出码；CLI 入口只负责把结果写到终端并设置 `process.exitCode`；
  - `run(args, { env, cwd, stdin, stdout, stderr })` 返回 `{ code, stdout, stderr }`，调用期间临时替换 `process.env` 与工作目录、清空 git 根目录与项目配置缓存，结束后恢复；多次调用排队执行；
  - `tests/zee-tool.test.mjs` 改为进程内调用，另加一条冒烟测试核对 9 组参数下 `run()` 与 CLI 子进程的 stdout、stderr、退出码逐字一致；
  - 新旧对照：原 19 个用例的 151 次调用，新 CLI 与旧 CLI 归一化后全部一致（只有 `doctor` 统计的本仓库未提交改动数随工作区变化）；进程内 `run()` 与旧 CLI 的差别只有 git 子进程自己写的 `Preparing worktree ...` 提示，它直接写到宿主 stderr，不进 `run()` 的返回值；
  - `zee-tool.test.mjs` 耗时 39.1s → 24.8s（不含新增冒烟测试）；`npm test` 同机前后各跑一次 47.3s → 29.9s。剩余时间主要花在用例自己起的 git 进程上。
  - `provider-health.mjs` 的默认记录路径（`~/.local/state/zee/provider-health.json`）与 `ZEE_COOLDOWN_429_MS` / `ZEE_COOLDOWN_5XX_MS` 原先在模块加载时读取，进程内换 `env` 调 `run()` 会写到加载时的 HOME、沿用加载时的冷却时长；现改为调用时读取（导出 `defaultProviderHealthPath()`，`DEFAULT_PROVIDER_HEALTH_PATH` 常量移除）。附带变化：`ZEE_COOLDOWN_*` 为负数或 `Infinity` 时原先原样生效，现在回落到默认值（30 分钟 / 5 分钟），与 0、非数字的处理一致。
- **HUD 宽度计算与单元状态只实现一次（`hud-render.mjs`）**：
  - `pi-extension/hud.ts` 原先自带一份 `codePointWidth` / `textWidth` / `clipText` / `unitGlyph` / 预算截断线计算，与 `skills/zee/scripts/lib/hud-render.mjs` 重复。现在 `hud-render.mjs` 导出 `unitStatusKind`、`unitGlyph`、`progressFilledCells`、`deriveDelegateBudget`，Pi HUD 经 `lib-bridge.ts` 复用，`hud.ts` 继续导出 `textWidth` / `clipText` / `deriveDelegateBudget`，调用方不用改。
  - `pi-extension/index.ts` 的 `deriveUnitProgressFromHudRun` 与 `readActiveRunUnitProgress` 共用一个 `unitProgressOf`。
  - 新增特征夹具 `tests/fixtures/hud-render-snapshots.json`（由迁移前代码生成）：11 种运行状态在 24/40/90/160 列宽下的渲染、21 条宽度与截断语料、8 组预算输入，`tests/pi-extension.test.mjs` 逐行比对。
  - 新旧对照：160 组渲染快照与 147 组截断结果逐字节一致；随机 2 万轮 CLI 快照、Pi 渲染与预算计算 0 差异。
  - 行为变化：Pi HUD 的 `deriveDelegateBudget(null)` 原先抛错，现在返回默认预算；`delegatesDispatched` 为负数时 Pi HUD 原先抛 `Invalid count value`，现在按 0 画进度条。
- **`cleanup-worktrees` 并行查询各 worktree 的 git 状态**：
  - 原先每个 worktree 依次执行 `git status`、`merge-base --is-ancestor` 和 squash 判定（merge-base、diff、patch-id、log），默认基线的 6 个候选引用也逐个 `rev-parse`。现在候选引用并行解析，各 worktree 的只读查询最多 8 个同时进行；分桶、回收和输出仍按 `git worktree list` 的顺序逐个处理。
  - `--prune-safe` 删除前对将被回收的 worktree 再执行一次 `git status`，防止并行查询之后才写入的数据被删除。
  - 异步执行的 git 保持原来的失败判定：squash 判定里的 `diff`、`patch-id`、`log` 按 stdout 与 stderr 合计计算缓冲上限（超过即按未合并处理），`git diff` 的 stderr 照常转发到 `zee-tool` 的 stderr，并按 worktree 顺序输出。新增测试：stdout 与 stderr 各不到 10MiB、合计超过时，worktree 保留为 `review_unmerged`。
  - 新增 `listUnsavedWorktreeEntriesAsync`（`skills/zee/scripts/lib/repo-utils.mjs`），与同步版共用同一套判定。
  - 新增特征测试：9 类 worktree（ancestor 合并、squash 合并、未合并、detached 已合并与未合并、有改动、有被忽略数据、活跃锁、与基线同一提交）在只读、`--base main`、`--prune-safe` 三种模式下的分桶与回收结果，以及非 Git 目录的报错。
  - 新旧对照：6 个 worktree 的基准仓库上，只读、`--base main`、`--base HEAD`、不存在的 `--base`、`--prune-safe` 与非 Git 目录的输出和退出码一致；ABAB 交替 5 轮，中位数 2003ms → 832ms。
  - `worktree-create` 未改：它只执行 5～7 次 git，而且分支存在性检查不能改成一次读出全部 ref（Windows 上 loose ref 不区分大小写、packed ref 区分大小写，结果会变）。
- **修复两轮审查发现的守卫漏洞（审查范围 `fedba9a..37172a4` 与 `8a7a4dc`）**：
  - 嵌套 shell 沿用外层 `cd` 之后的目录：`cd .agents && bash -c 'printf x > zee.project.json'`、`$(...)`、`sh -c` 套 `bash -c` 现在按外层到过的每个目录解析相对路径（`pi-extension/worker-guard.ts`）。
  - 包装命令按命令名识别：`/usr/bin/timeout`、`/usr/bin/sudo`、`/usr/bin/env`、`C:/tools/nohup.exe` 与 `timeout`、`sudo` 等同等剥离，删除检测与写入检测都生效（`shell-parse.mjs` 的 `stripLeadingEnvAssignments`）。
  - 重定向目标里的反斜杠只转义 shell 特殊字符：PowerShell `'x' > .agents\zee.project.json` 不再被解析成 `.agentszee.project.json`（`extractShellRedirectTargets`）。
  - `find` 与 `sort` 不再整体当作只读命令：`find -delete`、`find -exec <写命令>`、`-fprint`、`-fls`、`sort -o`、`--output` 按写入处理；`find -exec grep` 和普通 `sort` 照常放行。
  - `git -C <dir> rm|mv|restore|checkout` 的路径相对 `<dir>` 解析。
  - `find` 的写入目标按实际作用对象判定：`-exec`/`-execdir`/`-ok`/`-okdir` 后面的命令按普通命令解析写入目标（`find . -exec touch .agents/zee.project.json \;` 被拦截）；`-delete` 和带删改命令的 `-exec` 按 `-name`/`-iname`/`-path`/`-ipath` 在磁盘上列出命中的文件逐个检查（`find . -name '*.json' -delete` 命中 `.agents/zee.project.json` 时拦截，`find scratch -name '*.json' -delete` 放行）；遍历上限 20000 条，超出时按含 `.agents` 处理。
  - 第三轮复审补漏：`-execdir`/`-okdir` 的命令按每个命中条目所在目录解析相对路径；`-name` 支持 `[[:lower:]]` 等 POSIX 字符类，无法可靠翻译的写法（`[[=a=]]`、未知字符类）按不过滤处理；`-H`/`-L`/`-P`/`-O<n>`/`-D` 之后的起始路径照常识别；`node_modules`、`.git` 默认不遍历，但 `riskPaths` 可能落在其中时照常进入（新增 `riskPathsMayReachInside`）；`sort` 合写短选项（`-so FILE`、`-rsoFILE`）里的 `-o` 也能识别。 第四轮复审补漏：`riskPaths` 写成整个目录（如 `node_modules`）时同样进入遍历；`-execdir`/`-okdir` 后面是只读命令（`grep`、`cat` 等）时不按目录展开，命中目录再多也不误拦。
  - `.agents` 目录本身受保护：`rm -r .agents`、`mv .agents x` 会让项目配置变成"缺失"，现按 `gate:project-policy` 拦截。
  - `riskPaths`、`denyCommands` 的元素必须是非空字符串，否则整份配置按 `CONFIG_INVALID_SCHEMA` 处理（子代理拦截、主会话告警），不再静默跳过。
  - `zee_subagent` 自动清理 worktree 时，有被 `.gitignore` 忽略的本地数据也保留，与 `worktree-create` 和 `cleanup-worktrees` 一致（`pi-extension/index.ts`）。
  - 新旧对照：worker-guard 随机写入命令 20000 轮共 10 万次判定 0 差异；删除检测随机 20000 条 0 放宽、0 抛错。

### Added — 专项技能与 HUD 扩展能力
- 从 `cursor/plugins/pstack`（commit `4d5593e`）移植 3 个专项技能，全部只能显式调用：
  - `/zee-interrogate`：至少派出 2 个不同模型家族的 adversary，各自在 `sandbox-export --prefix probe` 只读副本里设法打破改动或设计；主会话复跑后只保留实证发现，凑不齐家族时标 `[单家族降级]`；只报告，不修复；Pi 扩展里走 review 只读锁。
  - `/zee-reframe`：给出 8 到 12 个行内术语和 2 到 3 个邻近领域，用新术语重写需求，并产出带 `_Avoid_` 的 `GLOSSARY.md` 片段；每个引用都用 `fetch_content` 核实。
  - `/zee-unslop`：保留 pstack 的稳定规则编号（3, 5, 7–20, 22–33），每条补中文规则，代码、命令和路径原样保留。
- `scripts/install.mjs` 的 `SKILL_NAMES`、Pi 扩展命令注册与测试同步更新（Pi 命令从 8 个增至 11 个）。
- 再移植 4 个 pstack 技能，按“有副作用或高成本的手动、只读的自动”划分：
  - `/zee-arena`（手动，来自 `arena`）：至少 2 个模型家族各在独立 worktree 做一版，评分表不发给选手；裁判用 `resolve-model --role judge --author-family` 取异家族；选底子后手工嫁接，禁止取平均；实机验证后 `cleanup-worktrees`。
  - `/zee-prove`（手动，合并 `create-formal-verification-skill` 与 `maintain-formal-verification-skill`）：为关键承诺生成项目内校验技能（末尾必带 `## Coverage record` 与 `**Sync commit: \`<sha>\`**`）；`/zee-prove maintain` 四结局 `IN_SYNC` / `UPDATED` / `BUG` / `BLOCKED`，绝不改业务代码。
  - `/zee-why`（自动，来自 `why`）：只读溯源，用 `git log -L` / `blame` / PR / 决策记录回答“为什么这样写”，推断标 `[推断]`。
  - `/zee-catchup`（自动，合并 `ketchup` 与 `bro`）：只读进度速览与待拍板清单，`plain` 模式把上一条回复说成人话。
  - 自动唤醒：`zee-why` / `zee-catchup` 不设 `disable-model-invocation`，`allow_implicit_invocation: true`，Pi 路由段与 `rules/AGENTS.md` 写明触发语；Pi 里显式调用时走 review 只读锁。
- 再移植 2 个 pstack 技能（commit `c3fd895`），都只能显式调用，Pi 里走 review 只读锁：
  - `/zee-help`（来自 `poteto-help`）：回答“该用哪个技能、怎么写需求、跑偏了怎么救”，给一条可直接发送的示例话术和出处文件，不开工；需要项目状态时读 `doctor` 的 `configExists`、`repoStatus.verifyCtl`、`formalChecks`、`effectiveTrust`。技能目录由测试强制覆盖全部专项，防止新增技能后漂移。
  - `/zee-restate`（来自 `in-your-own-words`）：用自己的话复述目标、问题、完成检查、边界和不确定项，然后停下等用户纠偏。
- 新增 `/zee-automate`（来自 `automate-me`）：仅显式调用，不加只读锁；按工作区隔离挖掘最近会话并经跨切片核对与极简补问，生成或更新个人 `<handle>-mode` 技能（不与内置 `/zee-mode` 冲突）。
- 调整 Pi `/zee` 补全列表的 19 项命令注册顺序：`/zee`、`/zee-plan`、`/zee-help`、`/zee-restate`、`/zee-why`、`/zee-mode`、`/zee-hud` 置顶，其余按日常理解→验证审查→过夜复盘与个人沉淀→改写配置排布，并由单测锁定精确注册顺序。
- Pi HUD（`pi-extension/hud.ts`）改版为 1A 单行 Todo 圆角卡片：去掉单元网格、预算条、费用与决策行，只保留顶部 `TODO` 进度计数与每行「勾选框（`[x]`/`[▸]`/`[ ]`/`[✗]`）+ 任务与实时工具 + 右对齐 `子代理 · 模型 · 耗时`」，超 8 个单元自动折叠已完成项并严格对齐右边框。
- 取消“文件数 > 3”机械触发盲审，改用风险与争议触发（`skills/zee/SKILL.md`, `playbooks/feature.md`, `playbooks/design.md`）：仅在触及 `riskPaths`/安全门禁、并发/状态机/架构重设计或方案争议、多单元合流/0→1/过夜、或用户显式要求时拉起独立盲审；小改直通快轨放宽至常规 `<= 4` 文件或仅附带测试/文档同步。
- 再借鉴 pstack 三处执行纪律（不新增剧本文件）：
  - 主入口 `skills/zee/SKILL.md`：读完剧本先把步骤逐条抄进宿主待办工具（没有则写 `<busDir>/plan.md` 勾选框），按清单勾完再收口，防止跳过收尾步骤（来自 poteto-mode 的 todolist 规则）。
  - `feature.md` / `bug-fix.md`：返工和重试派全新子代理，附原始 brief、上一轮报告与失败证据，不续用带着错误前提的原子代理。
  - `bug-fix.md` 新增运行时取证（CPU profile、堆快照、trace 导入 sqlite、运行中探针），`perf.md` 剖析补堆快照与 trace；都要求修复或优化前后两份同条件采集对比（来自 runtime-forensics / trace-forensics）。
- CLI 减少 git 进程（Windows 上每起一个 git 进程约 100ms，是 CLI 耗时的主体）：
  - `doctor --repo` 的 `detectProjectProfile` 由 3 次 git（`rev-parse --git-dir`、`rev-parse --verify HEAD`、`status --porcelain`）合并为 1 次 `status --porcelain=v2 --branch`，失败时回退到 `rev-parse`；ABAB 7 轮中位数 341ms → 235ms。
  - `gate-tamper-diff` 两次 `rev-parse` 合并为 1 次，工作区模式下互不依赖的 `diff` / `ls-files` 并行执行（stderr 与报错仍按原顺序处理）；ABAB 9 轮中位数 443ms → 307ms。
  - 非仓库、空仓库、干净/脏仓库、子目录、裸仓库、含门禁篡改与中文路径的仓库共 8 类场景，新旧输出逐字段一致。
- 删除重复实现与死代码（行为不变，净减约 180 行）：
  - `guard-core.mjs`：`splitShellPipelines` 与 `splitShellSegments` 只在单个 `|` 的处理上不同，合并为 `splitShellSegments(command, { keepPipes })`；10 万条随机命令对照，新旧切分结果与 `evaluateDestructiveCommand` 判定全部一致。
  - `zee-tool.mjs`：`recall` 与 `doctor` 共用 `readFindingGroups` 读园艺队列（`recall` 的 `openFindings[]` 多带 `severity` 字段；队列文件读不了时按空队列处理，不再整体报错退出）；`resolve-model` 三个宿主分支共用尾部字段（80 种宿主/角色/作者家族组合输出逐字节一致）；删除未使用的 `UNIT_BLOCKED_STATUSES`。
  - `pi-extension/index.ts`：三处 `subagent_end` 总线事件改用同一个 `emitSubagentEnd`。
  - 删除无调用方的 `isPiSingleFamilyConfig`（`provider-health.mjs`）与 `quoteWinCmdArg`（`install.mjs`，已被环境变量传参取代）及其测试断言。
- `doctor --repo` 新增 `projectProfile.formalChecks[]`：扫描 `.agents/skills`、`.pi/skills` 等目录下带 sync commit 的项目内校验技能，用 `git diff --name-only <sync> -- <覆盖文件>` 判定 `in-sync` / `stale` / `unknown-commit` / `no-sync-commit` / `no-coverage`，过期时告警（技能目录内的驱动脚本按“先提交再记 sync commit”必然晚于 sync commit，不参与判定）；`feature.md` / `bug-fix.md` / `design.md` / `perf.md` 收口时据此自动按 `/zee-prove` B 节复核。
- Pi 扩展新增 `/zee-hud` 多行 HUD 仪表（`pi-extension/hud.ts`，`setWidget("zee-hud", …, aboveEditor)`）：
  - 工作流：当前运行 slug/状态/耗时、单元进度条与活动单元（含并行数、失败数）、委派预算条（达 70% 截断线变色并提示合流）、`resumeNext` 接棒、`decisions.tsv` 最近一条决策；
  - 子代理：每个运行中 `zee_subagent` 的角色·车道、任务摘要、模型:思考档位、耗时、轮次、成本，以及在途工具与参数或纯思考计时；结束后保留 10 分钟完成/异常行；
  - `auto`（默认）仅在有活动运行或子代理时展开；TUI 每秒刷新，RPC 退化为文本快照，Print/JSON/`ZEE_WORKER=1` 全静默；不占 footer、不注册快捷键，模式写入会话条目 `zee-hud` 并在 `/tree` 切换时恢复。

## [5.3.0] - 2026-11-27

> 基于 Zenn 全书《Cursor pstack: build the environment behind 2,500 agent PRs a month》（69 节，含 RGDD 附录）与官方 `cursor/plugins/pstack v0.15.48` 源码深度对标，在严格守住零配置自然语言直通、跨 5 宿主与零常驻膨胀的前提下，落地 P0–P1 全部核心升级并完成仓库自身验证自举。

### Added & Hardened
- **自身仓库吃狗粮与 `trustLevel` 可验证性硬闸门（P0-1 + P1-3）**：
  - 为 `zee` 自身补齐 `.agents/verify-ctl.mjs`（`doctor`/`run --json`/`cleanup` + 全链路总线冒烟）、`.agents/verify-features/`（3 份 4-H2 Feature Map）、`.agents/zee.project.json`（`trustLevel: "T3"` + `denyCommands` + `riskPaths`）、仓库根 `AGENTS.md`（`Rule -> Enforcer` 映射表）及 `package.json` `typecheck`/`verify` 脚本，使自身仓库 `doctor --repo .` 达到 `verifiability: "ready"`、`effectiveTrust: "T3"`；
  - `zee-tool.mjs doctor --repo` 机械落地 `trustLevel`（`T1`/`T2`/`T3`）可验证性硬校验与自动钳制降级，并新增 `verifyFeaturesMap` 探测，杜绝无护栏盲目升档。
- **单仓只读 `recall` 原语与外部副作用守夜止损（P0-4 + P1-3）**：
  - `zee-tool.mjs` 新增第 15 个确定性原语 `recall --repo <path> [--topic <kw>] [--days <N>] [--transcripts-dir <dir>]`，严格单仓隔离聚合 `decisions.tsv`、未闭环园艺簇、`docs/adr/`、`GLOSSARY.md` 与可选工作区转录（自动脱敏密钥并剔除 `<skill>` 展开块）；
  - `scripts/agy-guard.mjs` 升级 `.stop-guard.json` 为**外部副作用复合指纹**（`git HEAD` + 工作区脏状态摘要 + `decisions.tsv` 行数 + unit 状态签名），彻底封死空刷 `state.updatedAt` 的假进展死循环。
- **反观察者效应盲测 Eval 基础设施（P1-1）**：
  - 新增零依赖 `tests/eval/blind-eval.mjs` 与 `tests/eval/README.md`，提供 `assertBlindedText`（防泄露实验词）、`createSanitizedWorkspace` 与 `verifyTranscriptChain`（直查真实 JSONL 转录打开文件与执行命令，不信模型自报）。
- **剧本与角色方法论全面跃迁（P0-2 + P0-3 + P1-2 + P1-4，0 常驻税膨胀）**：
  - `verify.md` / `zee-verify/SKILL.md`：补齐 Feature Map 4-H2 模板（全入口覆盖 + 缺种子数据禁放宽）、`cleanup` 后证据存活验真与 `maintain` 两波三结局协议（`CLEAN` / `CHANGED` / `BLOCKED`）；
  - `plan.md` / `understand.md` / `principles.md`：融入 RGDD 轻前置（0→1 用户视角用法先行、`GLOSSARY.md` `_Avoid_` 禁用词、3 条件 ADR 及 `superseded by` 不可删历史链）、负向测试配对正向测试纪律与“机械拦截落地即删旧文字规则”；
  - `perf.md`：升级为 7 项基准核查（补齐物理极限算术与双边生产同配）、7 条由廉至贵性能口诀排序、成对停止谓词（目标+最小轮次）与单主数字汇报；
  - `roles/reviewer.md` & `ship.md` & `overnight.md`：吸收 `Comment Sicko` 注释反挖（`MUST_RESHAPE`）、Bot 评论高危禁自动跳过红线、连续已验证 PR 栈入干（Ceiling + `gh pr view` 真合并回读）以及 `decisions.tsv` 仅追加 `supersede` 行转录核验与图文风险降序晨报。

## [5.2.0] - 2026-11-27

> 基于 Poteto × Matt Pocock Skill 工程方法论研究与 5 路 Gemini 4 异构 Swarm 全栈分层审计，全面修复 5 层实测 P0/P1 缺陷，并升级为**下载即用、5 大场景零干扰自动驾驶**工作流（总体积严守轻量零常驻膨胀）。

### Added — 全场景零干扰自动驾驶与研究方法论落地
- **零配置自然语言开箱自动唤醒**：
  - 放开主入口 `skills/zee/SKILL.md` 隐式触发与 `skills/zee/agents/openai.yaml`（`allow_implicit_invocation: true`），保留 6 把专项单刀显式隔离；
  - Pi 扩展默认路由模式由 `off` 切换为 `auto`（可随时 `/zee-mode off`）；
  - Antigravity 插件新增极薄 `rules/AGENTS.md`（不劫持闲聊、工程任务直通）与专职隔离执行子代理 `agents/zee-worker.md`（`subagent: true`）；
  - `scripts/install.mjs` 新增 `--target auto`（自动探测本机 `pi`/`agy`/`npx` 一键装齐）与 `--target all`，`package.json` 增补 `"files"` 发布白名单。
- **补齐 5 大自动驾驶场景闭环（创建项目 / 新增需求 / 修改设计 / Bug 修复 / 性能迭代）**：
  - **新增 `skills/zee/playbooks/design.md`**：覆盖高保真重构、UI/交互视觉改版（桌面+移动双视口、真实渲染 0 Console Error、`--fuzz` 边界探索）与架构重设计（特征测试 + 2-Shape + 小步迁移）；
  - **0→1 空仓直通自举**：`plan.md` 明确自动驾驶默认不停门、仅 `/zee-plan` 停门；`zee-tool.mjs init-run` 新增 `--ensure-git` 一键初始化 Git 与空基线提交；`sandbox-export` 与 `gate-tamper-diff` 全面兼容非 Git / 无 `HEAD` 空目录；
  - **验证闭环与 `--fuzz` 探索层升级**：`verify.md`、`zee-verify/SKILL.md` 与 `roles/verifier.md` 解除 UI 任务禁开浏览器限制，恢复限时限步 `--fuzz` 探索压测并固化 `.agents/verify-ctl.mjs` 动态端口/隔离目录/`--json`/PID 回收契约；
  - **零配置项目体检 + 园艺队列 + 跨会话决策召回**：`doctor --repo` 零依赖输出 `projectProfile`（包管理器、测试/Lint/构建命令、应用形态、`verifiability` 与建议自治档位）；新增极简单命令 `finding add|list|resolve` 维护 `.agents/gardening-queue.jsonl`（同模式 ≥3 次标 `systemic`）；扩展 `list-runs --decisions` 赋能 `bug-fix.md`（多报错聚类 + 偶发连跑 + 两败转轨）与 `/zee-retro`（4+1 级固化 + 闭环关单）；`perf.md` 接入 `--predicate` 与实验 untracked 清理。

### Fixed & Hardened — 5 层 Swarm 审计 P0/P1 缺陷全量清零
- **Layer 1（安装分发与 AGY Stop Hook）**：
  - `scripts/install.mjs`：封装 `runCrossPlatformCmd` + `quoteWinCmdArg`（Windows `.exe` 直调 `shell: false`，`.cmd`/`.bat` 安全转义调用 `cmd.exe /d /s /c` + `windowsVerbatimArguments: true`，彻底消除 `DEP0190` 与空格/括号/`&` 参数撕裂）；停止默认删除跨宿主共享目录 `~/.agents/skills/zee*`；`installUniversalSkills` 补齐 `-g -s * -y` 与本地源优先；改用 `parseArgs({ strict: true })` 防拼错 flag 误删。
  - `scripts/agy-guard.mjs`：修复 `conversationId: null` 跨会话劫持普通窗口漏洞；移除 `continuationActive === true` 单轮二次即断尾限制，改为 `executionNum < 8` + `.stop-guard.json` 连续 2 次无进展止损；聚合 `cwd`/`workspacePaths` + `resolveGitRoot` 解决子目录漏检；先过滤 `status === "running"` 防被新 `completed` 总线遮蔽并改数值时间戳比较；未知事件默认透传 `{}`。
- **Layer 2（Pi 扩展、429 冷却与词法安全核）**：
  - `skills/zee/scripts/lib/guard-core.mjs`：补全 Windows 盘符根/系统目录保护、`Remove-Item`/`rd`/`del` 与大小写不敏感 PowerShell 参数识别、`powershell`/`pwsh`/`cmd /c`/反引号嵌套解包、Windows 路径尾反斜杠引号分词；修复 `git push --force origin HEAD`/`-o`/`--all`、`docker exec ... psql DROP DATABASE`、`/usr/bin/npm publish`/`npm --tag next publish` 绕过与 `echo bash -c`/`psql && echo DROP DATABASE`/`cat deploy-prod` 误拦；`extractModelFamily` 过滤 `inherit-parent`/`auto` 并识别 `neon`/`hydrogen`/`carbon`/`argon` 为 `gemini`；清理废弃 `init-design` 死分支。
  - `pi-extension/index.ts` & `provider-health.mjs`：修复非交互 `pi -p` (`!ctx.hasUI`) 误判子代理导致路由丢失；扩展 `plan` 锁自然语言解锁短语；分离 `readGitSnapshot` 的 `--git-dir` 与 `HEAD` 读取使空仓回滚/脏树告警生效；`prepareAtomicWorktree` 增活锁检查与安全卸载 junction；`proc.on("exit")` 增 2s 宽限定时器销毁管道防孙进程挂死，并将 junction 卸载移入 clean 分支；统一 `mapRoleToSlotName === "adversary"` 覆盖 `adversary`/`reviewer.*` 跨家族硬拦截，阻断非 Pi `bindings` 泄漏；修复带 429 正文的 `stopReason="error"` 误判与 `clearModelCooldown` 子串误清；补齐 `stderr` 上限、随机抢救文件名与 Windows 只读搜索豁免。
- **Layer 3（确定性 CLI、原子锁与模型目录）**：
  - `skills/zee/scripts/lib/fs-atomic.mjs`：Windows `openSync("wx")` 重试 `EPERM`/`EACCES`/`EBUSY`；锁体引入 UUID owner token 与 `renameSync` 原子抢占回收陈旧锁，彻底消除 TOCTOU 竞争与误删他人活锁；拒绝传入 async 回调。
  - `skills/zee/scripts/lib/repo-utils.mjs`：加固 `sanitizeSlug`（防 `..`/`.` 穿越、纯中文附短 hash 防碰撞、剥尾点与屏蔽 Windows 保留设备名）；抽公共 `unmountNodeModulesLink`（直接 `lstatSync` 处理悬空 junction）与 `resolveGitRoot`；加锁保护 `.git/info/exclude` 写入。
  - `skills/zee/scripts/zee-tool.mjs` & `models.json`：修复 `sandbox-clean` 误拒含 `.agents/zee.project.json` 的合法沙盒（引入 `.zee-sandbox-marker`）；修复 `worktree-create` Windows 重复创建因 junction 崩溃；修复 `cleanup-worktrees --prune-safe` 误删未合并 detached worktree；修复 `sandbox-export` 丢失 `.gitattributes export-ignore` 目录与无 HEAD 已暂存文件；修复 `gate-tamper-diff` 中文路径八进制乱码（`-c core.quotepath=false`）、无 HEAD 未暂存漏检，并区分纯新增测试 `testFilesAdded` 与门禁篡改 `gateFilesTouched`；`update-state` 校验前置锁外防 `.lock` 泄漏；`resolve-model` 对 T3 `delegateTarget.options` 强制 `medium` 下限、统一 standalone 字段、增加全员冷却告警与 `workhorse -> adversary` 冷却借调，彻底移除 AGY `pro`/`flash`/`flash_lite` 映射；`recommend-models` 剥离 ANSI 与警告行、去重 AGY 双后缀与 `carbon` 钳制；`models.json` 补全 `gemini-2.5-pro`/`gemini-3`/`gpt-5`/`o3`/`o4`/`gpt-4.1`/`grok-4`；`doctor` 校验仓库存在且不让非当前宿主坏配置连坐失败。

## [5.1.0] - 2026-11-27

> 基于 `zee v5.0.6` 与上游 `backnotprop/pstack v0.15.48` 双向交叉源码评审（Neon + Carbon High 双审共识），在不增加第三方依赖与常驻上下文税的前提下完成 P0 运行时加固、P1 方法论补厚与 P2 跨宿主易用性收口。

### Fixed & Hardened (P0)
- **抽取共享工具库 `skills/zee/scripts/lib/repo-utils.mjs` 并消除三处漂移与 4 个运行时隐患**：
  - 统一收敛 `sanitizeSlug`、`repoKeyFor`（Windows 归一化盘符/路径大小写防 Hash 分裂，并通过 `repoKeyCandidates` / `resolveRepoRunDir` 向下兼容既有目录）、双向冲突校验 `resolveSafeWorktreeBranch`（补齐 `zee-tool.mjs` 缺失的 `hasChildRefs`）与 `ensureNodeModulesMount`，消除 `pi-extension/index.ts`、`zee-tool.mjs`、`agy-guard.mjs` 三处重复；
  - 新增 `killProcessTree`：Windows 下子代理超时/强杀调用 `taskkill /PID <pid> /T /F` 连根回收进程树，防止孙进程占端口或引发 `worktree remove EBUSY`；
  - `zee-tool.mjs` `isWorktreeActiveLocked` 增加 12h TTL 兜底（`ZEE_WORKTREE_LOCK_TTL_MS`），防 Windows PID 复用永久锁死 worktree；
  - `pi-extension/index.ts` 与 `scripts/agy-guard.mjs` 的过夜断尾检测增加 24h 时效过滤（`ZEE_NIGHT_STALE_MS`），消除陈旧崩溃总线污染普通会话。
- **彻底闭合 `judge` 角色与跨家族防自审漏洞**：
  - 新增精简 `skills/zee/roles/judge.md`（12 行），将 `judge` 纳入 `SAFE_TIMEOUT_ROLES`；
  - 在 `pi-extension/index.ts` 与 `skills/zee/scripts/lib/provider-health.mjs` 两处同步对 `reviewer` 和 `judge` 实施 `authorFamily` 跨家族硬拦截（杜绝 `judge` 冷却切备回退至同家族 `workhorse`）。
- **清零 v4→v5 空壳契约与死锁**：
  - 移除无主 `init-design` 死锁（`/zee init` 统一归入 `plan` 锁，兼容恢复旧分支条目）；
  - 统一对齐 `package.json`、`.antigravity-plugin/plugin.json`、`agents/zee.md`、`pi-extension/index.ts`、3 份 `agents/openai.yaml` 与 `playbooks/verify.md` 版本号、命令列表与文案。

### Added & Improved (P1 + P2)
- **核心契约与实证对抗审查升级**：
  - `skills/zee/worker.md` 加入反门禁膨胀条款、基线缺陷不阻断分界、外部不可信数据防 Prompt Injection 红线与写码子代理禁对外写权限；
  - `skills/zee/principles.md` 精炼至 8 条（≤12 行，补入减法优先、边界归属、两败质疑前提、测外部行为禁废测）；
  - `skills/zee/roles/reviewer.md` 与 `skills/zee-review/SKILL.md` 真正落地 `--strict` / `--quick` 双档位，引入实证准入、爆炸半径 5 级证据阶梯与“使其安全的唯一关键事实”核验。
- **全生命周期方法论补厚（零常驻税）**：
  - `/zee-verify` 补齐 `init`（`launch`/`doctor`/`run`/`cleanup` + 清理不删 `<busDir>` 证据 + 双向验真“能失败”）与 `maintain`（防腐保鲜禁改业务源码）；
  - `/zee-retro` 升级为实证验盘 + 4 级环境固化阶梯（架构 → 类型/Lint → 行为测试 → 文档 + Bite Proof + `Rule -> Enforcer` 表）；
  - 升级 `playbooks/plan.md`（Prototype-First 激活 `sandbox-export --prefix probe` + `sharpen` 双追问 + `architect` 2-Shape 对比）、`playbooks/perf.md`（`benchmark-checklist` 5 验 + `hillclimb` 循环）、`playbooks/bug-fix.md`（二分取证、禁猜测补丁、务实最小复现脚本）、`playbooks/overnight.md`（`ketchup` 晨报结构 + 挂起接棒 + `phase=start` 分界），并新增 `playbooks/ship.md`（小步提交、≤40 行 PR 简报与 Bot 评论防注入分诊）。
- **跨宿主 CLI 与 Pi 锁安全收口（P2）**：
  - `zee-tool.mjs update-state` 新增 `--units-file <path|->` 绕开 Windows PowerShell 嵌套 JSON 引号转义；
  - `zee-tool.mjs provider-health` 新增 `--record <provider/model>` 打通非 Pi 宿主 429/5xx 冷却写入；
  - `cleanTsvField` 增加公式注入转义（排除默认占位符 `"-"`）并统一通过 `stripAnsiAndControl` 剥离危险 ANSI/控制字符；
  - `pi-extension/index.ts` 进入 `plan`/`review` 锁记录 `gatePreSnapshot`，在 `agent_settled` 仅对锁期间新增的非白名单脏文件发出告警；`scripts/install.mjs` 导出可测辅助函数并补全多目标单测。

## [5.0.6] - 2026-11-26

### Fixed
- **移除 AGY `hooks.json` 的 `PreToolUse` 钩子以彻底解决独立 AGY CLI 误拒所有命令的问题**：
  - Antigravity `PreToolUse` 契约要求返回 `decision`（`"allow" | "deny" | "ask" | "force_ask"`），不支持空对象 `{}` 作为透传，导致独立 `agy` CLI 在收到 `{}` 时以空 reason 拒绝执行 `run_command`；现仅在 `hooks.json` 保留明确支持 `{}` 透传的 `Stop` 过夜断尾守护。
- **统一全模型与全槽位最低思考档位为 `medium`（禁用 `low`）**：
  - 更新 `skills/zee/models.json`（`effortLadder` 为 `["medium", "high", "xhigh"]`，`large`: `xhigh`/`high`、`medium`: `high`/`medium`、`small`: `medium`/`medium`）；
  - `zee-tool.mjs` 在 `recommend-models`、`resolve-model`（自动抬升遗留 `"low"`）与 `doctor` 中统一强制 `medium` 下限，并同步更新 `skills/zee-setup/SKILL.md` 及本机 `~/.agents/zee-config.json`。

## [5.0.5] - 2026-11-26

### Added & Fixed
- **对齐 `pstack` 能力梯队与预算阶梯，重构模型自动分配机制**：
  - 新增 `skills/zee/models.json` 声明式能力梯队（`flagship` / `fastQuality`）与预算思考阶梯（`large` = `xhigh`/`medium`、`medium` = `high`/`low` 推荐、`small` = `medium`/`low`），并将 `deepseek` / `gemini-3.8` / `mini` / `lite` 等降智/轻量通道隔离进 `optInOnly`，禁止自动入选；
  - `zee-tool.mjs` 新增异步支持管道的 `recommend-models` 子命令（同时兼容 `pi --list-models` 文本表、T3 `orchestrator_capabilities` JSON 与模型列表 JSON），自动去重同类路由别名并输出异构 3 槽位推荐；
  - `resolve-model` 与 `doctor` 新增 `inherit-parent` / `auto` / `inherit` 父模型别名支持；
  - 重写 `/zee-setup` 引导流程：取消 `"reply ok"` 严苛匹配与测速竞速误配，直接按能力梯队推荐，默认即得 `gpt-6.2-astra` / `claude-sonnet-5-5` / `gemini-4-hydrogen` / `gpt-6.1-sol` 等一线主力。

## [5.0.4] - 2026-11-26

### Fixed & Improved
- **彻底修复 `/zee-setup` 与 `zee-tool.mjs` 跨宿主串台，实现严格单宿主隔离**：
  - `detectActiveHarness()` 优先识别 `T3CODE_THREAD_ID` / `T3_ACP_MCP_*` 返回 `"t3"`（不再与独立 AGY CLI 混淆），并新增 `runtimeProvider` 标识当前宿主内的运行提供方；
  - `skills/zee-setup/SKILL.md` 先查 `doctor.activeHarness` 再按宿主单线分支：`t3` 仅调一次 `orchestrator_capabilities`（0 条 shell 探活、0 次跑去 `pi --list-models`），`antigravity` 直接按 Gemini 4 代际锁设 `inherit` + `swarmModel`，`pi` 仅探活自身头部候选并只写入 `harnesses.<activeHarness>.slots`（完整保留其他宿主分区）；
  - `zee-tool.mjs` 新增 `harnesses.<h>.slots` 多宿主共存Schema，并修复 legacy 仅含 `bindings.pi` 的 `slots` 串读到 `t3`/`agy` 的漏洞；为 `t3` 输出 `delegateTarget`（含 `providerInstanceId` / `model` / `options`），同时修复 `normalizeModelForAgy` 将 `gemini-4-hydrogen` 等误映射为 `flash`/`pro` 的代际锁隐患；
  - `provider-health.mjs` 与 `pi-extension/index.ts` 优先支持 `harnesses.pi.slots` 且不串读 `harnesses.t3` / `harnesses.agy`。

## [5.0.3] - 2026-11-26

### Added
- **恢复极简独立命令 `/zee-setup`**：专职枚举当前宿主模型、30s 轻量实机探活、确认 `fast` / `workhorse` / `adversary` 三槽位跨家族分配并写入 `~/.agents/zee-config.json`（Schema v3），同步注册进 Pi 扩展（8 个扩展命令）与多宿主安装器，且不带重型初始化历史包袱。

## [5.0.2] - 2026-11-26

### Added
- **新增 `skills/zee/playbooks/understand.md`**：吸收 `pstack` 的 `how`/`why` 动态只读摸底与 `matt-pocock-skills` 懒沉淀理念，面向接手陌生老项目提供现状运行流追踪、`git log` 历史溯源与极薄 `AGENTS.md` / `GLOSSARY.md` 按需沉淀规范（不生成易过时静态目录地图，也不增加额外斜杠命令）。

## [5.0.1] - 2026-11-26

> 基于 `D:\proj\poke-zee` 真实 Pi RPC 全链路实战与 `gemini-4-neon` 独立监督审查（`6.4 / 10`）暴露的 P0/P1 缺陷实施专项修复。

### Fixed
- **[P0] 修复展开 `<skill>` 消息后 `writeGate` 只读保护锁 0ms 自毁漏洞（`pi-extension/index.ts`）**：
  - `before_agent_start` 优先解析 `<skill name="...">...</skill>` 及其尾随参数再推算 `nextGate`，彻底修复 `/zee-verify run` 与 `/zee plan|review|init` 刚上锁即被重置为 `none` 的漏洞。
- **[P0] 修复 `update-state` 多参数覆盖、无锁并发丢 unit 与 Windows `renameSync` EPERM 留孤儿临时文件（`skills/zee/scripts/lib/fs-atomic.mjs`, `zee-tool.mjs`, `provider-health.mjs`, `pi-extension/index.ts`）**：
  - 新增 `withFileLock` + `atomicWriteJson` 共享原语；支持多次 `--unit-upsert` / `--fallback` 累加及 `--units` 批量 upsert，杜绝并发覆盖与 `.tmp.*` 孤儿残留；恢复轻量 `log-decision` 原语写入 `decisions.tsv`。
- **[P0] 修复 `gate-tamper-diff` 门禁目录与剧本文件漏监（`zee-tool.mjs`）**：
  - `isGateFilePath` 新增对 `.agents/verify-ctl*`、`.agents/zee.project.json`、`verify-*/` 及单数 `test/` 目录的监测。
- **[P1] 对齐预算字段、`verifier` 槽位、worktree 基线检查与 Pi 过夜防断尾提醒**：
  - `recordSubagentBudgetAndCutoff` 同时兼容 `budget.maxDelegates ?? budget.maxSubagents`；`mapRoleToSlotName("verifier")` 对齐为 `"workhorse"`；`resolve-model --harness pi` 直接输出 `subagentArgs`；`doctor --repo` 检测 `hasHeadCommit` 与脏区；`agent_settled` 增加未收尾 `night` 状态提醒；更新 `plan`/`feature`/`bug-fix`/`overnight` 剧本及 `zee-plan`/`zee-retro` 技能防止刷 `todo` 超时与复盘脱离实盘。
- **[P1] 收口优化：死进程 `.tmp.*` 清理、子代理短超时下限与“先落袋再加餐”规则**：
  - `fs-atomic.mjs` 新增 `cleanStaleTempFiles`，在 `init-run` 与 `update-state` 时自动清理陈旧/死进程孤儿 `.tmp.*`；`pi-extension/index.ts` 新增 `resolveEffectiveSubagentTimeout`，为研发/审查类子代理施加 `120s` 最小安全超时下限；剧本补充“先落袋再加餐”、默认轻量验证不强拉 Playwright、`zee-review` 聚焦 diff 且省略 `timeoutMs`，本地 `zee-config.json` 将 `adversary` 思考强度调为 `medium`。

## [5.0.0] - 2026-11-26

> 架构大瘦身：**个人主厨 + 可过夜（Personal Head Chef + Overnight Ready）**，从重度仪式与 TUI 状态机全面回归“核心门禁 + 按需剧本 + 3 槽位多模型 + 真实无人值守”。

### Removed
- 彻底删除重量级控制台与状态机：`pi-extension/fsm.ts`、`pi-extension/hub-ui.ts`、`pi-extension/bus-sync.ts`、`/zee-hub`、`Ctrl+Alt+H` / `F2` 及 `@earendil-works/pi-tui` 依赖。
- 移除冗余技能与模板碎片：`skills/zee-arch`、`skills/zee-init`、`skills/zee-setup`、`skills/zee/references/*`、`skills/zee/disciplines/*` 以及重复的 `agents/zee-*.md` 子角色文件。
- 移除 `guard-core.mjs` / `worker-guard.ts` 中高误报的 `checkBashUnderGate` Bash 写入正则猜猜看；移除 `zee-tool.mjs` 11 个边缘分析/补丁子命令（保留最硬核的 11 个执行原语）。
- `gate-tamper-diff` 默认不再扫描普通 IP 字面量，仅保留门禁篡改、抑制注解、高危密钥前缀与 UTF-8 `\uFFFD` 乱码审计。

### Changed & Added
- **Skill 与角色极致瘦身**：`skills/zee/SKILL.md`（≤4 KB）配合 `principles.md`、6 份按需 `playbooks/*.md`（`plan` / `feature` / `bug-fix` / `perf` / `verify` / `overnight`）与 6 份极简 `roles/*.md`。
- **3 槽位模型配置（Schema v3）**：`zee-config.json` 简化为 `fast` / `workhorse` / `adversary` 三槽位，配合 `--allow-standalone` 单兵降级，零配置也能开箱即用。
- **Pi 扩展聚焦执行稳定性**：保留 `/zee`、`/zee-plan`、`/zee-verify`、`/zee-review`、`/zee-night`、`/zee-retro`、`/zee-mode` 与增强版 `zee_subagent`（429/5xx 跨通道冷却与 0ms 切备、`authorFamily` 跨家族拦截、worktree 隔离与 `node_modules` junction、>2KB 输出抢救、只读越权回滚与 70% 预算提示）。

## [4.2.2] - 2026-11-26

> 专项修复 `v4.2.1` 真实程序员 7 场景复测（`8.8 / 10`）中通过真机 Pi CLI + PTY 冒烟抓出的 4 项 P0/P1 现网缺陷与 P2 体验细节。

### Fixed
- **[P0] 修复真实 Pi CLI 中 `429/5xx` 熔断器与预算免扣 0% 生效的现网缺陷（`pi-extension/index.ts`, `skills/zee/scripts/lib/provider-health.mjs`）**：
  - Pi CLI 遇 HTTP 429 自动内部退避重试 4 次、每次发出 `message_end(stopReason="error")` 空消息；此前 `index.ts` 无条件 `details.usage.turns += 1` 将 `turns` 推成 `4`，导致 `provider-health.mjs` 的 `turnCount > 1` 误判为非瞬态失败。
  - 修复后，零产出/零工具调用/零输出 token 的 `stopReason="error"` 重试不再递增 `turns`，且 `classifyTransientProviderFailure` 同步校验 `hasToolCalls` 与 `outputTokens`，真正兑现 429 跨会话 30m 冷却、0ms 切备与预算免扣。
- **[P1] 修复正常任务推进 >5s 永久误报 `⚠ /tree rollback drift` 与 `!` 徽章（`pi-extension/index.ts`）**：
  - `busAheadOfBranch` 漂移检测收敛为仅在 `restoreState()`（`session_start` / `session_tree`）分支恢复时校验；当前会话自身执行 `init-run`、`update-state`、`log-decision`、`/zee-review --strict` 与 `zee_subagent` 写盘时不再触发假漂移告警，并同步刷新 `branchEntryTs`。
- **[P1] 修复 Markdown 加粗 `VERDICT: **PASS**` 触发 `G-02` 假告警（`pi-extension/index.ts`）**：
  - 放宽 `VERDICT` 正则为 `/\bVERDICT\*{0,2}\s*:\s*[*`_\s]*(PASS|FAIL|REVISE|INCONCLUSIVE)\b/i`，兼容加粗与反引号格式，杜绝 Verifier 已 PASS 却误报 `gate1=missing`。
- **[P1] 修复 `sandbox-clean` 在 `cwd === sandboxDir` 自拒与 `review🔒` 沙盒 `cp ... 2>&1` / `patch` 误拦（`skills/zee/scripts/zee-tool.mjs`, `skills/zee/scripts/lib/guard-core.mjs`）**：
  - `cmdSandboxClean` 校验不再将 `process.cwd()` 误当受保护仓库（仍严禁删 `.git` 或 `.agents/zee.project.json` 目录，且删除前若身处沙盒则先切出至 `os.tmpdir()`）；
  - `guard-core.mjs` 新增 `stripShellRedirectionTokens` 剥离 `2>&1`、`2>/dev/null` 等重定向 token，彻底修复 `cp -R node_modules $S/node_modules 2>&1` 被误判目标为 `2>&1` 的问题；仅在严格位于 `/tmp/zee-*` / `os.tmpdir()/zee-*` 沙盒内且无逃逸参数时放行 `patch`（仓库内 `patch` 仍硬拦截）。

### Improved
- **[P2] TUI Hub 80 列与换行加固（`pi-extension/hub-ui.ts`）**：`fitToWidth` 与 Tab 4 `inv.error` 清洗嵌入 `\r\n` 彻底防裂框；宽度 `<94` 列时 Hub Tab 栏自动切换短标签（`1总览 2车道 3门禁 4树/费 5控制`），80 列下全部 5 个标签完整可见。
- **[P2] FSM 生命周期收敛（`pi-extension/fsm.ts`, `pi-extension/index.ts`）**：`init-design` 在 M0 落盘自动解锁且存在活跃总线时平滑进入 `EXECUTING`（不再跌回 `IDLE`）；无总线的单轮辅助命令（`/zee-setup`、`/zee recall`、`/zee-retro`）在 `agent_settled` 后自动回归 `IDLE` 保持 HUD 零噪音。
- **[P2] 花园队列关闭闭环与 `mine-transcripts` 降噪（`skills/zee/scripts/zee-tool.mjs`, `skills/zee-retro/SKILL.md`）**：新增 **`zee-tool.mjs resolve-finding --repo <repo> --pattern <slug> [--note <text>]`**（追加审计关闭已固化 `systemic` 簇，`list-findings` 默认仅显示未关闭项并支持 `--include-resolved`，若日后复发自动重新计数）；`mine-transcripts --mode retro` 过滤 ADR/文档与 `<skill ...>` 展开块，大幅降低 `human_correction` 误报。
- **[P2] 文档防误导修正（`greenfield.md`, `zee-review/SKILL.md`, `overnight.md`）**：明确 Pi 端禁止手传 `--inc-delegates`/`--delegate-id`，并明确 `reviewers[0]` 429 或备胎同家族时继续顺位尝试 `reviewers[1..N]`。

## [4.2.1] - 2026-11-26

> 专项响应 Mac mini 端 7 场景真实程序员实战体验评测反馈（`8.1 / 10` 报告中的 8 大体感痛点与 5 条高杠杆建议）。

### Added
- **跨会话 `429/5xx` 熔断冷却与 `0ms` 健康切备（`skills/zee/scripts/lib/provider-health.mjs`, `zee-tool.mjs provider-health`, `pi-extension/index.ts`, `pi-extension/hub-ui.ts`）**：
  - `zee_subagent` v2.4 将 HTTP `429`（默认 `30m` TTL）与 `5xx`（默认 `5m` TTL）建连即败记录至 `~/.local/state/zee/provider-health.json`，**彻底免扣 `delegatesDispatched` 预算名额**；后续 `zee_subagent` 与 `zee-tool.mjs resolve-model`（无 `--ignore-cooldown` 时）直接 `0ms` 自动切换健康备胎（遵守跨家族审查隔离）。
  - 新增 `zee-tool.mjs provider-health [--clear [modelKey]]` 并集成进 `doctor`；Hub Tab 4 新增冷却通道清单、Tab 5 新增 `[h]` 一键清理冷却操作。
- **Pi 11 干净命令去重（`package.json`, `pi-extension/index.ts` `expandBundledZeeSkill`）**：移除 `package.json` 中的 `pi.skills` 暴露，改为 `pi-extension/index.ts` 直接读取并展开仓库内置 `skills/<name>/SKILL.md`，消灭 Pi 命令列表 19 项 `/skill:zee*` 重影。
- **`/zee-review --strict / --quick` 双档位与 **`L1.5` 轻量快轨**（`skills/zee-review/SKILL.md`, `skills/zee/SKILL.md`, `pi-extension/index.ts`）**：
  - `/zee-review` 默认 `--strict` 在 Pi 扩展层机械自动创建独立 `review-*` 总线并追踪跨家族 `Reviewer` 派发（跳过则记录 `G-02` 告警），`--quick`（目标 `<45s`）用于小 diff 轻量只读快审；`/zee` 路由新增 `L1.5` 轻量快轨降低 `≤3` 文件小修耗时。
- **HUD/流式实时心跳深化**：`HEARTBEAT_INTERVAL_MS` 缩短至 `10s`，实时输出 `turns`、`cost` 与纯思考 `thinking=Xs`；Layer 1 `formatWorkerLine` 同步显示 `t<turns>` 与 `$<cost>`。

### Changed & Fixed
- **解除只读锁 3 类“自伤”摩擦（`skills/zee/scripts/lib/guard-core.mjs`）**：
  - 严格在 `/tmp/zee-*` / `os.tmpdir()/zee-*` 沙盒内放行本地 `git -C ... init/apply/add/commit/...`（**绝不含 `push`**）；
  - `cp` 识别 `-t <dir>` / `--target-directory=<dir>` 并支持 `${TMPDIR:-/tmp}` 沙盒变量绑定；
  - `<busDir>`（`RUNS_ROOT`）及白名单目标文件放行受控 `sed -i` / `perl -i` 与解释器写操作（业务源码与逃逸 `..` 仍硬拦截）；
  - `review`/`plan` 锁下精准放行清理 `.gitignore` 忽略且零 tracked 文件的标准构建/测试产物目录（`test-results/`、`dist/`、`playwright-report/`、`coverage/` 等，严禁删 `.git`/`node_modules`/`.env*`）。
- **修复功能分支下 worktree 清理基准（`zee-tool.mjs cleanup-worktrees`）**：未显式传入 `--base` 时默认同时校验当前 `HEAD` 与默认主干，使功能分支内已合并 worktree 立即可被 `--prune-safe` 回收。
- **强化父编排器全局规则隔离（`pi-extension/index.ts`, `zee-tool.mjs audit-rules`）**：即使 `/zee-mode off` 时显式运行 `/zee-retro` 等命令，也在父会话注入 `AMBIENT_RULE_ISOLATION_LINE` 覆盖 `~/CLAUDE.md` / `~/.claude/CLAUDE.md` / `~/.pi/agent/AGENTS.md` 的冲突硬限制。
- **包清单与脚本同步**：`package.json` 与 `.antigravity-plugin/plugin.json` 同步升至 `4.2.1`。

## [4.2.0] - 2026-11-26

### Added
- **Pi v1.6.1 双轴 FSM 与零冲突 Layer 0/1/2 HUD/Hub（`pi-extension/fsm.ts`, `bus-sync.ts`, `hub-ui.ts`）**：
  - 实现 **14 个工作流阶段 × 9 个子代理车道状态** 双轴状态机与 **G-01..G-06** 守卫不变量，支持 `zee-fsm` 分支条目持久化与 `zee-mode`/`zee-gate` 向下兼容恢复，并在 `/tree` 切回时提供 `busAheadOfBranch` 保护（绝不覆写磁盘较新的 `state.json`）。
  - 实现三层零冲突界面：**Layer 0** `setStatus("zee-mode")` 紧凑徽章（绝不调用 `setFooter()`，与 `pi-cometix-footer` 和平共存）；**Layer 1** `setWidget("zee-hud", ..., { placement: "aboveEditor" })` 响应式自适应卡片（`IDLE` 隐身 0 行、`full`/`compact`/`hidden`、RPC 降级、Print/JSON/`ZEE_WORKER=1` 全静默）；**Layer 2** `/zee-hub`（`Ctrl+Alt+H` / `F2`，避开保留 `Ctrl+G`）5-Tab 交互控制台（Overview & FSM / Workers + `partial-*.md` 预览 / Gates & Trail / Worktrees & Cost / Controls）。
- **`zee-tool.mjs` 8 项确定性 CLI 原语（共 20 原语）**：
  - `sandbox-export` / `sandbox-clean`：一键导出 `PINNED_SHA` 或 `--working-tree` 到隔离 `os.tmpdir()/zee-*` 沙盒并安全清理，取代 `verifier.md` / `reviewer.md` 长串手工 POSIX 模板。
  - `gate-tamper-diff`：确定性扫描测试/CI/Lint 门禁文件变更与新增 `@ts-ignore`/`as any`/`eslint-disable` 等抑制注释。
  - `mine-transcripts`（`retro` / `recall`）+ **新子模式 `/zee recall <topic>` 与 `/zee triage`**：跨 AGY/Pi/Claude/Codex 会话、总线、ADR 与花园队列挖掘并自动 `<REDACTED>` 脱敏；`/zee recall` 输出 `≤40` 行历史决策简报，`/zee triage` 执行 3 步外环聚类分诊。
  - `queue-finding` / `list-findings` + **花园队列（`.agents/gardening-queue.jsonl`）**：沉淀非阻塞 `P2` 坏味道与缺失 Test Seam（累计 `≥3` 次标记 `systemic: true` 并在 `/zee-arch`、`/zee-retro` 置顶）；`/zee-retro` 新增第 5 演化选项 **Skill Creation / Dead-Rule Pruning**。
  - `readiness` + **Autopilot 信任梯度（`T1 / T2 / T3`）**：机械校验 `.agents/zee.project.json` 与 `verify-*`/`verify-ctl.*`，自动向下钳位 `trustLevel`；`overnight.md` 新增低风险**定期外环只读巡检配方**。
  - `match-skills` + **`pathSkills` 按需注入**：仅当改动文件命中 glob 时向子代理注入项目技能（零常驻上下文税）。
- **零配置单兵开箱即用（"Own Set of Knives"）**：`resolve-model --allow-standalone` 支持缺省 `~/.agents/zee-config.json` 时返回 exit 0；`/zee-verify`、`/zee-retro`、`/zee-arch`、`/zee-review`、`/zee-plan` 与 `/zee` 只读/单兵子模式自动优雅退化为当前会话模型执行（附简短中文提示，不再阻塞）。
- **`verify-<app>` 升级与 `--fuzz`**：要求提供 `verify-<app>/scripts/verify-ctl.(mjs|py|sh)`（`launch / doctor / snapshot / evidence / cleanup`），并新增探索式 `--fuzz` 实机压测（`L3`、`0→1 Stage 5` 与 `T3` 默认开启）。

### Changed & Fixed
- **清理 `verify-map.md` 文档漂移**：从 `roles/coder.md` 与 `roles/scout.md` 移除过时的 `.agents/verify-map.md` 主路径指令并统一收敛到 `<projectSkillsDir>/verify-<app>/`（`coder.md` 回执新增 `VERIFY_MAP_DELTA`）；强制要求全部测试产物/Playwright 报告/Scratch 隔离到 `/tmp/zee-verify-*` 或 `<busDir>`（严禁在 `review🔒` 锁下向仓库写入或清理 `test-results`/`dist`）。
- **修复 Mac 实测 Bug A（`delegatesDispatched` 2x 重复记账）**：`zee_subagent` 与 `zee-tool.mjs update-state --delegate-id <id>` 引入 `countedDelegateIds` 幂等去重（保留最近 200 条），并在文档中明确 Pi 自动落账语义。
- **全面修复 Windows 跨平台兼容性**：`guard-core.mjs` 修复反斜杠路径转义吞字符与盘符大小写无关的 `isAllowedZeeTmpPath` / `isWithinDir` 判定（且放行 `.agents/gardening-queue.jsonl` 与全部新原语）；`zee-tool.mjs cleanup-worktrees` 使用 `path.resolve` 对齐路径分隔符；`scripts/install.mjs` 在 Windows 下改用 `where`；`pi-extension/index.ts` 修复 `ZEE_PI_BIN` `.mjs`/`.js`/`.ts` 子进程 `spawn EFTYPE` 与 `"junction"` `node_modules` 挂载。
- **文档瘦身**：精简 `SKILL.md`、`worker.md`、`protocols.md`、`overnight.md`、`greenfield.md` 中由运行时安全核物理兜底的重复散文。
- **包清单同步**：`package.json` 与 `.antigravity-plugin/plugin.json` 同步升至 `4.2.0`，`package.json` 新增可选 `peerDependencies`: `"@earendil-works/pi-tui": "*"`。

## [4.1.1] - 2026-11-25

### Added
- **独立短命令 `/zee-verify`（9+1 全命令体系）**：将项目级实机验证技能 `verify-<app>` 的全生命周期收口为独立显式入口，支持 `init`（读源码生成并真机证真）、`maintain`（索引体检 + 并行 Scout 漂移扫描 + 串行真机复跑三分流）与 `run`（带 `review🔒` 只读锁的冷启动实机验收），接手现成老项目开箱即用。
- **`zee_subagent` v2.2 预算截断与抢救落盘**：自动回写 `<busDir>/state.json` 的 `delegatesDispatched`/`abortedDelegates`，跨过 70% 阈值自动注入 `[ZEE_BUDGET_CUTOFF]` 并在 Pi 状态栏提示；`>2KB` 的流式抢救正文自动落盘至 `<busDir>/artifacts/partial-<role>-*.md` 供续跑复用。
- **`zee-tool.mjs` 升级**：`update-state` 新增 `--budget '<json>'`、`--inc-aborted [N]` 与可累加重复的 `--inc-delegates [N]`；`check-plan` 新增悬空 `blockedBy` 依赖检测与 `--strict-budget` 标志；`validate --check-live` / `doctor` 新增 `backup` 槽位 `CONFIG_DRIFT` 联检。
- **`README.md` 全面重构**：新增「全指令用法详解（逐命令手册）」、「接手现成老项目标准 4 步 SOP」与 `zee-tool.mjs` 12 原语速查表。

### Fixed
- **[P0-1] `guard-core.mjs` 词法绕过封堵**：`splitShellSegments` 剥离独立未加引号子 shell 括号 `(...)` 与命令分组 `{ ...; }`，`getAllNestedCommands` 递归提取 `$(...)` 命令替换，且 `sed`/`perl` 原地写正则升级为 `/^-[a-zA-Z0-9]*i/`，彻底拦截 `(rm -rf /)`、`{ rm -rf /; }`、`echo $(rm -rf /)`、`(pnpm add ...)` 与 `perl -0pi`。
- **[P0-2] 解除 0→1 Scout `/tmp/zee-probe-*` 沙盒三重死锁**：`recordLeadingStaticVars` 支持受控 `VAR=$(mktemp -d /tmp/zee-...)` 路径绑定；当虚拟工作目录严格位于 `/tmp/zee-*` 沙盒内且无逃逸参数时，放行沙盒内包安装与探针脚本，仓库本身保持 100% 物理只读。
- **[P0-3] 统一 `/tmp/zee-*` 白名单与 `denyCommands` 边界匹配**：放行所有合法 `/tmp/zee-<name>` 目录（修复 `/tmp/zee-sim-*` 误拦）；`checkProjectDenyCommands` 改为词法 token 边界匹配，彻底修复 `denyCommands: "rm -rf /"` 误杀 `rm -rf /tmp/zee-retro-*`；允许 `plan`/`init-design` 锁内针对已确认白名单目标（如 `docs/adr/`）的静态字面量内联脚本。
- **[P1-2] `provider/model` 自动归一**：`zee_subagent` 在建 worktree 之前按 `~/.agents/zee-config.json` 自动归一 `provider="remote-magpie"` + `model="vm/..."` 或缺 `provider` 的单模型名，消灭 0.2s 前缀快败。
- **[P1-3 & P2-1] Worktree 依赖预挂与嵌套 ref 防撞**：`prepareAtomicWorktree` 对已有未跟踪 `node_modules` 的仓库自动预挂只读软链并写入 worktree 专属 `.git/info/exclude`（不带尾斜杠，彻底消除 `?? node_modules` 触发的 `ROLE_VIOLATION` 误报），同时在 Pi 扩展与 `zee-tool.mjs` 统一实现 Git 嵌套分支 ref 冲突自动扁平化。
- **[P1-4 & P2-4] 过夜 `uiGlobs` 强制截图视觉门禁与角色账本卫生**：`references/overnight.md` 与 `roles/reviewer.md` 强制要求命中 `uiGlobs` 时落盘最新截图并逐图肉眼核验新增 UI 像素可见性；明确 `FAMILY:` 必须填写审查员自身家族而非 `authorFamily`；`/zee-review` 与 `/zee-arch` 补齐总线 `completed` 结项。
- **[P2-5] 默认路由建议调优**：`/zee-setup` `balanced` 预设将常规 `architect.primary` 旗舰模型建议调为 `low`（实测提速 2–4× 且 100% 完结），并提示避免将超慢模型设为长切片 `coder.heavy.backup`。

## [4.1.0] - 2026-11-25
- 新增 `pi-extension/worker-guard.ts` 消灭 `-ne` 子进程安全真空；升级 `zee_subagent` v2.1 流式优先抢救与精准增量脏区回滚；新增 `/zee-arch`、`/zee-retro`、6 份工程纪律与 `verify-<app>` 实机验证体系；加固 AGY `Stop` Hook 会话隔离与子代理路径锁。

## [4.0.1] - 2026-11-24
- 词法化 `guard-core.mjs`（Heredoc 剥离、静态变量、同命令 `cd`、`git merge-base`）、流式 `PARTIAL_RECEIPT` 抢救与并发工具双态看门狗。

## [4.0.0] - 2026-11-23
- 统一 Pi Package + Google Antigravity Native Plugin + Agent Skills 三形态单仓架构，落地共享 `guard-core.mjs`、跨回合写锁与 `zee_subagent` v2。
