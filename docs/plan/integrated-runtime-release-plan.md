# Orion Code 完整版本计划

## 本版结果

用 TUI 和 VS Code 分别完成同一类真实仓库任务，覆盖开始、运行中补充指令、取消或断线恢复，以及交付可核对的改动与测试结果。用户可以在编辑器内完成首次模型连接和 Goal 操作，两个客户端共享同一套会话、回合、工具与验证语义。Zed 通过标准 ACP 验证同一候选 CLI。

本版围绕[项目级 Goal](../goals/orion-code-项目级目标.md)推进三个可测结果：长任务能继续，工程交付可独立验证，RSI 的有效改进能在实际运行时生效并经独立任务复测。完成这些验收提供阶段性证据。与 Codex 的能力结论以正式对测结果为准。

## 基线与判断

| 层面 | 已核对的现状 | 本版要补的缺口 |
| --- | --- | --- |
| 版本与基准 | Orion `origin/main@3386f2ef6128ae1a124593d881245d997417b8f3`，CLI 与仓库内 VS Code manifest 均为 `0.5.4`，npm 查询为 `0.5.4`。Codex 稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e`。 | 每个交付项固定源代码、候选包和运行时版本，编辑器证据注明所用 VSIX 与 CLI 构建。 |
| TUI | #427 已加入运行中历史预览。当前运行中提交非命令输入仍走 `requestRevision`，通过中断后重启应用输入。VS Code 已有 ACP 同回合 Steer。 | 将 TUI 的普通追加接到共享回合的 Steer，处理回合结束、切换和待发输入的竞态。 |
| Harness | #428 已合入，压缩后首条模型请求可消费同回合补充输入。#429 已有独立实现和真实 ACP 对照，修复采样前取消的持久化回执，仍处审查阶段。 | 把已实现的修复串成跨入口验收，并证明工具结果、验证证据和终态在中断恢复后保持一致。 |
| VS Code | #425 已有待发队列编辑与重启恢复。模型与权限选择以及审批卡已在 Webview 中渲染。首次配置 Provider 仍启动 `orion init` 终端，主分支扩展命令和 ACP 控制项尚无 Goal 控件。 | 编辑器内完成模型连接和 Goal 基本操作，复核 #422 剩余的焦点、错误提示和原生回退。 |
| Zed | 本仓库的 Registry 模板固定到 `0.5.0`，上游 Registry PR #841 仍开放。已有历史记录证明自定义 External Agent 可对话并调用工具。 | 本版使用隔离 Zed 配置和候选 CLI 走标准 ACP。公开 Registry 接入按上游 PR 单独记录实际状态。 |
| RSI | `orion rsi` 已有 evaluate、apply、observe 和 rollback，当前落地路径面向 Skill 候选与 review worktree。项目 E2E 已区分 fixture 与真实模型质量测量。 | 用本版真实失败跑通一轮改进、实际生效、独立复测与回滚，明确记录每段是否实测。 |

基线证据。[TUI 提交路由](../../src/runtime/agent-runtime-controller.ts) · [ACP Steer 与选项](../../src/acp/sessions.ts) · [Webview 配置与审批](../../extensions/vscode/media/chat.js) · [编辑器 Host](../../extensions/vscode/src/extension.js) · [#428 压缩后 Steer](https://github.com/orion-agents/orion-code/pull/428) · [#429 取消持久化](https://github.com/orion-agents/orion-code/pull/429) · [Zed Registry #841](https://github.com/agentclientprotocol/registry/pull/841) · [RSI 命令](../../src/commands/rsi-command.ts)

## 交付范围与顺序

### P0-A 共享 Runtime 的长任务连续性

- 复用 Thread Runtime 的 Steer 和已持久化的回合身份。TUI 运行中 Enter 追加到当前回合，Tab 保持待发，Esc 保持显式停止。实际接收成功后回显一次。若回合刚结束、身份不符或当前阶段无法接收，保留原输入并显示原因，让用户选择下一轮发送。ACP 和 TUI 指向各自提交时观测到的回合，切换会话时仍能确认归属。
- 以 #428 为已合入基线。复用 #429 的准备和绑定取消修复及其回归，待审查结果确认后接入整版矩阵。检查补充指令在模型流式输出、工具执行和压缩三个时点的顺序。明确已经开始的工具和仍待执行的工具如何处理，先针对当前执行边界复现，再确定是否需要改变工具调度。
- 核对一个完整任务的记录。成功、失败、中断有各自终态，模型看到正确的工具结果与最新用户输入，验证失败可见。断线或崩溃时，已完成的写入与验证可以查阅，结果不明的操作保留待核对状态。由模型结合记录决定收尾。

参考 Codex TUI 向带预期回合 ID 的接口提交 Steer，并处理回合结束竞态。沿用 Orion 的 Thread Runtime 和事件协议。[Codex TUI 提交入口](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/tui/src/app_server_session/user_message_submission.rs) · [Codex turn/steer 协议](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/app-server-protocol/src/protocol/v2/turn.rs)

### P0-B VS Code 从配置到 Goal 的闭环

- 先审查现有 `codex/vscode-model-goal` 工作树中的未提交实现，与最新主分支逐项对照后复用。将模型配置变成编辑器内的可诊断流程，清楚区分 CLI 缺失、未配置、凭据或 endpoint 失败和已连接。保存后由运行时重新加载并回读当前模型，通过一次真实连接验证。凭据由扩展 Host 或现有配置服务处理，Webview 和输出日志只接收配置状态及可公开字段。
- 在已有会话界面增加 Goal 的建立、状态、暂停和恢复。扩展调用共享 Goal 命令和状态接口，显示当前会话的结果与证据。输入、排队、审批、Goal 操作继续使用会话身份和有效性检查。旧 CLI 的能力通过握手显示可用范围，保留明确的升级或重试路径。
- 对 #422 做剩余项验收。优先检查现有模型、权限、上下文与审批控件的键盘操作、焦点回到编辑器、失败后重试以及窄侧栏溢出。命令面板保留原生选择器入口，文件选择沿用宿主能力。通过真实 Extension Host 加载候选 VSIX，在两个会话并行时核对模型、审批、草稿和队列归属。
- Zed 候选验收覆盖模型对话、工具调用、取消和重连恢复。插件专用扩展通过能力协商投影，公共 ACP 路径继续独立可运行。[Issue #422](https://github.com/orion-agents/orion-code/issues/422) · [VS Code 扩展文档](../../extensions/vscode/README.md) · [Orion ACP 入口](../../src/acp/stdio.ts)

### P0-C 能证明整版价值的验收

交付同一候选 CLI 与 VSIX 的验证记录。用脚本 Provider 和固定同步点复现竞态，再用真实模型在隔离仓库评估交付。基线与候选使用相同的任务、权限和环境。适合配对的 Codex 场景固定版本、模型与预算；有差异时记录可比范围。

| 场景 | 方法与验收 |
| --- | --- |
| 运行中追加 | 真实 PTY 与真实 ACP 分别执行。在流式、工具执行、压缩期间输入更新，同一个已接收回合收到一次补充。检查第一次后续采样、队列顺序和持久化事件，核对 TUI 与 ACP 的有效负载。 |
| 停止与恢复 | 覆盖请求准备、模型流式、工具已执行但客户端断开的情形。检查单一终态、重启后新回合可用、已知工具结果能恢复。用本地 marker 文件确认同一外部操作没有无声重放。 |
| 插件日常使用 | 在独立 VS Code 配置以候选 VSIX 连接候选 CLI。从首次设置进入真实对话和 Goal，处理一次工具结果和审批，重启后恢复待发队列与会话。在 Zed 运行标准 ACP 的对照用例。 |
| 真实工程任务 | 至少覆盖跨文件修复并跑测试、诊断失败后中断恢复、用户改变方向后三类。独立验证最终 diff、测试与 Git 状态。记录成功率、人工介入、重复或无效调用、模型请求、恢复结果和耗时，保存基线与候选证据。 |
| 交付一致性 | 从同一候选提交构建 CLI 和扩展，核对版本、提交及产物摘要。在 Node 支持矩阵运行项目 CI，保留失败、未运行和复验结果。 |

可复用入口。[项目 E2E 技能](../../.agents/skills/orion-e2e-eval/SKILL.md) · [Orion 自评技能](../../.agents/skills/orion-self-eval/SKILL.md) · [扩展 Host 测试](../../extensions/vscode/test/extension-host.test.cjs)

### P1 一轮可复验的 RSI

从 P0 验收中选择一个可以从轨迹复现的问题。固定现有实现、候选改动和独立保留任务，优先使用已具备的 Skill review-worktree 路径。跑通提案、候选对测、受控应用、实际运行时识别候选并观察、独立任务复测、回滚和恢复后的复测。每个阶段保存输入、摘要、版本与实际证据。

先证明一次闭环已经生效，再讨论拓宽到 Runtime 本体的自动改动。对 Codex 的正式能力评估记录质量、效率和恢复证据。fixture 证明执行链路，真实模型证据单列。[RSI 生命周期](../../src/runtime/rsi/lifecycle.ts) · [项目 RSI 迭代流程](../../.agents/skills/orion-rsi-loop/SKILL.md)

## 开发与交付路径

1. 先复核 #429 的 CI、审阅和合并状态。冻结本版场景与运行基线，将已定位缺口做成红灯用例。
2. 实施 P0-A，共享 Runtime 的语义先通过，并行审查已有 VS Code 配置与 Goal 实现。P0-B 只给客户端补承载与反馈，工作区与会话归属以 Runtime 为准。
3. 用组合创建的候选完成 P0-C。结果先证明一个完整工程任务能从配置、工作到恢复和验收，再做 RSI 对照。失败修复可分 PR 审阅，整版回执绑定实际验收提交。
4. #424 的会话派生继续等待 Goal 继承语义决策，单列到后续候选。#410 和 #411 从候选二进制做兼容复验并回填结果。Zed Registry 审查和安装状态单列。版本号和正式发布由管理员负责。

## 完成标准

P0 在候选 CLI、TUI、ACP 和真实 VS Code Extension Host 的对应路径通过，完整工作流可以独立复验。RSI 验收以至少一轮生效、独立复测和回滚的可信回执为准。整版回执逐项记录 P0、RSI 与跨产品对测状态，未取得证据的能力留待后续验收。对 Codex 的比较引用本版实际测量结果，后续仍以项目级指标持续对照。
