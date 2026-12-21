# 保留失败命令合并预览中被裁掉的输出

Orion 官方基线为 `ef27eaa262bf83e279a2d96831e94a85f6ec4fd9`（v0.5.8）。一次性命令失败时，stdout 和 stderr 共用预览预算。工具此前仅按各流的独立缓冲区判断是否写证据，因此两条中等大小的流可能在合并时丢掉中段，而且缺少可读引用。

Codex 用同一套保留与展示逻辑记录被省略的字节。对照 [官方 main](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/unified_exec/output.rs) 与 [稳定版 0.179.0](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/core/src/unified_exec/output.rs)。

- 复用失败预览按输出流分配的预算，保留被该预览裁掉的流。沿用现有证据存储、脱敏、会话绑定、保留限制和退出状态。
- 从实际 ACP 子进程执行一次失败命令。stdout 与 stderr 各自小于工具预算，验证合并后丢失的中间行能通过同一会话的 `read_tool_output` 读回。跨会话读取仍被拒绝。宿主独立计数，断言命令只执行一次。
- 验证只有一侧被裁掉时只保存该侧，两侧均完整且低于现有阈值时不产生证据。运行构建、lint、聚焦及全量回归。
