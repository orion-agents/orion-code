# Runtime 计划｜按取消信号区分 Provider 错误

Orion 官方基线为 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。Provider 分类优先在错误正文里搜索 `abort` 或 `cancel`。服务端返回 HTTP 503「upstream aborted the request」时，这条分支可把暂时故障认成用户取消，直接退出现有重试流程。

Codex 按 HTTP 状态和结构化传输错误决定重试，HTTP 错误正文不影响 5xx 的判定。对照 [官方 main](https://github.com/openai/codex/blob/fc20a54317edd6c76c6c40687d05274c69691051/codex-rs/codex-client/src/retry.rs#L20-L40) 和 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/codex-client/src/retry.rs#L20-L40)。

- 使用实际请求取消信号与 SDK 的明确取消类型结束重试，HTTP 503 和 401 仍由现有状态分类负责。
- 用真实 Print CLI 和受控 Provider 验证一次 503 后恢复、带取消措辞的 401 仍然快速失败、真实 SIGINT 仅发送一个请求。
- 复跑 Provider 分类、重试与 ACP/Harness。保留现有尝试次数、冷却和回退设置。
