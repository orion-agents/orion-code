# Runtime 计划｜识别 Provider 的 error 结束原因

Orion 官方基线 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。OpenRouter 在 HTTP 200 的兼容响应里可用 `finish_reason: "error"` 表达生成失败。Orion 目前保留原始值，但把它归入未知结束原因。剩余文本可以被视为完整答复，前面组装的调用也可能抵达工具执行层。 [OpenRouter 说明](https://learn.openrouter.ai/courses/first-request/stream-it)

Codex 的 Responses SSE 单独处理失败与不完整终态。对照 [官方 main](https://github.com/openai/codex/blob/ad154261c00d36014c6224c2ccedfca0832681e0/codex-rs/codex-api/src/sse/responses.rs#L491-L512) 与 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/codex-api/src/sse/responses.rs#L483-L504)。

- 将明确的 `error` 结束原因归为已有不完整响应，保留已显示文本、原始结束原因与可用用量。工具候选不进入执行层。顶层 Provider 错误信号仍按原有路由处理。
- 用同一受控 Provider 验证真实 Print CLI 的纯文本及带工具候选两种失败。候选只进行一次请求，退出码为 1，没有写入，保留可见部分文本。复验正常结束、取消及断流回归。
