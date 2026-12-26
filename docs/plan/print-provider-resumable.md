# Print JSONL 正确报告 Provider 失败后的会话恢复

官方 main `ea930fb51ced9445b8d4360b75eeff986a92987c` 上，真实 Print CLI 运行一次命令并记录退出码 7。Provider 随后返回 `length`，JSONL 以 `provider_output_limit` 和退出码 1 结束，同时报告 `resumable: false`。带相同会话 ID 重新启动可以读回原工具收据和诊断，宿主只记录一次命令执行。

Codex 稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 通过 `thread.started` 提供恢复身份，并以独立的失败事件报告回合结果。Orion 已有两项运行时状态供 Print 投影。`status` 表示回合结果，`disposition` 表示会话接下来可以做什么。 [Codex 非交互事件](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/exec/src/exec_events.rs)

Print 在未提供显式 `resumable` 时采用运行时的 `resume_allowed`，并保留现有对暂停回合的兼容行为。Provider 的失败终态和退出码沿用已有约定。用户或调用者通过已有的会话 ID 决定何时继续。

- 在正式 CLI 的既有 JSONL 测试中，让 `exec_command` 退出 7，随后让 Provider 返回 `length`。主线断言失败，修复后保留失败、退出码 1 和正确的恢复标记。
- 用 `--resume` 重启，模型收到原工具收据，宿主只记录一次命令执行。既有完成终态、取消、流式错误和输出交付测试覆盖回归。
- 沿用已有的 #488 检查中等日志是否有工件。本次可独立修复 Print 恢复元数据并在主线上验证长日志。
