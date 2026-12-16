# 保留断连前收到的 Provider 输出上限

Orion 官方 `main@d1b05eba5f2ddc095706b29988b44a2975d89948` 包含 #435 的流式断连处理、#444 的 ACP 输出上限映射和 #446 的 Provider 重试改进。正常结束时，`finish_reason: length` 会保留已收到的回复，并经 ACP 报告 `max_tokens`。同一个结束帧后若 TCP 连接在可选用量到达前断开，现有例外仅接受 `stop`，可能重试并丢失明确的输出上限状态。

Codex Responses SSE 在收到 `response.incomplete` 时解析并交付停止原因与不完整输出。Orion 的 Chat Completions 客户端沿用自己的协议，在真实响应体被重置时接受已经收到的明确 `length`，再让现有运行时提交输出上限状态。用量缺失时保留缺失状态，截断的工具参数由现有 `length` 路径丢弃。用户取消、显式 Provider 错误和工具调用结束帧继续使用各自既有路径。[Codex 官方主线](https://github.com/openai/codex/blob/6b5312b8cd19a173a6f71934ff5086ce015c3f94/codex-rs/codex-api/src/sse/responses.rs#L466-L508) · [Codex 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L451-L493)

使用真实 ACP stdio 进程和本地脚本 HTTP Provider。同一个结束帧携带部分内容及未完成的工具提议，宿主在确认收到文本之后销毁响应连接。对照官方 main 和候选，断言仅一次 Provider 请求、`max_tokens`、部分文本只显示一次、无工具执行，下一条提示在同一会话中获得已保存的内容。正常结束控制组、取消和现有断流回归同时通过。验证不依赖外部模型或用户项目数据。

官方主线的正常结束控制组通过。连接重置组触发重试，被测试 Provider 拒绝后返回 ACP 内部错误。修复后两个场景均返回 `max_tokens`，每个受测回合只发出一次模型请求。连接重置组的工具提议未执行，下一条提示收到原回复内容。

## 内容过滤结束帧后的断连

组合 #447–#450 时复现另一条明确结束路径。Provider 发出 `content_filter` 后 TCP reset，Orion 重试并把随后生成的回复报告为成功。沿用现有过滤结果处理，保留第一次请求的过滤原因，丢弃该帧的工具提议。与 #449 组合时，ACP 应下发标准 `refusal`。对照 Codex 官方 `main@9cba57fcb74d4c6fece8140ad4bc11ee0f7fc255` 和同一稳定版的类型化过滤结果。[Codex 主线](https://github.com/openai/codex/blob/9cba57fcb74d4c6fece8140ad4bc11ee0f7fc255/codex-rs/codex-api/src/sse/responses.rs#L497-L511)

用真实 Print 入口复现该帧及连接重置，验证仅一次请求、`provider_content_filter`、一次可见回复和无工具副作用。用组合构建验证 ACP `refusal` 和同一会话后续正常请求，并复跑原有输出上限、断流和取消用例。
