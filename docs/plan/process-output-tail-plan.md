# Shell 命令保留超限输出的尾部

Orion 官方基线为 `0.5.5 main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`。Codex 官方 `main@24f51576fa4688bab21f76907023ba7c80316e97` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的交互执行保留有界的开头和尾部，回归测试验证大量输出后还能读取末尾标记。 [Codex 官方测试](https://github.com/openai/codex/blob/24f51576fa4688bab21f76907023ba7c80316e97/codex-rs/core/tests/suite/unified_exec.rs#L3288-L3394)

Orion 的交互工具填满每次读取的 `maxOutput` 缓冲区后会丢弃后续文本。编译器或测试工具先输出大量日志、最后才写错误时，模型可能收到较早的日志和退出码，却看不到导致失败的末尾内容。

在交互进程的单次读取缓冲区内保存开头和最新尾部，截断时加可见省略标记。回执包括标记在内受原字节上限约束，UTF-8 边界完整。每次读取后重置缓冲区。

用真实 Print JSONL 和本地脚本 Provider 完成对照。先获取运行中句柄，再让子进程输出超过上限的 Unicode 日志，最后向 stderr 写失败标记并退出 7。检查同一进程的读回执、总字节数、文本边界及退出码。使用相同输入运行基线和候选。

同场景对照在 macOS 与 Node 22.22.3 运行。主分支回执包含退出码 7、截断标记元数据和进程句柄，但模型缺少 stderr 尾部错误。候选在同一 1,024 字节上限内把开头、可见省略标记和尾部错误送入模型，保留 UTF-8 和退出状态。相关进程测试还验证下一次读取只交付当次新增内容。

## 一次性命令

从同一 Orion 官方 main 重现一次性 `exec_command` 的问题。该路径分别收集 stdout 和 stderr，字节上限填满后提前丢弃尾部。部分测试框架把失败摘要写入 stdout，模型即使知道退出码也看不到断言结果。Codex 当前主线与稳定版的执行结果均基于有界的首尾缓冲区，再应用模型输出预算。[Codex 主线输出处理](https://github.com/openai/codex/blob/92892fd465cc99adbcd66cc041e9d801e4af9fad/codex-rs/core/src/unified_exec/output.rs#L1-L60) · [Codex 0.177.4](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/unified_exec/output.rs#L1-L60)

提取交互缓冲区的首尾收集逻辑，供普通命令的两个流使用。在命令失败时按现有分配规则合并 stdout 与 stderr，单流及合并输出受原字节预算控制。

通过真实 Print CLI、受控 Provider 和本地子进程，对照显式 1,024 字节与默认预算。失败进程在超长 Unicode stdout 后写入断言摘要，在 stderr 留下独立说明并以状态 7 退出。验收检查模型收到的两个流、首尾内容、省略标记、UTF-8、序列化预算及退出码。重跑交互式进程与失败输出回归。
