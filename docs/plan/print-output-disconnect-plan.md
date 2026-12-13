# Print 输出管道断开时的回合收尾

## 问题与范围

自动化消费者可能在任务运行中关闭输出，例如只读取首条事件或取消订阅。Print 进程在下一次写入时可能收到 `EPIPE`。如果 Node 以未处理的流错误退出，正在运行的工具和回合无法经过 Runtime 的中断与持久化流程。

基线为 Orion Code `0.5.5@b93c5d5674c60535c84c8cc662a83a325384123e`。Codex CLI 稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 把 exec 输出交给独立的写入层，并在显式中断时协调会话收尾。Orion 沿用自己的取消路径，在 Print 的进程入口处理输出失败。[Codex exec 输出源码](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/exec/src/event_processor.rs) · [Codex exec 中断源码](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/exec/src/lib.rs#L1558-L1586)

## 实现与验收

- Print 从启动到最后一次输出负责 stdout 和 stderr 的写入错误。发现传输故障后中断运行中的回合，按现有 Runtime 流程持久化并回收进程。以非零退出码向调用方报告输出未送达，标准错误仍可写时保留简短诊断。
- 在临时工作区启动真实 Print 进程，由受控 OpenAI 兼容 Provider 发起长驻 Shell，再发送流式回复。提前关闭 stdout，覆盖文本和 JSONL。对测同一二进制入口、同一 Provider 脚本和同一测试数据。
- 核对进程正常带退出码结束、工具子进程已经退出、该回合只写一次 `turn.committed` 与 `turn.interrupted`，恢复同一会话时旧工具句柄不可用。原有成功输出、结构化交付及 SIGINT/SIGTERM 用例继续通过。

## 本机对照结果

环境为 macOS、Node 22.22.3、真实 `bin/orion` 子进程、临时工作区以及同一个本地脚本 Provider。两版均实际启动一个等待输入的工具进程。主分支在文本与 JSONL 两个场景都报未处理流错误，工具进程仍存在，`turn.committed` 与 `turn.interrupted` 各为 0。候选在两个场景均以代码 1 退出，退出前回收工具，两条持久化记录各出现一次且对应同一回合，下一次恢复成功并确认旧句柄已过期。普通 JSON 的最终输出交付失败时，已完成的回合仍然持久化为 `completed`。

本轮核对了 Codex 稳定版源码。断管对照使用 Orion 最新主分支和候选，未运行 Codex 二进制或商业模型。
