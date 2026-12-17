# Runtime 计划｜Chat Completions SSE 错误事件

Orion 官方基线为 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。Chat Completions SSE 目前只检查 JSON 的 `error` 字段。网关通过 `event: error` 标记失败、并把错误码和消息放在 JSON 顶层时，Orion 会忽略事件类型。如果前面已收到工具调用，后续 `[DONE]` 可能让该回合继续执行工具。

Codex 的 Responses 协议遇到显式失败事件后结束这次流，错误载荷缺失时仍返回失败。对照 [官方 main](https://github.com/openai/codex/blob/f0f8af0cac2fa6c5a45b90bf4f47a86c6bb74c74/codex-rs/codex-api/src/sse/responses.rs#L488-L501) 与 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/codex-api/src/sse/responses.rs#L480-L492)。

## 方案与验收

- Chat Completions 流按 SSE 的 `error` 事件类型识别显式失败，保留可读的顶层或嵌套错误信息。空或无效载荷也报告失败，已有 Provider 分类、重试、取消与传输中断路径继续负责后续决策。
- 从真实 Print CLI 对照官方基线和候选。Provider 先发完整工具调用、再发显式失败及结束帧。候选必须报告失败、不执行工具、不创建文件，正常对照只执行一次。覆盖既有嵌套错误格式。
- 执行构建、全量回归及项目级 Harness / ACP E2E。记录请求次数、终态和实际工作区结果。

组合验收发现，Provider 返回 HTTP 200 后在流内发出 `invalid_api_key`，Orion 最终能识别鉴权失败，却因错误缺少 HTTP 状态而多发了一次请求。重试分类现在直接识别该错误码。验收要求顶层和嵌套错误各只请求一次，损坏的 SSE 错误帧仍走有限重试。
