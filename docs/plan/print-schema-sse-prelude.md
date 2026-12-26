# Print 结构化输出在 SSE 元数据后的兼容恢复

Orion 官方基线 `ea930fb51ced9445b8d4360b75eeff986a92987c`（v0.5.8）。#411 的结构化交付已存在，#468 对 SSE 首帧明确拒绝原生 JSON Schema 的情况允许回退。当前实现把只声明 `assistant` 角色及空正文的分块也视为模型已经输出。这个序列会让本可走本地校验的 Print 任务失败。

Codex 官方 `main@157d33b49848f1155997c27723e67b6671f7bbb8` 与稳定版 `rust-v0.179.0@def35dcf1e9d26e96d542cbe87d9db15d088cb6b` 将响应创建、文本与工具增量、明确失败分别建模。Orion 借鉴这个区分，保留自身 Chat Completions 的线协议和本地 schema 校验。 [Codex 稳定版 SSE](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/codex-api/src/sse/responses.rs#L439-L495)

1. 先在官方基线的真实 Print JSONL 入口重放角色声明和 SSE `unsupported_response_format`。演示退出失败且既有交付文件未改写。
2. 允许明确的原生 schema 拒绝在纯元数据之后走现有的一次兼容请求。收到文本、推理、工具分块、用量或结束信号时保留原有处理。
3. 候选同场景验证两次 HTTP 请求、无工具重放、符合 schema 的工件和一次成功终态。保留不符合 schema 的失败、鉴权失败以及正文或工具分块之后禁止回退的对照。执行项目 Harness/Print 和全量回归。
