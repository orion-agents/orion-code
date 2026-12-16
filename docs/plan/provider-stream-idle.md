# 给 Provider SSE 响应添加空闲超时

在 Orion 官方 `main@18654ab6c596d36d81297a5ac31484ffddfcfca3` 上，用本地 HTTP Provider 让服务器发送响应头和半段回复后保持连接打开。SDK 的请求超时覆盖等待响应头，读取 SSE 响应体时还缺少空闲计时，单个回合可以一直占用 Provider 槽位。此轮验证默认配置的真实 Print CLI，并以短超时覆盖无首帧、已有正文以及持续正常流式输出。

Codex 官方 `main@0eefd4e426482a8a534cfeb76a61db53213e6edc` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 在每次等待 SSE 事件时使用空闲超时。Orion 沿用 `LLMService` 的请求超时值给 SSE 事件间隔计时。空闲时关闭本次 HTTP 流，交给现有重试和部分回复恢复。每个事件重置等待时间，连续输出可跨越单次空闲阈值。用户取消保留取消语义。 [Codex 主线](https://github.com/openai/codex/blob/0eefd4e426482a8a534cfeb76a61db53213e6edc/codex-rs/codex-api/src/sse/responses.rs#L642-L674) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L623-L655)

真实 Print JSONL 通过默认 60 秒预算对照官方主线和候选。主线到 68 秒宿主仍在等候，候选应在约 60 秒关闭第一个连接、发起第二次请求，并输出一次已显示前缀和新增内容。保留现有配置文件格式，标准取消、网络重置及正常 EOF 行为参加回归。当前版本保持 `0.5.5`。
