# Orion Code #384 模型驱动的 Harness 回合

以 `origin/main@2c15bd197c93a5dcdc5dabb2d6a913f9e38668d8` 为基线。在
`codex/issue-384-model-driven-loop` 实施。交付共享 Runtime、配置清理、回归测试和安装包验收证据。
[Issue #384](https://github.com/orion-agents/orion-code/issues/384)

## 复现与根因

使用 npm 公开发布的 `0.4.3` 在独立目录安装，Node 为 22.22.3。Loopback Provider 为三组场景使用
相同的 20 个单行文件和最终回复。实际执行的每个工具结果都与对应文件内容核对。

| 场景 | v0.4.3 实测 |
| --- | --- |
| `cd . && sed -n '1p' fixture-N.txt` | 第 9 个请求带入恢复提示。16 个请求、16 次成功的真实读取后以 `no_progress_after_recovery` 结束 |
| 直接 `sed -n '1p' fixture-N.txt` 与 `read_file` | 两个对照均完成 21 个请求、20 次读取，模型收到所有结果并给出最终回复 |
| 256 次实际 `read_file`，用默认预算 | 181 个请求、180 次读取后以 `tool_call_budget` 结束。复杂任务升级只延后了停止 |
| 相同用例将旧工具上限设为 512 | 256 个请求和 256 次读取后以 `request_safety_limit` 结束，最终请求未发出 |
| 配置旧的 `maxLlmRequestsPerUserTurn: 24` | 24 个请求和 24 次读取后以 `llm_request_budget` 结束 |

`query.ts` 将 `LoopProgress` 的证据分类与任务循环耦合。含 Shell 控制符的成功读取无法给进度记账，
于是触发 8+8 停止。工具次数在批次准入时另行检查。`AgentLoopV1` 在 Goal 路径将请求策略强制为
固定，print 和 ACP 通过同一入口继承对应策略。执行清单还会在第四次失败后截断下一次模型请求。
失败计数、读操作拆分和恢复提示也会进入模型输入并影响模型选用工具。

## Codex 源码依据

官方仓库检出位于 `/Users/hope/ai-project/codex-openai`，当前主干为 `c32c14c4`。按 Issue 引用的
Codex CLI 0.173.0 `fcff6f6317b59220fa4a928b10c8f75cc706960d` 逐段复核，并对照当前主干：

| Codex 行为 | Orion 落点 |
| --- | --- |
| 工具调用完成后将结果加入历史，再次采样。结构化的 `end_turn: false` 也要求继续 | `query` 通过工具结果和 Provider 的显式信号继续 |
| 采样结果和待处理输入共同决定继续。工具组先结算 | `AgentLoopV1` 在消息边界消费 Thread steering，并保留已排队的后续回合 |
| 显式 Goal 在 Thread 空闲时按原子准入启动续作 | 沿用现有 Goal owner，将回合内资源停止与空闲调度分离 |

源码位置见 [工具输出](https://github.com/openai/codex/blob/fcff6f6317b59220fa4a928b10c8f75cc706960d/codex-rs/core/src/stream_events_utils.rs#L351-L424)、
[回合与待处理输入](https://github.com/openai/codex/blob/fcff6f6317b59220fa4a928b10c8f75cc706960d/codex-rs/core/src/session/turn.rs#L742-L758)、
[结构化 end_turn](https://github.com/openai/codex/blob/fcff6f6317b59220fa4a928b10c8f75cc706960d/codex-rs/core/src/session/turn.rs#L3825-L3827)
和 [空闲 Goal](https://github.com/openai/codex/blob/fcff6f6317b59220fa4a928b10c8f75cc706960d/codex-rs/ext/goal/src/runtime.rs#L434-L498)。

## 实施

1. **共享循环与观察。** 删除 8+8、256、固定请求预算、累计工具调用上限和相关恢复注入。删除
   `maxTurns` 等普通回合的内部别名。请求和工具调用继续记入回执、CLI 最终指标与诊断。
   工具观察与证据分类继续服务排查和验收。工具选择来自模型。失败和重复的真实结果照常加入消息，
   保留工具权限、沙箱、批次并发约束、结果压缩与上下文恢复。
2. **续作信号与输入。** Chat 适配器识别结构化布尔值 `end_turn`，工具结果需要后续模型请求时
   继续。显式继续可携带阶段性正文，空白的继续信号不生成空消息。Provider 宣称要求工具却未返回
   可用调用时输出独立协议失败。沿用 Thread 已持久化的 `turn.steer`，完成工具组后按序消费，
   并在接受最终回复前再次检查。已排队的后续回合与 TUI 的中断修改沿用现有入口。
3. **任务验收与阻塞。** 取消四次失败的自动停止与行动提示。保留清单显式延期和已验证完成。
   模型决定报告阻塞时使用现有清单工具的明确原因字段，提交 `blocked` 和阻塞原因。普通工具失败
   只形成结果和证据。模型提出完成时使用已有验收门禁，反馈缺失证据，并以实际验收状态识别重复的
   无变化完成请求。未通过的验收仍是 `completion_gate`。
4. **资源和配置。** 核对 BUILD、AUTO、Goal、print、ACP 的生产入口。保留 Goal 的累计 token 和
   耗时预算，回合内也以剩余额度限制采样和工具等待。耗时到期独立于用户取消传播，落盘并暂停该 Goal。
   保留独立的子 Agent 授权租约和 RSI 样本进程时限。旧 YAML 中的计数键读入时归一化，规范写入和
   示例取消这些键，历史回执仍可回放。
5. **诊断与评估。** `/usage`、`/harness`、ACP 及 print JSONL 的结果消费当前 StopDecision。
   保留请求和工具用量，公开 JSONL 终态附 `metrics.llmRequests` 与 `metrics.toolCalls`。
   修订原来依赖计数停止的测试、脱机评估与示例，使验证场景真正耗尽其声明的资源或取得最终回复。

## 准出条件

| 用例 | 必须获得的证据 |
| --- | --- |
| 打包安装后走真实 `orion --print`，三组读取 | 每组恰好 21 个模型请求和 20 个成功工具结果。Provider 实际收到 20 个不同文件内容，恢复提示为 0，最终回复和终态唯一 |
| 已安装生产入口运行 256 次真实读取 | 到第 257 次模型请求给出最终回复。公开 JSONL 指标与持久化回执均为 257/256，未配置资源耗尽 |
| 真实失败的检查与后续动作 | 模型收到失败结果，在四次失败之后仍能运行另一授权工具。通过后可提交验收，主动报告阻塞保留明确原因且不标完成 |
| 续作与输入 | 结构化继续、带文本继续、工具组合并和错误工具终态分别覆盖。活动 Thread 收到 steering 后同回合再采样，每条输入只进入一次 |
| 真实停止边界 | 用户取消、工具权限阻塞、终结性 Provider 错误、上下文恢复失败、显式 Goal token 与耗时用尽分别核对状态、原因和副作用 |
| Goal 调度 | 有资格的 active Goal 只在空闲时继续，用户有待处理输入时先处理输入。暂停、阻塞、终止和资源耗尽均有耐久状态，重开可核对 |
| 工程门禁 | 构建、Lint、目标回归、全量 Jest、Harness 结构验收与安装包 T2 对照。T3 真实模型判断另按项目测试技能的前置条件记账 |

## 方案评估

- 生产改造集中于 `AgentLoopV1 → query`，避免为各产品入口复制一套循环。
- 请求总数不再影响任务寿命。显式 Goal 耗时需要在执行中生效，保留步骤级 context 和工具限制。
- 校验只在模型选择完成时审计完成证据，工具失败可交给同一回合里的模型决定后续动作。
- 分别记录旧包复现、候选包的真实进程结果和测试结论。Loopback Provider 验证协议与工具执行路径。

## 验收结果

从干净提交 `5b08ec47be3b9da38a33f6d61528d878f21412d0` 构建并打包，在独立 npm 消费者目录安装。
产物 SHA-256 为 `df40f4fbc14c8de3e606167c5da58ebac3f42ecdd36accd686ceeb2c5885a536`。
CLI 使用 Node 22.22.3、临时 profile、回环 Provider 和真实本地工具。

| 验收 | 实测结果 |
| --- | --- |
| 三组 20 文件读取 | 各 21 请求、20 个成功结果。Provider 和持久历史各得到 20 个不同内容。每组只有一份最终结果，恢复提示为 0 |
| 256 文件长回合 | 默认配置及旧 24 次请求配置均为 257 请求、256 个成功结果。Provider、历史和最终 JSONL 指标一致 |
| 四次失败后继续 | 失败结果逐次回到模型，随后实际读文件并运行通过的测试，7 请求、6 工具调用，状态 `completed` |
| 模型主动报告阻塞 | 四次实际失败后完成一次独立读取，模型通过清单报告明确原因。JSONL 为 `task_step_blocked`，携带原因和 7/7 指标，退出 2 |
| 取消与 Provider 失败 | 实际进程 SIGINT 为 `cancelled`，退出 130。Provider 401 为 `provider_auth_failed`，退出 1 |
| 交互式 Goal | 8 token 的 Goal 记录 12 token 后暂停为 `goal_token_budget`。2,000 ms 的 Goal 中断等待中的 Provider 请求并以 `goal_time_budget` 暂停。两组各 1 请求、0 工具，空闲观察期间均未调度额外请求 |
| Steering 与协议 | 生产 Thread 回归在工具结果之后消费 steering，同一回合的历史恰好记录一次。Provider、ACP、上下文暂停和子 Agent 租约回归通过 |

全量 Jest 通过 311 套、3,971 项，6 项跳过，分支覆盖率 70.97%。全量回执摘要为
`7ad19d9cc76dd2393dd53aa8d1b2f87abd87585818604fc04ff3ce6dffc413ef`。
构建、Lint、格式、发布基础检查、Harness confluence 和 30 轮任务评估均通过。
项目会话评测通过 3/3，false completion 为 0。T3 真实模型判断按项目评测技能记为 `not_run`。

安装版、原版复现、Goal 与工程门禁的 JSON 回执保存在本机任务目录
`/Users/hope/ai-native/tasks/orion-code-issue-384`。
