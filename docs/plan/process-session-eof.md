# 交互进程的标准输入结束信号

[#410](https://github.com/orion-agents/orion-code/issues/410) 的交互进程支持复用句柄、读取输出和追加输入。官方 Orion `main@d1b05eba5f2ddc095706b29988b44a2975d89948` 的真实 Print CLI 启动一个 `sort`，向同一进程发送两行输入。工具两次都确认入队，进程持续等待 EOF，模型没有收到排序结果或退出状态。

Codex 官方 `main@45b87b451a4770c15f586c16b14eadedf3765913` 与稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的统一执行测试向保留的终端进程发送 EOF，并验证读取到真实退出码。Orion 的交互进程使用管道。`process_session` 的 `write` 增加可选布尔参数 `eof`，通过 Node 的 `end` 提交最后的输入并关闭写端。只需发送 EOF 时，可传 `input: ''`。默认写入仍保留 stdin，现有句柄权限、取消、等待和输出读取逻辑继续作用于这次写入。 [Codex 主线](https://github.com/openai/codex/blob/45b87b451a4770c15f586c16b14eadedf3765913/codex-rs/core/tests/suite/unified_exec.rs#L2589-L2600) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/tests/suite/unified_exec.rs#L2589-L2600) · [Node Writable](https://nodejs.org/api/stream.html#writableendchunk-encoding-callback)

用真实 Print JSONL 和受控 HTTP Provider 对测同一个 `sort` 进程，核对模型收到的工具参数、排序后的完整输出、实际退出码和句柄数量。回归覆盖空字符串发送 EOF、携带最后一段内容发送 EOF、默认写入后仍可追加、参数误用及原有一次性命令和进程取消。组合现有草稿检查冲突，保持版本号 `0.5.5`。
