# 取消已无调用方等待的 MCP 启动

Orion 官方基线 `ef27eaa262bf83e279a2d96831e94a85f6ec4fd9`（v0.5.8）让同一 MCP 服务的调用方共享启动。最后一个等待者取消后，初始化或工具发现仍会继续。已经取消的请求也可能唤醒尚未启动的服务。

对照 Codex 的 MCP 状态检查。稳定版记录尚未启动的服务，官方 main 进一步区分已请求但仍未完成的启动。本轮使用 Orion 已有的激活、取消和清理机制。 [Codex 官方 main](https://github.com/openai/codex/blob/fe973433d0067549b7a9ac483af722466478017d/codex-rs/codex-mcp/src/connection_manager/status.rs) · [稳定版 v0.179.0](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/codex-mcp/src/connection_manager/status.rs)

- 激活前检查请求取消。最后一个等待者取消时复用现有清理路径。其他仍在等待的调用方可以继续等待同一次启动。新请求如果先于清理完成到达，会等待旧连接关闭后重新启动。
- 同一 ACP 会话取消挂起的本地 HTTP MCP 工具发现。验证挂起连接及时关闭，随后重新连接并正常调用一次工具。
- 验收预先取消、共享启动、普通启动和会话复用。记录真实入口和版本。
