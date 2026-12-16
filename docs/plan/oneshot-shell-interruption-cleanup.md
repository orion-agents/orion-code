# Runtime 计划｜一次性 Shell 命令中断后的进程清理

官方基线为 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。一次性 `exec_command` 在超时或取消时向 POSIX 进程组发 TERM，并安排后续强制清理。主进程先退出且子进程不使用宿主的输出管道时，`close` 会立即返回结果并清除计时器。进程组中尚存的子进程可能继续写入工作区。

Codex 取消一次性命令时，即使主进程提前退出，仍清理其进程组中的剩余成员。已核对 [官方 main](https://github.com/openai/codex/blob/0570cbe8a4eb021e6e155c6593b8c57063225605/codex-rs/core/src/exec.rs#L1006-L1050) 与 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/core/src/exec.rs#L1006-L1050)。

## 实现和验收

- POSIX 一次性命令已进入超时或取消流程时，在返回中断回执前完成剩余进程组清理。沿用现有 TERM 宽限期、输出和回执语义。Windows 和正常结束路径沿用原处理。
- 用同一个本地终端程序、fixture Provider 和真实 Print CLI 对照。分别让工具超时和发送 SIGINT。主进程退出后，确认两个候选场景均无延迟写入，回执准确，且只调用一次工具。
- 复验正常退出码、失败输出、交互进程取消，以及项目级 Harness / ACP。运行构建和全量回归。
