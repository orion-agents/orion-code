# v0.4.0 CLI 使用、配置与准出

## 产品与数据边界

v0.4.0 为全新安装的 CLI/TUI 版本，不导入旧全局 JSON、旧会话或旧 Goal。
默认 TUI 是产品入口，`--ui terminal` 用于技术诊断，`-p` 用于非交互任务。
Web Host、浏览器工作台与桌面应用不在本版发行范围内。

本版新建的 Session、Thread、Goal 和证据必须能保存、重启并恢复。恢复本版数据不是旧数据兼容；
待审批和在途动作必须重新受控，不能通过自动重放已完成工具来伪造连续性。

## 创建独立 profile

设置 `ORION_CODE_CONFIG_DIR` 选择独立的数据根。从 v0.4.3 起，`orion init` 在终端引导填写
OpenAI 兼容 API 地址、模型 ID 和已设置的环境变量名称。API 密钥以 `$ENV_VAR` 的引用保存在
`orion.yaml`。选择测试连接时，Orion 会用该模型发起一次简短请求，成功后保存。

```bash
export ORION_CODE_CONFIG_DIR=/absolute/path/to/new-orion-profile
orion init
orion doctor
```

取消引导、找不到凭据或连接测试失败时不创建 `orion.yaml`。已有配置需要直接编辑，
也可以根据[配置示例](orion.example.yaml)手动创建。

配置错误需要修正实际文件，不能通过静默默认、忽略未知键或自动重写坏文件掩盖。
重复键包括带引号、flow mapping 和嵌套 mapping；错误位置可诊断，但不回显配置原文或秘密。
仅填写当前有效字段；旧顶层密钥、旧 Web appearance 和持久化 renderer 不属于新全局格式。
模型与授权设置的保存使用同一套 YAML 规则，原子写并验证配置 revision；注释不保留。

可写配置／状态文件不接受文件级符号链接，包括 dangling symlink。要共享一个 profile，
可链接其父目录；锁仍按规范化目录和稳定文件名互斥。不要在写入中改变目录的符号链接目标。

## 一次完整任务

1. 在临时 Git 仓库或有可恢复备份的项目中启动 `orion`，确认模型、模式和权限。
2. 提交可验证的小任务，观察流式活动；审批先拒绝一次，确认仓库与 index 未改变。
3. 明确授权后重试，检查实际文件、diff 与验证结果，而不是只看 Agent 的完成文字。
4. 用 Esc 中断，退出后重启，使用 `/resume` 继续同一会话；核对已有副作用没有重放。
5. Goal 单独检查目标、保存证据和完成审计；普通任务不自动升级为长期 Goal。

`orion commit` 是只读提交计划，不是执行本地提交。阶段完成不隐含授权 push、发布或删除。
模型切换、权限、工具和会话帮助以安装版本内 `/help` 为准。

多步骤修改会在首次写入前建立清单。`/context explain` 可查看当前步骤、已验证的回执、失败次数和剩余工作。
审批 PLAN 时，`## Execution checklist` 下的未勾选项可直接进入同一执行清单。实际改动和检查的回执决定
步骤能否完成。输入“先把第一步做完，其他之后再说”可以限制当前任务的范围，输入“继续”恢复已延期的步骤。

从 v0.4.7 起，询问检查原因或当前状态可以在任务进行中得到答复。继续执行原任务时，原清单和验证条件仍然生效。
有自定义验证要求时，请给出检查命令和目录，例如“运行 `python3 inspect_fixture.py` 在 `workflow` 中验证样本”。
省略目录时使用项目根目录。也可对已有的未指定验证说“把之前的验证改为 `python3 inspect_fixture.py` 在 `workflow` 中”。

## TUI 命令与会话

在输入框开头键入 `/` 查看命令，键入 `@` 选择文件。候选在输入框下方显示。
用方向键选中候选，Tab 补全并保留已经输入的参数，Enter 执行命令。Esc 关闭候选并保留草稿。
光标进入参数区后，可以继续编辑并直接提交。

Ctrl+T 打开或关闭完整会话历史。对话、Thinking 摘要及工具详情按时间顺序显示。
用滚轮、方向键或 PgUp／PgDn 翻阅，Home／End 跳到最早／最新。回到最新位置后恢复跟随。
恢复会话后，翻到已载记录的开头可继续加载较早记录。窗口缩放和新输出会保留当前阅读位置。TUI 退出时把当前会话最近最多 2,000 行已完成内容追加到终端的原生滚回区。

在主对话按 Ctrl+O 将当前会话最近的已完成回复复制到剪贴板，保留原始 Markdown 格式。
新回复仍在生成时，复制先前已完成的回复。恢复会话后可以复制该会话已有的回复。

长草稿随终端宽度自动换行。↑／↓ 在可视行之间移动，行首尾仍沿用当前逻辑行。`?` 打开快捷键说明。
运行信息位于输入框上方，显示执行阶段、中断键和可容纳的工具详情。模式、模型和上下文显示在下方。
同一轮里连续成功的读取、搜索和目录浏览合并为一条探索记录。失败、写入和命令各自显示。
用 Ctrl+T 查看逐条调用和输出，或用 `/tool-output full` 在主对话显示明细。

运行中按 Enter 给当前回合补充指令。已执行的工具结果会留在回合中，新指令在下一次模型采样时生效。
如果提交时回合刚结束，输入框会保留草稿。按 Tab 将消息排到下一轮，按 Esc 中断正在运行的回合。
输入框上方的 `Next turn` 预览显示待发数量和前两条消息。
用 `/queue` 打开管理视图。↑／↓ 选中条目，Enter 编辑，`[`／`]` 移动，Delete 撤回。
编辑时 Enter 保存，Ctrl+J 换行，Esc 返回。支持 Alt+↑ 的终端可直接编辑最后一条待发消息，主输入草稿会保留。
用 `/queue resume` 继续已暂停的队列，`/queue clear` 清空。

- `/new` 创建独立会话。用 `/resume` 搜索当前项目，或用 `/resume --all` 查全部项目。
  支持按标题、摘要、项目和 ID 筛选。方向键切换预览，空闲时按 Enter 恢复选中会话。
  运行中打开的是只读预览，Esc 返回当前会话。等本次工作结束后重新打开即可恢复其他会话。
  用 Ctrl+P 打开当前项目的会话列表，保留主输入框里的草稿。
- TUI 空闲时用 `/fork [会话 ID 或名称]` 从同工作区的最近已完成回合新建会话。省略参数时使用当前会话。
  派生保留源回合中模型可见的对话文字。已被压缩移出的更早消息可从原会话查看。原会话的 Goal、待发消息、审批和工具句柄仍归原会话。父子共享当前工作区文件。
- `/rename <name>` 重命名当前会话，`/session rename` 仍支持指定其他会话。
- `/quit` 退出，`/memories` 查看本地记忆状态。旧拼写 `/exit` 和 `/memory` 仍可输入。

| 旧入口                     | 当前入口                       |
| -------------------------- | ------------------------------ |
| `/clear`、`/context clear` | `/new`                         |
| `/redraw`                  | Ctrl+L                         |
| `/harness`                 | `/context explain`             |
| `/safety`                  | `/doctor`                      |
| `/security`、`/audit`      | `/skill security-check <task>` |
| `/test-gen`、`/tests`      | `/skill test-gen <task>`       |

## 非交互任务与 JSONL 事件

```bash
orion --print --output-format jsonl "检查本项目的构建配置"
orion --print --output-format jsonl --resume SESSION_UUID "继续前一个任务"
```

JSONL stdout 每行是一个独立的 JSON 对象。每条记录有 `schemaVersion: 1`、从 1 开始的
`sequence`、`type` 和当前的 `sessionId`、`threadId`、`turnId`。相应身份尚未分配时为
`null`。流包含 `thread.ready`、`turn.started`、助手内容的 `item.started`、
`item.delta`、`item.completed`，工具生命周期的 `tool.started`、`tool.finished`，
交互受阻时的 `approval.requested`，以及运行命令产生的 `output`。工具事件有 `itemId`
和工具名称，已提交的工具终态携带 `receiptDigest`。诊断信息使用 stderr。

一次性 `exec_command` 的进程正常退出时，`tool.finished.exitCode` 提供该命令的实际退出码。
超时、中断或命令未执行时，这个字段可省略。

当 Runtime 识别到测试、构建等验证命令时，`tool.finished.verification` 提供验证种类 `kind`、
状态 `status` 和可选的 `reason`。例如 `npm test | tail -5` 的 shell 可能退出 0，同时
`verification.status` 为 `unverified`，`reason` 为 `shell_pipeline`。自动化可用该状态判断
测试证据，回合末尾的 `result.status` 则描述当前请求的终态。

最后一行始终为 `result`，包含 `status`、`reasonCode`、`exitCode` 与 `resumable`。
进程退出码与该行一致。
当当前回合的持久化回执包含用量时，`result.metrics.llmRequests` 和 `result.metrics.toolCalls` 提供模型请求数和工具调用数。

| `status` | 退出码 | 含义 |
| --- | ---: | --- |
| `completed` | 0 | 当前请求已完成 |
| `failed` | 1 | 请求、配置、模型请求或 Runtime 失败 |
| `incomplete` | 2 | 请求停在预算、验证或其他可诊断的执行边界 |
| `approval_required` | 3 | 需要交互式授权，待审批操作未执行 |
| `cancelled` | 130 | 请求被中断 |

`reasonCode` 细化原因，例如 `goal_time_budget`、`provider_auth_failed` 和
`resume_failed`。选择默认文本或 `--output-format json` 时，输出和默认退出行为继续适用。
为这两类输出加 `--strict-exit` 可启用上表退出码。

非交互任务收到 `SIGINT` 或 `SIGTERM` 时，运行时会中断当前回合并保存状态供恢复。
普通文本和 JSON 在收到 `SIGINT` 时退出码为 `130`，收到 `SIGTERM` 时为 `143`。
JSONL 与严格退出模式统一用 `130` 表示取消。

在原工作目录和 profile 下传入 `--resume`，通过新提示继续已保存的会话。新进程使用之前的
历史与工具回执，JSONL 流只发出本次请求的事件。

### 从 stdin 传入提示或补充上下文

```bash
git diff | orion -p '审查这些变更'
printf '总结当前项目的测试策略\n' | orion -p -
```

位置提示与非空管道同时存在时，Orion 将管道内容置于同一用户消息的 `<stdin>` 段。
省略位置提示或传入单独的 `-` 时，从 stdin 读取整条提示。对于以管道连接 stdin 的脚本，
Print 会等待写入端关闭后再启动回合。

### 按 JSON Schema 校验并保存最终回复

```bash
orion -p --output-format jsonl --output-schema ./report.schema.json -o ./report.json -- "输出本次审查结果"
orion -p --output-last-message ./summary.txt -- "用三句话总结当前计划"
```

- `--output-schema` 支持 JSON Schema Draft 7 和 2020-12，可使用同一文件内的引用。CLI 在请求模型前编译
  Schema，并在当前回合完成后校验最终回复。兼容路由在 Provider 明确拒绝原生结构化输出时改用提示指引，始终执行本地校验。
- `-o` 和 `--output-last-message` 含义相同，只保存本回合最终模型回复。路径相对当前目录，目标父目录须已存在。
  文件通过原子替换写入，正文以换行结尾。旧文件在失败或中断时保留。
- 使用任一交付参数即启用严格退出状态。JSONL 会返回单一的 `result`，例如
  `invalid_output_schema`、`invalid_final_json`、`output_schema_mismatch` 或 `output_write_failed`。
  text 和 JSON 模式维持原有 stdout 格式，交付错误写入 stderr。

### 在回合内继续操作 Shell 进程

Agent 可以用 `exec_command` 的 `interactive: true` 启动需要 stdin 或持续输出的命令。
`yieldMs` 控制单次等待，`timeout` 控制进程总时限。工具通过 `processId` 返回句柄。
后续调用 `process_session`，以 `poll` 读新增输出、以 `write` 向 stdin 写入 `input`、以
`cancel` 停止进程。需要换行的命令须在 `input` 中包含换行。交互进程由当前回合持有，回合结束或中断会回收。

JSONL 的交互工具终态会带上 `processId`、`processStatus` 和 `outputTruncated`，
实际退出时可带 `exitCode`。单次交互读取超过 `maxOutput` 时，回执保留开头和最新尾部，并在中间标记省略。
默认一次性命令在启动时关闭 stdin，在完成后返回输出。长输出保留开头和末尾，
失败回执在同一个字节上限内包含 stdout 与 stderr。
交互方式使用管道，适用于行式程序，当前不支持 Docker sandbox 或要求 PTY 的程序。

## ACP 接入

在 ACP 客户端中将 Agent 启动命令配置为 `orion`，参数设为 `["acp"]`。如果客户端进程的 PATH
没有 Orion，填写 `orion` 的绝对路径。Agent 复用现有 `orion.yaml` 和环境变量；独立 profile 仍可用
`ORION_CODE_CONFIG_DIR` 指定。

```json
{
  "command": "orion",
  "args": ["acp"]
}
```

- 客户端发起 `initialize`，用 `session/new` 指定绝对工作目录。之后用 `session/prompt` 发送文本或
  资源链接，从 `session/update` 接收流式回复及工具状态。stdout 用于 ACP 帧，诊断写 stderr。
- `session/cancel` 停止当前回合。进程退出后，通过原 profile、工作目录和 Session ID 调用
  `session/load` 回放并继续。一个 Session 同时由一个 ACP 连接持有。
- ACP 支持会话级 stdio 和 Streamable HTTP MCP。stdio 接收绝对可执行路径、参数和环境变量；HTTP 接收 URL 与该会话的请求头。会话传入的值按字面量使用。OAuth 服务可由 Orion 的 profile 配置并登录。
  在 prompt 中写明服务器名可触发现有按需加载。文件和命令仍通过 Orion 的 Runtime 执行。

启动方式遵循 [ACP v1 stdio 规范](https://agentclientprotocol.com/protocol/v1/transports)。

## Goal 续跑

明确创建的 Goal 会按会话续跑。`/goal status` 显示当前状态、累计用量、预算和可采取的操作。
新建 Goal 默认不设 token 或活动时间上限。可用 `agentLoop.goalBudget` 设置默认总量和授权上限，
也可在创建时指定单个 Goal 的限额。时间预算以毫秒计，仅累计 Goal 自身的活动回合时间。

```text
/goal --max-tokens 50000 --max-elapsed-ms 600000 -- 修复失败的测试并验证
/goal status
/goal budget --max-tokens 100000
/goal resume
```

进入 `budget_limited` 后，先用 `/goal budget` 授权高于已用量和原上限的新总量。如果两个资源均已
耗尽，需要分别提高。调整会保存新额度，随后用 `/goal resume` 继续原 Goal。Goal ID、历史、累计用量、
清单与证据随会话恢复。如果配置的上限较低，需要先在 `orion.yaml` 中调整上限。

`paused` 和 `blocked` 显示暂停原因。Provider 配额耗尽进入 `usage_limited`，提供方给出重试时间
时会一并显示。恢复服务或解决阻塞后执行 `/goal resume`。已经停止的 Goal 所在会话里，发送普通
`continue` 仍会走对话回合，Goal 的预算和状态保持原值。

`agentLoop.continuation: agent` 为默认值。Goal 回合结束后，运行时先保存完整工具分组、TaskContext
和 Goal 状态。仍处于活动状态的 Goal 在会话空闲时续跑，已排队的用户输入优先。`manual` 在每个
需要继续的 Goal 回合后暂停，由 `/goal resume` 启动下一回合。

Goal 运行时，可直接发送同类检查的更正，例如「把 `npm test -- alpha` 替换成 `npm test -- beta`」。
如果同一命令在多个目录都是必需检查，请同时指定原检查的工作区相对目录。更正会随 Goal 保存，
新检查通过后才满足该项验收。选不出唯一原检查时，Goal 会提示明确指定。

模型选择完成时，TaskContext 核对成功验证及其他验收证据。背景调查和失败后的排查可以继续推进。
切换策略、等待压缩或单次测试失败产生的状态随回合落盘。Goal 只有在证据满足时才显示 `completed`，
此时可在 `/goal status` 查看完成证据与累计用量。用 `/usage` 可分别查看文件改动、验证、任务状态、
只读探索和可见输出。

## RSI 优化项目 Skill

RSI 从已结束的任务提取证据，用同一套宿主检查比较原 Skill 和候选 Skill。通过后进入人工评审，运行记录保留在 `--out` 指定的本地目录。

先用 `orion rsi triage` 查看当前仓库最近完成的回合。可用 `--repo` 指向另一个项目根目录，用 `--limit` 调整扫描回合数（默认 16，最高 48）。结果按涉及会话数、受影响回合数和最近发生时间排序，并给出建议的复现验证。压缩暂停、持续无进展和工具路由问题进入 Harness 分流；配置上限、审批和 Provider 输出异常由操作者复核。人工确认是项目规则问题的回合可进入 Skill 配对评估。报告包含证据摘要和回合 ID。

```sh
orion rsi run --target skill --input selection.json --suite suite.json --out ./rsi-run
orion rsi status --run ./rsi-run --json
orion rsi resume --run ./rsi-run
```

`selection.json` 包含 `version: 1`、仓库根目录的绝对路径 `repository`、完整的 Git `baseCommit`、以及 1–16 条已完成或失败的持久化回合 `turns`。每条回合包含 `sessionId`、`turnId`、`category`、`result`，也可指定 `skill`。类别为 `cross_module_callers`、`local_edit_cost`、`missing_verification`、`missing_tool`，反馈结果为 `corrected`、`failed`、`accepted`。

`suite.json` 使用 `version: 1`、本地 OpenAI 兼容 `endpoint`（`http://127.0.0.1:端口/v1`）、`model`、`repeats`、`maxRequests`、`maxTools`、`maxTokens`、`timeoutMs`。每个 `tasks` 条目包含 `id`、`split`、`category`、`prompt`、初始 `files` 和 `expected`。`expected` 指定允许修改的路径及其验收全文，其余文件保持原样。留出组覆盖四类任务，开发组使用独立样本。为本地兼容服务选择固定模型，两组共用同一模型档案。`timeoutMs` 限制每组评估进程的运行时间。请求数、工具数或 token 超出评估额度时，结果为 `inconclusive`。样本提示和 fixture 文件可能进入操作者选中的本地模型服务，输入应使用获准的测试数据。

`missing_verification` 用例可设置 `requiredReads`，例如 `["src/config.ts"]`。每个文件必须来自该用例的 `files`，最多 500 行，需在该回合通过 `read_file` 一次成功读取全文。显式分页参数在读取范围覆盖整个文件时也有效。对照回执列出已经证实的 fixture 路径。只要求工作区无改动的用例可以省略此项。

`propose --input selection.json --out ./rsi-run` 可单独生成提案；之后运行 `evaluate --run ./rsi-run --suite suite.json`。取消或中断后，`resume` 继续还未领取的配对，已发起但未完整记录的配对保留为 `indeterminate`。重复执行复用已有收据。源代码中 `scripts/smoke/rsi-proposal-smoke.py` 的 `task_suite` 函数提供完整样本。

评估结果为 `awaiting_review` 时，从提案基线创建独立的 Git 工作树并运行以下命令。审批 digest 取自 `status` 的 `proposal.candidateContentDigest`。

```sh
git worktree add --detach ../review-skill <base-sha>
orion rsi apply --run ./rsi-run --worktree ../review-skill --candidate <candidate-digest>
# 在评审工作树审查补丁并提交该 SKILL.md 后，记录提交
orion rsi accept --run ./rsi-run --commit <review-sha>
orion rsi observe --run ./rsi-run --input follow-up.json
```

`follow-up.json` 沿用 `selection.json` 的结构，仓库指向实际运行任务的工作树，基线填写该工作树的当前 HEAD。工作树可以是评审工作树，也可以是已包含采纳提交的同仓库工作树。记录采纳后，从该工作树执行以 `$技能名` 开头的新任务，再使用同一个 Orion 配置记录该回合。`observe` 核验持久化的 Skill 版本与提示区段。`followUp` 汇总所标注的同类任务复发次数、工具调用和耗时。

```sh
orion rsi rollback --run ./rsi-run --worktree ../review-skill
# 在工作树单独提交恢复后的 SKILL.md，再核验提交
orion rsi rollback --run ./rsi-run --worktree ../review-skill --commit <rollback-sha>
orion rsi observe --run ./rsi-run --input rollback-follow-up.json
```

回退核验后用新回合确认加载的是原 Skill。如果候选新增了 Skill，回退后的验证回合仍以原选择器开头，收据确认该 Skill 已不再加载。

## 工具输出预算

默认每轮共享 64 KiB 模型可见工具输出压缩额度，复杂任务为 96 KiB，发布任务为 128 KiB；
`agentLoop.budget.maxModelVisibleToolBytes` 可以覆盖。单个结果默认预览上限 4 KiB，
工具自身的 `maxOutput` 与模型预览分别限制原始执行输出和模型上下文。

额度耗尽后，每个结果仍保留最多 2 KiB 的恢复预览（显式单结果上限更低时取较低值），
保留实际成功／失败、错误及可容纳的正文，不再用同一遗漏提示替代随后的小结果。
完整输出及 artifact 引用仍通过原始工具事件保存。预览不是完整文件，截断不代表命令失败。
共享额度是压缩阈值。实际字节数包含 JSON 信封，模型上下文达到容量边界时由压缩恢复处理。

普通 BUILD／AUTO 回合有成功工具结果、模型可见工具输出用到共享额度的 90% 时，可尝试一次本地
压缩。压缩会保留完整工具分组和原始记录，且无需额外模型摘要请求。`/usage` 显示模型请求数、
工具调用数和当前的工具结果压缩额度。

每个模型可见结果的 `metadata` 包含 `budgetLimitBytes`、`budgetRemainingBytes`、
`budgetExhausted` 和 `budgetSnapshot: before_result`，明确表示该结果加入前的余额。
Agent 应按预估字节安排批量读取，优先读取行范围或搜索命中，避免反复请求超大输出。

## 后台上下文压缩

当预计上下文达到安全输入额度的 68% 时，Orion 可以在会话内提前准备压缩摘要。主任务继续执行，TUI 和技术终端会短暂显示准备或就绪状态。摘要最多使用一次限时模型请求，过长的历史使用本地结构化摘要。

回答刚结束时达到提前准备阈值，也会启动候选。终端显示摘要请求已收到的响应数和发起数，独立于当前编码任务的工具进度。

达到正式压缩阈值后，Runtime 核对历史前缀、模型、服务凭据和当前任务，保留后续的完整消息与工具调用组，再验证压缩后的上下文额度。摘要尚未就绪、来源变化或剩余额度不足时，Runtime 立即尝试本地压缩。主动执行 `/compact` 仍可传入摘要重点，必要时使用一次限时模型请求。`/doctor` 可查看当前会话最近的准备结果、耗时和已报告的用量。

## 分层验收

| 层次 | 证明什么 | 不能证明什么 |
| --- | --- | --- |
| lint / format / TS / Jest coverage | 静态约束和断言；分支覆盖率门槛 70% | 不代表终端和安装包已通过 |
| 临时仓库 + 本地 Provider fixture + 真实 PTY | 输入、审批、执行、取消、保存与恢复 | 不代表真实模型判断质量 |
| 同一精确 tarball 的安装矩阵 | 包身份、native 依赖和生产入口在指定 Node floor 可用 | 不代表 IME 或真实 Provider 已验证 |
| 人工实际终端与工作 Provider | 输入法组合、日用交互和获准的模型调用 | 不替代包哈希、测试和可追溯收据 |

精确矩阵固定 Node 22.12.0 / 24.0.0 / 26.0.0，消费同一 tarball，不在各环境重新构建。
安装前先禁用 lifecycle scripts 并验证包身份与哈希，通过后才允许消费者 native 构建。
矩阵包含 TUI、terminal、print、Goal、子 Agent、SQLite、Skill、MCP、compact/resume。
最终收据绑定源 SHA、版本、同包 SHA-256、探针 runner/target digest 和门禁结果；缺失即 NO-GO。
本地修复中的 dirty 工作区可以诊断，但不能伪造为 clean source 的最终候选。

## 安装与发布事实

“源码完成”“源码测试通过”“精确包通过”“人工验收完成”“已合并”“已发布”分别记录。
未授权或无预算的真实模型调用记录 `not_run`；fixture 响应不能替代真实模型质量。
未人工验证的 IME 记录 `not_run`；UTF-8 字符注入不等于输入法组合过程。
全量测试、覆盖率或矩阵失败时保留实际原因，不删除断言或降低阈值。

源码计划与候选修复记录位于仓库的 `docs/plan/`。
[变更记录](../CHANGELOG.md)和[中文快速开始](../README.zh-CN.md)不承诺 npm 已发布；
registry、tag、Release 与本地安装状态需要独立核验。

### npm 自动发布

正式版以 `main` 上的 `package.json` 中 `version` 为准。发布 PR 同步更新
`npm-shrinkwrap.json`、`CHANGELOG.md` 和两份 README 的版本说明及安装命令。
版本须是高于 npm 当前 `latest` 的新稳定版。当前版本和预发布版本会跳过。
首次上传后会等待 npm Registry 处理。目标版本已经可见但 `latest` 尚未更新时，
重新运行会验证已有包的完整性并继续等待，避免重复上传。

`main` 的 CI 通过后，`npm-publish.yml` 下载该次 CI 的 `release-package` 和
`release-receipt`。它核对 `GO`、源提交、版本与 tarball 校验值，再将同一个包发布到
`@orion-agents/orion-code` 的 `latest`，并从 npm registry 核对标签和包完整性。
`main` 已推进时由新提交的 CI 接续。重新通过门禁即可处理仍未发布的版本。

首次在 [npm 包设置](https://www.npmjs.com/package/@orion-agents/orion-code/access) 绑定 GitHub Actions
Trusted Publisher。仓库填 `orion-agents/orion-code`，工作流填 `npm-publish.yml`，环境填
`npm-release`，启用 **Allow npm publish**。GitHub 的 `npm-release` 环境限定 `main` 分支。
绑定后两天内完成首次正式发布，后续由工作流通过 OIDC 自动认证。
[npm Trusted Publishing 说明](https://docs.npmjs.com/trusted-publishers/)

## YAML 配置参数参考

初始化只需配置模型连接，内置工具和已接入的扩展工具默认可用。

本节按 `plan/v0.4.0-cli` 的严格校验器和生产读取链整理；不是旧版本配置迁移表。
实际生效文件为 `~/.orion-code/orion.yaml`，设置 `ORION_CODE_CONFIG_DIR` 后改为
`$ORION_CODE_CONFIG_DIR/orion.yaml`。配置目录建议使用绝对路径；此变量选择整个 profile，
不只是切换一个 YAML 文件。

### 最少需要填写什么

要连接模型，配置至少一个 provider 和一个 model：

```yaml
schemaVersion: 1
providers:
  - id: main
    protocol: openai-completions
    baseUrl: https://api.example.com/v1
    apiKey: $ORION_CODE_API_KEY
models:
  - id: coding
    provider: main
    model: your-api-model-name
defaultModel: coding
```

替换地址和 API 模型名，在启动 Orion 的同一个终端设置密钥：

```bash
export ORION_CODE_API_KEY='your-api-key'
orion doctor
orion
```

`providers[].id/baseUrl/apiKey/protocol` 与 `models[].id/provider/model` 是模型注册的必填项。
`providers` 和 `models` 必须成对出现，均至少一项；引用关系和 ID 必须有效。
`schemaVersion` 可省略，目前只支持 `1`。`defaultModel` 可省略，届时取第一个启用的 model；
建议明确填写。

`coding` 是本地 profile ID，用于 `defaultModel` 和 `/model coding`；`your-api-model-name`
才是服务端请求中的模型名。`apiKey: $ORION_CODE_API_KEY` 表示读取同名环境变量，
不是把 `$ORION_CODE_API_KEY` 原样作为密钥发送；不要写 `${ORION_CODE_API_KEY}`。
只有环境变量密钥而没有 provider/model 注册，不能替代这份最小配置。
当前 `$NAME` 是 provider.apiKey 的取值约定，不是通用 YAML 字符串插值。
`bin/orion` 默认还按顺序读取 `~/.orion-code.env`、当前目录 `.env`、安装包目录 `.env`，
不覆盖已经存在的环境变量；`ORION_CODE_DISABLE_ENV_FILES=1` 可以禁用这些文件的加载。

### 全局字段分类

| 字段 | 是否需要手填 | 用途与默认行为 |
| --- | --- | --- |
| `schemaVersion` | 可选，建议 `1` | 配置格式版本 |
| `providers`、`models` | 连接模型时必需 | 服务连接与本地模型档案，详见下表 |
| `defaultModel` | 可选，建议指定 | 本地 model ID；省略取第一个启用项 |
| `fallbackModel` | 可选 | 已注册的备用 model ID，不是第二组连接地址 |
| `defaultEffort` | 可选 | 推理力度偏好，默认 `auto`，还取决于模型能力及适配器 |
| `ui` | 可选 | 终端主题、动画、状态栏、快捷键 |
| `agentLoop` | 可选 | 单轮预算、显式 Goal 续跑策略及总预算 |
| `subagents` | 可选 | 子 Agent 设置；生效范围见后文当前实现说明 |
| `skills.paths` | 可选 | 额外 Skill 根目录，不是逐项启用开关 |
| `sandbox` | 可选 | Shell 隔离配置；生效范围见后文当前实现说明 |
| `webSearch` | 可选 | 内置联网搜索服务；与已退役 Web UI 无关 |
| `cost` | 可选 | USD／百万 tokens 的估算价格，不是消费限额 |
| `projects` | 可选 | 按项目路径保存的覆盖项与状态 |

当前严格校验器允许的**全部 14 个顶层键**如下：

```text
schemaVersion  providers     models       defaultModel   fallbackModel
defaultEffort  webSearch    ui
skills         agentLoop     subagents    cost           sandbox
projects
```

没有额外隐藏的、可以任意写入 YAML 的顶层配置。各块只能填写下文列出的子字段；
源码 TypeScript 接口、SDK 请求参数和环境变量常量的名称，并不自动成为 YAML 配置项。

### 旧参数哪些还能用、哪些已不适用

这里对照的是旧分支配置与当前校验／读取链，不要求导入旧文件，也不增加迁移兼容逻辑。
大部分功能配置块仍保留：provider/model 注册、默认模型、TUI、Skills、预算、
子 Agent、价格、sandbox、搜索和项目覆盖；下面这些需要区别处理。

| 旧写法或容易沿用的字段 | 当前处理 | 当前对应入口 |
| --- | --- | --- |
| 全局文件 `orion.json` | 不作为新版全局文件发现或读取 | `orion.yaml`；JSON 语法本身是 YAML 子集，不代表旧文件名也会读取 |
| 顶层 `apiKey` | 拒绝加载 | `providers[].apiKey` |
| 顶层 `apiBaseUrl` | 拒绝加载 | `providers[].baseUrl` |
| `web`、`web.appearance.*` | 拒绝加载，Web 产品已退役 | TUI 外观使用 `ui`，但不能把旧 `dark/light/system` 直接当作新的 theme 值 |
| 持久化 `ui.renderer` | 拒绝加载 | 默认 TUI；诊断时使用 `--ui terminal` |
| `userId`、`firstStartTime`、`projects.*.lastModel` | 拒绝加载 | 删除这些字段，使用 `defaultModel` 或 `/model` 选择模型 |
| `models[].temperatureMode`、`models[].cost`、`subagents.maxTurnsPerTask` | 拒绝加载 | 删除这些字段，价格覆盖使用顶层 `cost`，子任务请求限额用 `maxModelRequestsPerTask` |
| 原生 `anthropic-messages` | 拒绝加载 | 使用实际支持 OpenAI Chat Completions 的端点和 `openai-completions` 协议 |
| `toolConfirmation`、全局及项目的 `allowedTools`、`ui.confirmations`、项目的 `hasTrustDialogAccepted` | 拒绝加载 | 工具默认可用，移除这些配置项即可 |
| 顶层 `totalSessions / totalTokens / totalCost` | 拒绝加载 | 由运行时用量状态／账本维护，不是用户设置 |
| 任意自定义顶层键或未知子键 | 拒绝加载，不再静默保留或忽略 | 只使用校验白名单中的字段 |
| 顶层 `mcpServers` | 不属于该 YAML，拒绝加载 | profile 下独立的 `mcp.json`，不是取消 MCP 能力 |

另一些名字属于内部或调用参数，不能据此认定它们过去或现在就是合法全局字段：
`model / maxTokens / maxOutputTokens / temperature / maxTurns / retries / retryDelay / name / mode / logLevel`。
这些名字直接写在 YAML 顶层都会报错。模型选择使用 `models / defaultModel`，预算使用
`agentLoop`，模型输出描述放 `models[].maxOutputTokens`；其当前请求接入限制见本节末尾。

旧环境变量也需要与文件字段区别开：

| 环境变量 | 当前全局配置加载链 |
| --- | --- |
| `ORION_CODE_CONFIG_DIR` | 有效：选择整个配置／状态 profile 根目录 |
| `ORION_CODE_CONFIG_HOME` | 当前路径解析没有把它作为 CONFIG_DIR 的替代入口 |
| `ORION_CODE_MODEL / FALLBACK_MODEL / API_BASE_URL / BASE_URL / TOOL_CONFIRMATION` | 不作为 YAML 的自动覆盖项；这里省略的共同前缀均为 `ORION_CODE_` |
| `ORION_CODE_UI / UI_RENDERER / UI_CONFIRMATIONS / SKILLS_PATHS / SUBAGENTS / SUBAGENT_MAX_PARALLEL` | 不作为对应设置的自动覆盖项；共同前缀同上 |
| `ORION_CODE_MODE / NAME / LOG_LEVEL` | 不作为运行配置的自动覆盖项；共同前缀同上 |
| `ORION_CODE_MAX_LLM_REQUESTS_PER_TURN / MAX_TOOL_CALLS_PER_TURN / MAX_READ_ONLY_FRAGMENTATION / MAX_MODEL_VISIBLE_TOOL_BYTES` | 不作为 agentLoop 的自动覆盖项；共同前缀同上 |
| provider 中引用的 `$ENV_VAR` | 有效：显式解析凭据，变量名可以自行选择 |
| `ORION_CODE_WEBSEARCH_*` 等搜索环境变量 | 搜索服务仍有实际读取分支，不能笼统认为所有环境变量都已取消 |

### Provider 与 Model

| Provider 字段 | 必填 | 说明 |
| --- | --- | --- |
| `id` | 是 | 唯一连接 ID，供 `models[].provider` 引用 |
| `baseUrl` | 是 | 该服务的 API 基址；不要把网页地址或单个 completion 路径填在这里 |
| `apiKey` | 是 | 非空密钥或 `$ENV_VAR` 引用；引用的变量需要在启动进程中存在 |
| `protocol` | 是 | 填写 `openai-completions`。接入支持 OpenAI Chat Completions 的服务。 |
| `displayName` | 否 | 展示名称 |

| Model 字段 | 必填 | 说明／解析默认值 |
| --- | --- | --- |
| `id` | 是 | 唯一本地 profile ID |
| `provider` | 是 | 已注册 provider ID |
| `model` | 是 | 服务端 API 的真实模型名 |
| `displayName` | 否 | 展示名称 |
| `enabled` | 否 | 默认启用；`false` 从可用模型列表隐藏 |
| `aliases` | 否 | `/model` 的别名数组，不能与现有映射冲突 |
| `contextWindow` | 否 | 正安全整数，tokens；显式配置优先，常规注册其后为内置目录、未知模型默认 `128000` |
| `maxOutputTokens` | 否 | 正安全整数，tokens；相同解析顺序，未知模型默认 `16384` |
| `reasoningEffort` | 否 | 模型实际接受的 Chat Completions 推理档位 |

显式设置上下文／输出上限时，应使用真实服务限制，不要照抄别的模型参数；两者都填写时，
输出上限必须小于上下文窗口。注册配置描述模型能力，不证明对应服务或能力已通过实测。
resolver API 另接受 discovery 值，优先级为配置之后、内置目录之前；当前普通 buildRegistry()
没有传入 discovery 值，不能理解为启动时自动联网发现限制。`defaultModel / fallbackModel`
必须使用精确 profile ID，不能使用 alias。`enabled: false` 目前主要隐藏列表，精确 ID／alias
选择并未作为硬禁用处理。

### 推理力度

`defaultEffort` 接受 `auto / none / minimal / low / medium / high / xhigh / max`。
`auto` 沿请求、会话、项目、全局、模型默认的优先级向下继承。模型有有效档位时，请求发送
`reasoning_effort`。在各层都继承且模型没有设置默认档位时，请求使用服务端默认值。

只为确认支持 Chat Completions `reasoning_effort` 的模型添加下面的配置。

```yaml
reasoningEffort:
  supportedLevels: [low, medium, high]
  defaultLevel: medium
```

`supportedLevels` 至少有一个有效且唯一的档位，`defaultLevel` 可选且须在数组内。
切换或回退模型时，按实际使用的模型判定档位。已有配置可将旧 `reasoningCapability` 中的
档位搬到 `reasoningEffort`，并删除旧能力声明和 `reasoning` 布尔字段。

### 工具与项目规则

内置工具和已接入的扩展工具默认可用。运行时仍校验工具参数、工作区路径和沙箱策略。
项目可按需设置 Shell 隔离、推理力度和压缩指导。

项目覆盖仍写在同一个全局 YAML 的 `projects` 下，不是项目目录中的另一份 `orion.yaml`：

```yaml
projects:
  /absolute/path/to/project:
    defaultEffort: auto
    compactInstructions: 保留当前验收标准、测试结果与未完成工作。
```

项目键使用实际 cwd 路径，运行时按路径查表；不要把 `~` 或相似名称当成自动匹配。
项目字段允许 `compactInstructions`、`sandbox` 和 `defaultEffort`。
会话存储维护最近激活的会话。`/resume --last` 优先加载当前项目最近激活且可恢复的会话，
否则按项目历史选择。`/resume` 仍可从列表选择。

### 工具输出与 Goal 预算

```yaml
agentLoop:
  continuation: agent
  budget:
    maxModelVisibleToolBytes: 65536
  goalBudget:
    maxTokens: 1000000
    maxElapsedMs: 7200000
```

| 字段 | 省略时的行为／单位 |
| --- | --- |
| `continuation` | 默认 `agent`；`manual` 每次 Goal 回合后暂停，等待明确 resume |
| `budget.maxModelVisibleToolBytes` | 默认 `65536` bytes；复杂／发布档位 `98304 / 131072`；是压缩额度，详见工具输出预算 |
| `goalBudget.maxTokens` | 新建 Goal 默认总预算 `1000000` tokens，含模型请求累计用量 |
| `goalBudget.maxElapsedMs` | 新建 Goal 默认 `7200000` 毫秒，即两小时活动回合累计时间 |

这些数字均须为正安全整数。模型根据收到的工具结果决定是否继续，`/usage` 显示模型请求数、工具调用数和停止原因。
Orion 读取旧配置时会忽略 `budgetPolicy`、`maxLlmRequestsPerUserTurn`、`maxToolCallsPerUserTurn` 和 `maxReadOnlyFragmentation`，下次保存规范 YAML 时移除这些键。
新建 Goal 使用配置中的累计 token 和活跃耗时预算。修改 YAML 或重启后，已有 Goal 继续使用保存的预算和用量。预算到期会停止活动回合并暂停 Goal。只有用户明确创建的 Goal 才能自动续作。

### TUI

```yaml
ui:
  theme: orion-pixel
  motion: reduced
  mascot: true
  statusLine: [mode, goal, model, effort, context, queue, activity]
```

| 字段 | 可填值／默认 |
| --- | --- |
| `theme` | `orion-pixel / classic / high-contrast / auto`；默认 `orion-pixel` |
| `motion` | `full / reduced / off`；默认 `reduced` |
| `mascot` | 布尔值，默认 `false`，设为 `true` 可在启动区显示 Orion 像素形象 |
| `statusLine` | 有序数组，可用项为示例中的七项，省略时按终端空间展示 |
| `keymap` | 动作到按键数组的映射；省略使用默认快捷键 |

keymap 动作为 `submit / queue / interrupt / history-search / external-editor / transcript / copy / redraw / exit`。
允许的绑定为 `enter / tab / escape / ctrl+c / ctrl+d / ctrl+e / ctrl+l / ctrl+o / ctrl+r / ctrl+t`；
配置不能重复占用同一个绑定，不接受原始 ANSI escape sequence。
`ui.renderer` 不能写入 YAML；产品默认为 TUI，诊断界面使用 `orion --ui terminal`。

### 额外能力配置

| 配置块 | 允许字段 | 用途 |
| --- | --- | --- |
| `skills` | `paths: string[]` | 额外 Skill 根路径；发现描述与显式加载定义是不同阶段 |
| `sandbox` | `profile / backend / allowNetwork / writableRoots / image` | Shell OS 隔离，默认 profile 为 `none`；当前生效范围见后文 |
| `subagents` | `mode / maxParallel / maxTasksPerTurn / maxModelRequestsPerTask / maxModelRequestsPerTurn / maxToolCallsPerTask / timeoutMs / roles` | 子 Agent 配置，当前生效范围见后文 |
| `cost` | `modelPricing / defaultPricing` | 价格估算；每个条目是 `{input, output, cachedInput?}`，数字非负，USD／百万 tokens |
| `webSearch` | `provider / endpoint / apiKey / toolName / timeoutMs / authType / apiKeyHeader / apiKeyQueryParam / headers` | 独立联网搜索服务，可省略，由解析器选择默认服务 |

`sandbox.profile` 为 `none / read-only / workspace-write`，`backend` 为
`auto / seatbelt / bubblewrap / docker`。`allowNetwork` 为布尔值，非 none 隔离默认不允许联网；
`writableRoots` 是字符串数组，`image` 为 Docker 镜像名。不要仅凭文件中出现这些字段，
就认定当前执行路径已实际建立 OS 隔离。
当前 core exec_command 会读取全局／项目 sandbox 并构建实际启动命令；后端不可用时拒绝执行。
项目 sandbox 按字段浅合并覆盖全局值；默认 `profile: none`，后端默认自动选择。
这不等于给整个 Orion 进程或所有工具建立 OS 沙箱。

`skills.paths` 默认没有额外目录；内置 Skill、profile 下的 `skills/`、项目的
`.orion-code/skills/` 和 `.agents/skills/` 有独立发现入口。自定义 paths 在当前生产路径确实被读取，
相对路径以项目 cwd 为基准，支持 `~` 展开。发现描述不等于允许该 Skill 的全部请求能力。

`subagents.mode` 为 `off / explicit / auto`，`roles` 允许
`research / review / test-investigate`；其他字段为正整数，`timeoutMs` 单位毫秒。

| 子 Agent 字段 | 解析默认值 | 当前归一化范围／读取方式 |
| --- | --- | --- |
| `mode` | `auto` | `off` 禁用委派，`explicit` 要求用户表达委派意图，`auto` 允许按任务判断 |
| `maxParallel` | `3` | `1–3`，当前子树最大并发数 |
| `maxTasksPerTurn` | `3` | `1–3`，同时约束每轮任务总数和排队数 |
| `maxModelRequestsPerTurn` | `12` | `1–48`，子树累计模型请求预算 |
| `maxToolCallsPerTask` | `24` | `1–96`，约束单任务工具调用，并参与计算子树总工具调用预算 |
| `timeoutMs` | `120000` | `5000–600000`，传入子任务执行策略 |
| `roles` | 上述三种角色 | 非空配置覆盖默认角色集合；空数组会恢复默认集合 |
| `maxModelRequestsPerTask` | `6` | `1–24`，约束每项子任务预留的模型请求次数 |

预算字段先校验正安全整数，再按表中范围限制。

`webSearch.authType` 为 `bearer / header / query / none`；`headers` 为字符串到字符串的映射，
`timeoutMs` 单位毫秒。`webSearch.apiKey` 与模型 provider 的凭据读取方式不能直接视为相同；
联网搜索实际配置分支和限制见后文。
默认超时为 `30000` 毫秒；服务配置优先，其后可读取 `ORION_CODE_WEBSEARCH_*` 的
provider／endpoint／tool／认证环境变量，最后由内置 profile 补齐。当前内置 profile ID 为
`bailian / zhipu / tavily-mcp`，省略或 auto 根据配置推断；内置地址是源码配置，不是在线可用性保证。
搜索密钥可由 `ORION_CODE_WEBSEARCH_API_KEY` 及相应服务变量读取；`DASHSCOPE_API_KEY`
还会被 loadConfig 预先作为 webSearch.apiKey 默认值。`webSearch.apiKey: $NAME` 没有模型
provider 那套通用 `$NAME` 解析，不能直接照搬；此处使用服务环境变量或实际密钥。

价格覆盖例：

```yaml
cost:
  modelPricing:
    your-api-model-name:
      input: 1
      output: 3
      cachedInput: 0.1
```

数字仅用于说明配置结构，不是任何模型的实际报价。价格键按实际计费模型名匹配，
不保证等于本地 profile ID。服务端返回有效 billed cost 时优先使用；否则按 modelPricing、
内部模型价格表、defaultPricing 的顺序选择，未填 defaultPricing 时未知模型默认估算为
input `1`／output `5` USD 每百万 tokens。

### MCP、规则和状态放在哪里

MCP 服务是独立的 `$ORION_CODE_CONFIG_DIR/mcp.json`，默认 `~/.orion-code/mcp.json`，
不是 `orion.yaml.mcpServers`。最常用的 MCP 文件结构为：

```json
{
  "mcpServers": {
    "local-example": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-server.js"]
    }
  }
}
```

这是需替换为真实服务的结构示意；配置被发现不等于已启动该进程。Agent 指令使用 `AGENTS.md`
等规则文件；会话、Goal、成本账本和项目索引是运行时状态，不要手工塞进 YAML。

远程服务器使用 `type: "streamable-http"`，也可使用 `type: "http"`。配置 `url` 后，服务会在被选中时连接。公共服务可省略认证字段，令牌服务可用 `headers.Authorization` 引用环境变量。

```json
{
  "mcpServers": {
    "docs": {
      "type": "streamable-http",
      "url": "https://docs.example.com/mcp",
      "headers": { "Authorization": "Bearer ${ORION_DOCS_TOKEN}" }
    },
    "reviews": {
      "type": "streamable-http",
      "url": "https://reviews.example.com/mcp",
      "oauth": {
        "issuer": "https://accounts.example.com",
        "clientId": "your-registered-public-client-id",
        "redirectPort": 43856
      }
    }
  }
}
```

OAuth 客户端应注册 `http://127.0.0.1:43856/callback`，并允许授权码与 PKCE。运行 `orion mcp login reviews` 或在 TUI 执行 `/mcp login reviews`，打开显示的链接。VS Code 可从命令面板选择 **Orion Code: Sign In to MCP Server**。凭据保存在当前 profile 的私有 `mcp-credentials/` 目录。不同账户使用独立 profile。用 `/mcp` 查看传输和连接状态。连接服务和执行工具分别经过各自的认证和授权。

生产远程连接使用 HTTPS，loopback 测试服务可以使用 HTTP。旧的独立 HTTP+SSE 传输当前不支持。

单次 Shell 命令输出较长时，工具结果列出该次调用保留的 stdout/stderr 工件，以及原始和留存字节数。模型可用 `read_tool_output` 按 `nextOffsetBytes` 翻页，TUI 历史详情会按通道显示。读取使用当前会话收据绑定的脱敏内容。每路最多保留 1 MiB，工作区中新增 Shell 证据总上限为 32 MiB，含脱敏副本。到达限额或写盘失败时仍报告命令的实际终态。

### 校验、生效与当前实现边界

1. 根节点必须为 mapping。重复键、未知字段、错误类型和无效引用都会阻止加载。
   YAML 语法错误会显示文件、行列和脱敏原因。在运行中改坏配置时，同一错误版本只提示一次，
   修好文件后可重新提交任务。设置写回使用 YAML、原子替换和文件锁，注释不保留。
2. 顶层不能写 `apiKey / apiBaseUrl / model / temperature / maxTokens / retries / logLevel / web / mcpServers`。
   连接参数放 provider/model 中；旧 `orion.json` 不作为新版全局配置读取。
3. 普通模型配置不由 `ORION_CODE_MODEL / ORION_CODE_BASE_URL / ORION_CODE_TOOL_CONFIRMATION`
   等旧环境变量覆盖；`$ENV_VAR` 读取凭据仍有效。当前 CLI 没有 `--model` 连接参数，
   会话内切换使用 `/model`。程序内部 loadConfig(overrides) 也不等于用户可使用同名 CLI flag。
4. 手改 YAML 后建议重启并运行 `orion doctor`；模型和 effort 有运行时同步边界，
   不能把所有字段都当作即时热更新。临时会话偏好和持久全局默认也需要区分。

对话请求使用实际路由对应的配置。`models[].maxOutputTokens` 对应 `max_tokens`，
`models[].reasoningEffort` 控制可发送的 `reasoning_effort` 值。

本节依据：`src/services/global-config.ts`、`config.ts`、`model-registry.ts`、
`model-client-pool.ts`、`effort.ts`、`llm.ts` 及当前 Runtime 读取链。
这些接入缺口作为本次配置梳理的发现记录；本次文档修改不宣称已修复对应运行时能力。
