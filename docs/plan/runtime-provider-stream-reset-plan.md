# Runtime 保留模型断流前的部分回复

Orion 基线为官方 `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`，包版本为 0.5.5。Codex 对照为官方 `main@6837a0f91427b6e31a8b360befacdab0552bbc36` 与稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e`。Codex 在收到 `response.completed` 前对底层读取错误和流提前关闭返回显式错误。本轮从 Orion 的现有失败回执与重试入口接入。 [Codex main 的 SSE 入口](https://github.com/openai/codex/blob/6837a0f91427b6e31a8b360befacdab0552bbc36/codex-rs/codex-api/src/sse/responses.rs#L632-L659) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L624-L650)

现有 Runtime 已能处理正常 EOF 缺少结束标记。验证同一问题发生在流先交付文字、连接随后异常关闭时，检查终止原因、已展示内容是否进入失败回合的持久化历史，以及恢复同一会话时模型实际收到的上下文。

复用既有不完整响应与重试路径：如果重试仍无法完成，保留断连前已收到的回复，提交一个失败回合。重试成功时继续使用现有去重逻辑。验证正常结束、调用方取消和首个内容到达前的 Provider 故障。底层继续将原始错误交给既有重试器分类。未完整传输的工具调用不得执行。

验收使用真实 Orion Print JSONL 子进程、临时 profile 和本地兼容 Provider。由宿主确认第一个回复增量已经出现，再断开真实 HTTP 响应，分别返回失败和成功的恢复请求。检查终止状态、持久化记录、续聊请求和工具副作用。

## 对照结果

在 macOS、Node 22.22.3 下运行真实 `bin/orion`。原版已经向终端发送了部分文字，TCP reset 后若后续请求返回 401，失败回执只报告鉴权错误，恢复后的 Provider 请求包含部分回复 0 次。候选版以 `provider_stream_incomplete` 保存一个失败回合，恢复后同一回复包含 1 次。两版在重试成功时都交付一次完整回复。候选两组各调用 Provider 两次，未执行断流中提议的文件写入。

本轮用脚本 Provider 复现底层传输错误，Codex 证据来自所固定的官方源码。

使用 Node 22.22.3、24.14.1 和 26.12.1 对编译后的 SSE 入口实际建立 HTTP 连接，三者均区分了 TCP reset 和显式 API 错误。

## 已收到结束信号后的断连

仍以 Orion 官方 `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1` 为回归基线。本轮参考 Codex 官方 `main@a7bb0088b71ee078364f8c5a94bfb3596878019d` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e`。Codex 收到 `response.completed` 后即可交付结果。Orion 已接受带 `finish_reason: stop` 的正常 EOF，本轮验证相同纯文本在响应尾部 TCP reset 时是否继续可交付。 [Codex 官方 main SSE 源码](https://github.com/openai/codex/blob/a7bb0088b71ee078364f8c5a94bfb3596878019d/codex-rs/codex-api/src/sse/responses.rs#L704-L712)

以真实 Print、HTTP Provider 和提前关闭连接复现。只有 Provider 已发送明确的 `stop`、存在回复正文、没有工具提议且没有取消时，才按已完成的 Provider 请求处理。若该帧仍携带工具、缺少结束信号、收到显式 Provider 错误或用户取消，沿用既有处理路径。尾部用量未收到时保留用量缺失状态。

验收对照请求次数、回合持久化、最终回复的唯一性和工具副作用。已结束纯文本应以一次请求提交完成，同一断连中附带工具提议的控制组应继续失败且不执行工具。已有断流前部分回复和重试成功场景继续通过。

真实 CLI 对照确认，主分支和上一候选都在收到 `stop` 后又发起第二次请求，最终返回失败。更新后一次请求即可交付完整回复并提交为 `completed`。携带工具提议和收到显式 Provider 错误的控制组都保留失败状态，工具未执行。断连均由宿主在观察到该帧的正文增量后触发，Provider 和输入保持一致。
