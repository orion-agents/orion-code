# 在 ACP 中保留 Provider 拒绝原因

Orion 官方基线为 `d1b05eba5f2ddc095706b29988b44a2975d89948`。模型返回 `finish_reason: content_filter` 时，Runtime 已提交 `provider_content_filter`，ACP 当前将它转换为 JSON-RPC 内部错误。编辑器因此无法区分明确拒绝和运行时故障。ACP v1 对拒绝定义了 `refusal`。Codex 官方 `main@62889d2f07d189856864ffb05b8dd0cc55b30c82` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 在 Responses SSE 入口分别保留内容过滤这一独立原因。[ACP 停止原因](https://agentclientprotocol.com/protocol/v1/prompt-turn#stop-reasons) · [Codex 主线](https://github.com/openai/codex/blob/62889d2f07d189856864ffb05b8dd0cc55b30c82/codex-rs/codex-api/src/sse/responses.rs#L497-L511) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L481-L495)

ACP 从已提交回合读取 `provider_content_filter`，返回 `refusal` 和 Orion 原因码。沿用现有 Runtime 过滤路径与已生效的工具约束。保留 `max_tokens`、`cancelled` 和内部故障各自的结果。

用真实 ACP stdio 进程和本地脚本 HTTP Provider 触发过滤结束帧。断言一个请求、标准拒绝结果、没有工具执行或意外文件，再在同一会话提交下一条正常请求。执行输出上限、取消和普通 Provider 故障对照测试。
