# 断流重试保留同一条回复

Orion 官方基线 `d1b05eba5f2ddc095706b29988b44a2975d89948`。目前 Chat Completions 在断流后重发原请求，Provider 可能从头生成一段不同的答案。Runtime 使用尾部重叠拼接两次输出，可能把互不一致的内容作为一个成功答复保存。Codex 的 Responses 重试按采样尝试管理事件和错误。对照官方 `main@6b5312b8cd19a173a6f71934ff5086ce015c3f94` 与稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e`。[Codex 主线重试](https://github.com/openai/codex/blob/6b5312b8cd19a173a6f71934ff5086ce015c3f94/codex-rs/core/src/session/turn.rs#L2510-L2536) · [Codex 稳定版重试](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L2420-L2447)

同一请求重试时，从首字符对照已经展示的正文。完全复现前缀则只发布新增内容。出现分歧时保留原回复，以 `provider_stream_incomplete` 记录断流结果，忽略分歧尝试的工具提议。Provider 显式发送 `content_filter` 时保留该停止原因。首个可见分片之前的重试和用量统计沿用现有行为。

通过真实 Print JSONL 与本地脚本 HTTP Provider 对照。等待实际可见分片后发送 TCP reset，再分别返回相同前缀和不同答案。检查退出码、显示内容、唯一回合提交、后续提示收到的持久化内容，以及分歧结果中的文件写入提议未执行。

官方主线的独立 Print 探针复现三次模型请求、一次工具执行和错误的完成状态。重连提示找不到单独保存的原始片段，因为 Runtime 已将它与新答案拼接。
