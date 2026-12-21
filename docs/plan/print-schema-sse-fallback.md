# Print 结构化输出兼容 SSE 首帧拒绝

Orion v0.5.8 的官方基线为 `ef27eaa262bf83e279a2d96831e94a85f6ec4fd9`。#411 的 Print 参数和本地 JSON Schema 校验已存在。网关也可能接受 HTTP 请求，再在 SSE 首帧报告明确的 `unsupported_response_format`。这种拒绝尚未进入 HTTP 400/422 已有的兼容重试。

Codex 的 [官方 main](https://github.com/openai/codex/blob/2c501b73b50519be1eb95238e163755393878787/codex-rs/codex-api/src/sse/responses.rs) 与 [稳定版 v0.179.0](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/codex-api/src/sse/responses.rs) 都区分 HTTP 接受与流内失败，并按结构化错误处理。Orion 复用已有的本地校验协议。

- 只在收到任何模型流数据前、且请求确实使用原生 schema 时，对明确的不支持错误走现有兼容重试。
- 保留重试计量、取消和本地校验。普通流错误和部分回复后的报错继续进入原有处理。
- 通过真实 Print JSONL 验证合法回执可交付、不合规回执保留原文件、晚到 SSE 拒绝不会降级。运行原有 Print 协议和 Provider 回归。
