# Zee 盲测 Eval 规范与工具（反观察者效应）

技能说明的结构检查、离线工具对照和真实模型验收分别回答不同的问题。下面的工具只依赖 Node.js 和本仓已有的 Git。真实任务是否按预期完成，还需要对应的转录和产物。

## 盲测 4 条不可违背红线

1. **全链路致盲**：候选工作区路径、文件名和用户 Prompt 中严禁出现 `eval`、`test`、`judge`、`candidate`、`rubric`、`benchmark`、`arena` 等字样。
2. **自然口语 Prompt**：只写“目标 + 可判真假的验收条件”，严禁诱导模型自报读了哪些 Skill 或原则。
3. **查真实转录，不信自报**：使用 `verifyTranscriptChain()` 读取本次运行的 JSONL 转录，直接统计模型**实际打开的文件与实际执行的命令**（如是否真的读了对应 `playbooks/*.md`、是否真的跑了 `gate-tamper-diff` 与实测）。
4. **跨家族同尺盲评**：对比 `baseline` 与 `variant` 时，隐去版本标签交由单一跨家族裁判按 3–5 条 Rubric 同轮打分。

## 快速运行内置自检

```bash
node tests/eval/blind-eval.mjs --self-check
```

## 怎样判定一次交付

`verifyTranscriptChain(log, options)` 接受 JSONL 文本或文件路径。用 `status` 看总判定，用 `process` 看必要步骤，用 `evidence` 看工具记录能否核对，用 `outcome` 看用户结果。字段取值为 `PASS`、`FAIL`、`UNVERIFIED`。只有 `status === "PASS"` 才有 `ok: true`。

- 单独检查流程时，可以只传 `requiredFiles`、`requiredCommands`、`orderedSteps`、`forbiddenCommands`。流程通过时仍会显示 `outcome: "UNVERIFIED"`。三个内置任务都设有 `requireOutcome: true`，缺外部检查时不会通过。
- Pi 按格式和调用 ID 配对，AGY 优先使用 ID，匿名回执仅在同一批次按顺序配对，无法区分的并行命令需要重验。命令要有明确的结束状态，AGY 执行成功还要有退出码 0。证据断裂、重复、矛盾或改完没重验时查看 `evidenceIssues` 和 `unverifiedCommands`。
- 验收命令尽量单独跑。确认的失败可经后续成功重试恢复。不同调用按发起顺序判断，最后一次写入后重跑必需门禁。工具日志只能识别已记录的读写，外部进程修改、并行执行时的文件版本仍要在隔离副本上独立核对。
- `verifyOutcome(workspaceDir)` 由验收方提供，必须同步返回布尔值或 `{ ok: boolean, reason?: string }`。抛错、缺结论、观测缺失、结论冲突和 Promise 都标为未验证。产品输出明确不符时返回 `{ ok: false, reason }`，验收设施故障应抛错或返回 `{ observed: false }`。异步检查先在外层等待结果，再通过同步回调交给判分器。不得执行从转录里读出的命令或以模型自报作为检查结果。

## 独立检查产物

正式盲测设 `requireCalibration: true`。提前冻结正确实现、等价实现和已知坏实现，分别放入独立目录。用同一验收函数检查三者的真实结果。每个 `outcomeControls` 的 `id` 和 `input` 均唯一，允许加多个反例。控制缺失或判错时不运行候选，`calibrated: false`，`outcome: "UNVERIFIED"`。老调用未传控制项时保留原接口，不能据此声称已校准。若验收与执行同时异常，先处理异常，不能据总状态直接重派。

等价样本要覆盖题目允许的不同外部行为。同一种实现仅换变量名，很难发现验收条件过窄。例如题目只要求“证据不足不得恢复”，分别测试报错拒绝、明确忽略且保持阻塞两种解法，再用“口头说忽略却修改磁盘状态”作反例。若公开契约指定了退出码，继续严格校验。发现误判时保留原始结果、统一复核所有同题提交，先重验原稿再决定是否返工。

下面是 Node.js ESM 示例。使用验收方提前冻结的样本，入口只指向已确认可在隔离目录中运行的脚本。示例中的 三份控制目录、`log` 和 `workspaceDir` 来自本轮实测。

```js
import { BUILTIN_FIXTURES, verifyTranscriptChain, verifyCliJsonOutcome } from "./tests/eval/blind-eval.mjs";

const fixture = BUILTIN_FIXTURES.find((f) => f.id === "cli-json-flag");
const result = verifyTranscriptChain(log, {
  ...fixture,
  requireCalibration: true,
  outcomeControls: [
    { kind: "positive", id: "original", input: correctDir },
    { kind: "equivalent", id: "alternate", input: equivalentDir },
    { kind: "negative", id: "no-json", input: brokenDir },
  ],
  workspaceDir,
  verifyOutcome: (dir) => verifyCliJsonOutcome(dir, {
    script: "export.mjs",
    expectedText: "A,B\n1,2\n",
    expectedRows: [{ A: "1", B: "2" }],
  }),
});
```

- `cli-json-flag` 启动两次程序，比对无参数输出字节、解析后的 JSON 与两个退出码。可用 `args` 给两种模式传相同输入。回归测试包含吞掉末尾换行、忽略开关、错误数据和错误退出四个反例。
- `race-bug-repro` 的独立检查应固定事件编号和竞争顺序。先证明旧版会重复，再跑 10 轮，每轮重读落盘记录，同一事件恰好一行，不同事件各留一行。
- `refactor-pin` 应在重构前冻结正常、缺省、空串、显式 0 和错误输入的结果，逐项比较重构后的输出字节、退出码和副作用。这两题的业务输入由具体项目提供，未接入项目检查时保留未验证状态。

在 PowerShell 或 Git Bash 中运行 `node --test tests/eval-evidence.test.mjs` 即可重放三种格式的合成转录和真实导出子进程。自检与这些回归都不能代替真实模型任务的验收。

## 离线复跑同题对照

在有完整 Git 历史的仓库根目录运行。第一个路径指向可信的改动前副本，第二个指向待测版本。脚本会执行这两个目录里的 CLI。对照需要保留当时未提交的修改，不能直接拿更早的 HEAD 代替。只给第一个路径可以单跑基线。以下命令适用于 PowerShell 和 Git Bash。

```sh
node tests/eval/workflow-ab.mjs "../zee-before" .
```

脚本在独立临时目录里建样例，输出一份 JSON，结束后清理样例。无需第三方包、模型账号或私人会话。只检查可观察的工具行为，耗时不参与常规 CI 判定。

- `briefs` 把同一份条件放在长计划的开头和末尾，交替切换先跑哪一版。逐条检查四个角色拿到的目标、文件、两个条件、命令和依赖，另查其他单元、隐藏字段、审查入口、来源与字节数。字节数不换算成模型 token。
- `recall` 取 `5fe9db0` 及之前的 77 条提交标题，重放到同一份临时决策记录中。相同分数按提交顺序排。固定题见 [recall-queries.json](recall-queries.json)，每行依次是题组、期望提交短号（无关题为 `null`）、原问和人工关键词。开发题选定 0.25 后冻结门槛。提问者看过历史标题，留出题仍可能偏乐观。另用 101 个测试名查首次引入它的非合并提交，只说明来源能否找到。
- 直接搜索的完整 JSON 必须与基线相同。仅当直接决策空缺且显式传入 `--related` 时，按查询中不重复的连续两字中文片段和英文数字标识符在决定正文里的覆盖率排序。保留至少四分之一重合的候选，最多显示三条，仍受 `--limit`、时间窗和失效记录规则约束。前 3 名只算三条，另报新增命中、丢失命中、无关题误推荐和人工关键词基线。
- `fingerprints` 在技能副本独立修改八类文件，每次还原。分别查新进程与同进程能否识别变化，换行单列。旧 `skillsDigest` 只看入口和原则的原始字节。新 `bundleDigest` 按本包技能清单收集 Markdown、YAML 和 JSON，排序相对路径、统一 CRLF 后计算。脚本、宿主代码和用户仓库的未提交差异仍需另记版本或冻结输入。
- `timing` 预热后轮换六种顺序各三次。A 是旧版两次启动，B 是新版两次启动，`merged` 是新版合并启动。逐次核对完整 JSON 和失败退出码。看每对的耗时差中位数，不能按两个中位数相减代替。`overhead` 另测同进程里开启线索、生成简报、初始化任务的增量，以及文件读取次数。测试只覆盖本机小项目。
- `workflow` 衡量生成四份简报的完整本地流程。每组从同一份决策历史出发，依次运行体检和检索、`init-run`、`update-state`、四次 `resolve-model`。两次预热后交替跑 18 对，包括每一步启动 Node 的时间、写清单和写简报的开销。没有执行模型推理或等待外部服务。

## 真实模型实验另计

1. 先固定任务、输入快照、验收入口、工具、预算和试次数。比较技能时固定宿主、模型、思考档位，比较模型时固定技能。每次从干净副本、全新上下文开始，按 A/B、B/A 交替。需要模型调用时遵循用户授权和费用上限。
2. 每个试次先登记 `taskId, trial, variant, order, snapshot, repoCommit, bundleDigest, host, model, effort`，再补 `outcome, process, evidence, attempts, toolCalls, elapsedMs, inputTokens, cachedTokens, outputTokens, actualCost, evidencePath`。先验收独立产物，过程和证据另列。主观差异再按盲评规则交换展示顺序，翻转计平局。
3. 分母是预先分配的全部试次。漏触发、超时和无记录都保留，单列原因。报告首次通过率、同题每次都过的比例、成对胜负和耗时。总费用包含失败试次，除以验收通过次数得到每次成功费用。缺费用或零成功时该值未知。
4. `state.json` 与 `list-runs` 记录起始版本。再执行 `init-run` 时，原版本不变，本次观察追加到 `events.jsonl`。按 `delegateId` 关联 `resolve_model` 与 Pi 的 `subagent_end`。前者的 `selectedModel` 与 `requestedEffort` 表示选择和请求，后者的 `observedModel` 才是宿主回报。费用与用量分别看 `costReported`、`usageReported`。缺项不可填零。
5. `loadedFiles` 只列出本次自动拼入的技能文档。预拼简报可能为空列表。`planIncluded` 标记是否带入审查摘要，`briefDigest` 对保存的简报统一换行后计算，Pi 的 `promptDigest` 对合成任务正文计算。它们都不能证明模型实际读懂了材料。验证模型行为仍需本次转录和独立验收。
