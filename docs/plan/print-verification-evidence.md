# Print JSONL 公开可核验的测试状态

在 Orion 官方 main `35895f0cee950eec6b05c49c2046e8e44e14ec7b`，`npm test | tail -5` 的 shell 退出码可以为 0，即使测试失败。Runtime 记录 `verification.status: unverified`，ACP、TUI 与模型可见证据已区分该场景。Print JSONL 的 `tool.finished` 缺少该状态，自动化调用方只读 shell 退出码时会丢失验证语义。

Codex `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 的 Exec 事件各自保存命令终态和退出码。Orion 复用现有验证状态投影，在已校验的 `exec_command` 执行收据上按需输出 `tool.finished.verification`，字段限 `kind`、`status`、`reason`。保留最终回复、请求退出码和已批准命令的执行行为。 [Codex Exec 协议](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/exec/src/exec_events.rs)

- 真实 Print CLI 对照直接测试退出 0、直接测试退出非零、失败被管道掩盖后 shell 退出 0 这三种情况。调用方分别观察到 `passed`、`failed`、`unverified`。
- Provider 即使给出错误的成功叙述，JSONL 仍保留工具事实和现有请求终态。验证理由不包含重试命令、工作目录或任意提示文本。
- 运行已有超时、进程及输出交付回归和项目 E2E，检查其他 JSONL 事件与版本号。

## 与进程输出回执并行开发

官方 Orion main 基线为 `dca84424b37e2092affc335459f67693f16635f3`。本次复查使用 Codex 官方 main `cfbdbdcc4a6308425c91e70d30fca332f1bdd530` 和上述稳定版。[Codex 进程管理源码](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/unified_exec/process_manager.rs)

Print 从同一份校验过的回执投影测试状态和进程状态。测试状态在事件出口独立写入，进程状态沿已有规则投影。验收以两个分支任意顺序合入后的相同树为准，并通过真实 Print CLI 复测测试状态、命令超时和输出不完整。
