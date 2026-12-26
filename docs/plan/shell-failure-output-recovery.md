# 保留被压缩的测试失败日志

Orion 官方 main `ea930fb51ced9445b8d4360b75eeff986a92987c` 的 Print CLI 在非交互测试退出 7 后保留了状态码。7.3 KB 的 stderr 低于 shell 工件阈值，却高于下一条模型请求允许的单项工具结果大小。唯一诊断落在日志中段，下一条请求只收到首尾预览，且没有可读工件。上一轮的短输出实验需要单独复核。

Codex 稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 的 `ExecCommandToolOutput` 在正文之前记录退出码，并显式计算截断与序列化预算。本轮取其保留退出状态与说明截断的做法，复用 Orion 已有的逐流工件与会话读取工具。 [Codex 源码](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/tools/context.rs)

在一次性 shell 命令退出非零时，按序列化后的失败预览大小提前判断两条流是否可能在模型侧继续截断，为结果信封预留空间。按 stdout 和 stderr 保留原始证据，读取通过已落盘的会话收据和 `read_tool_output`。沿用存储上限与脱敏。小失败保持内联，现有成功日志、超时与取消策略继续由原有截断处理。

- 在官方 main 复现诊断不可见且缺少工件，记录真实退出 7 和宿主执行次数。
- 候选以相同 JSONL CLI、工作区和受控 Provider 重跑。在 4 KiB 单项结果预算与 2 KiB 会话恢复预算下使用同一个进程的工件读到诊断，宿主只执行一次。
- 小输出仍内联且无需工件。验证实际工件字节、脱敏、现有边界与相关 Harness 和 ACP 流程。真实模型结果单独记录。版本号沿用主线。
