# Runtime 计划｜SSE 空闲重试耗尽的诊断

Orion 官方 `main` 基线为 `032aa24503b161d9b8c2c0fb55c209c175995d5f`。该提交已包含 #454 的 SSE 空闲检测和自动重试。当 Provider 建立响应后持续不发送 SSE 事件，重试耗尽会落入 `provider_unknown_provider_error`。用户能看到请求失败，却无法通过结构化结果判断具体原因。

Codex 区分 SSE 等待超时，已核对 [官方 main 3cf6869](https://github.com/openai/codex/blob/3cf6869a2481f1e9cad04a09dfeea3861f29df11/codex-rs/codex-api/src/sse/responses.rs) 和 [稳定版 rust-v0.177.4 50c90d2](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs)。

## 实现

- 从 Chat Completions SSE 读取层发出明确的空闲超时类型，由 Provider 诊断映射为 `stream_idle_timeout`，经现有 Runtime 终态输出 `provider_stream_idle_timeout` 和重试提示。
- 在 Provider 调度层继续将这个错误归为 `read_timeout`，沿用现有重试和流恢复策略。已交付的部分响应继续采用原有的不完整结果。

## 验收

- 通过真实本地 HTTP Provider 覆盖重试耗尽、首次空闲后恢复、部分输出耗尽和取消。每次请求只在真实空闲时触发计时器，重试和终态可计数。
- 使用基线及候选的实际 Print CLI，默认配置和同一个 SSE fixture，要求两次请求、一次失败终态、零重复消息。候选终态须包含明确的超时代码和提示。
- 运行构建、全量 Jest 回归及项目级 Harness / ACP fixture E2E。

## v0.5.6 发布后的复验

官方 `main` 更新至 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`，同步前检查发现两笔上游提交只修改发布元数据、版本和文档。继续在原 PR 分支合入此基线，用各自编译的 v0.5.6 实际 CLI 重跑同一 SSE 探针，并执行一样的构建、回归与 Harness / ACP 验收。

Codex 官方主线复核于 [5158940](https://github.com/openai/codex/blob/5158940af5b2ca4289ee7b273f1b3daeb320aa8f/codex-rs/codex-api/src/sse/responses.rs#L658-L675)，最新稳定版 [rust-v0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/codex-api/src/sse/responses.rs#L650-L665) 同样明确报告 SSE 空闲超时。
