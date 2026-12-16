# 保留断连前已结束的工具调用批次

官方 Orion `main@18654ab6c596d36d81297a5ac31484ffddfcfca3` 已能接收只缺尾部用量的文本、输出上限和内容过滤结果，也会拒绝显式空 ID、重复 ID 或不同分片间的 ID 冲突。收到 `tool_calls` 结束帧后若 TCP reset，当前代码依旧重新采样，原始批次无法交给 Runtime。用真实 Print CLI 和脚本 HTTP Provider 复验这个故障，区分重新采样与携带实际工具结果的后续请求。

Codex 官方 `main@58c431d48970ad6c3cbfba8098be01933634bbf7` 及稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 接收 Responses SSE 的完成事件后结束流读取。Orion 使用 Chat Completions 的 `tool_calls` 结束原因，在实际响应体异常关闭时继续使用现有批次校验。 [Codex 主线](https://github.com/openai/codex/blob/58c431d48970ad6c3cbfba8098be01933634bbf7/codex-rs/codex-api/src/sse/responses.rs#L714-L721) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L695-L703) · [Chat Completions 流式事件](https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events)

只有已收到明确工具结束帧且没有相互矛盾的结束标志时，才保留断连前的候选批次。批次要包含工具，Provider 需已给出可唯一配对的 ID、非空的工具名称和完整 JSON 对象。交给现有 Runtime 执行并按原权限处理。无结束帧、用户取消、显式 Provider 错误或歧义重放沿用对应处理路径。缺失字段与损坏参数沿用不完整流路径。

用真实 Print JSONL 对照官方主线和候选。完整批次在 TCP reset 后只执行一次写入，模型的第二个请求应携带实际工具结果，终态为完成。缺少 ID、空参数与截断参数的控制组应返回不完整流，工具操作和文件写入为零。复跑其他流式结束、取消、Provider 重试和项目 Harness/Goal/ACP 验收，保持版本 `0.5.5`。
