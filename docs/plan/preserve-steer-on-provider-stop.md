# Provider 提前结束时保留已接收的追加指令

Orion 官方基线 `ea930fb51ced9445b8d4360b75eeff986a92987c`（v0.5.8）。ACP 已确认并持久化的 steer 在非取消型 Provider 错误或不完整终态时可能留在内存队列。失败回合写入的正式模型历史遗漏它，重开编辑器后的下一次请求也可能丢掉这条指令。

对照 Codex 官方 `main@88ccf793758a11de06c4b1f62fe1297a8159e42e` 和稳定版 `rust-v0.179.0@def35dcf1e9d26e96d542cbe87d9db15d088cb6b` 在回合结束时接收并记录剩余指令的机制。 [Codex 稳定版](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/core/src/tasks/mod.rs#L897-L953)

1. 用真实 ACP 入口、持久会话和受控回环 Provider，在 HTTP 401 和流式输出达到上限之前提交两条 steer。关闭 ACP 进程，重开同一会话，由 Provider 检查下一次请求的用户消息顺序和数量。
2. 在明确的 Provider 失败终态建立前，按顺序将已接受而未采样的 steer 纳入回合历史，并关闭该回合的 steer 接收。沿用序列化和任务上下文更新路径。保留失败原因、已显示回复及原有取消语义。
3. 验收重启后两条 steer 各出现一次，失败回合只发一次模型请求，未执行工具。运行定向 Query/ACP、项目 Harness/ACP 与全量回归。
