# 在执行前验证流式工具调用 ID

## 问题

在官方 Orion `main@d1b05eba5f2ddc095706b29988b44a2975d89948` 的真实 Print CLI 中，脚本 Provider 用同一个 ID 提出两次写入，两个文件都被写入，后续请求才发现调用与结果无法配对。CLI 把该回合报告为取消，续跑时模型也没有收到本轮已显示的回复。Orion 的请求序列化已经要求每组调用的 ID 存在且唯一，流式收集器应在把调用交给 Runtime 前使用相同约束。

Codex 官方 `main@47deeeb15bb134bf1394be4a2964a23a5581622f` 与稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 在嵌套工具证据中判定重复 ID 无法可靠绑定。该实现用于记录层，Orion 在流式 Provider 边界应用同样的身份完整性原则。 [Codex 主线](https://github.com/openai/codex/blob/47deeeb15bb134bf1394be4a2964a23a5581622f/codex-rs/core/src/tools/executed_tool_calls.rs#L900-L907) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/tools/executed_tool_calls.rs#L900-L907)

## 方案与验收

由现有流式批次校验处理重复 ID 和空 ID，并使用已有的 Provider 重试与不完整回复路径。重新采样得到可配对的批次后正常执行。重复 ID 持续出现时，保留已显示文本，禁止存入无法配对的工具消息。模型决定正常回合何时完成。

- 用旧版和候选执行相同的 Print JSONL 对照。持续重复 ID 时，候选应提交 `provider_stream_incomplete`，没有工具开始事件及文件写入。恢复会话后 Provider 应收到一次已显示的文本。
- 用脚本 Provider 验证第二次生成改用有效 ID 时只执行有效批次，两个工具结果按各自 ID 返回。正常批次直接完成，保留既有快照合并和取消行为。
- 运行已有的流收集、Runtime 和项目 Harness/ACP 验收。与开放草稿 #447–#450 核对源代码合并情况。固定两个仓库的官方基线、测试入口、提交和终态。

## 同一流式位置的身份变化

官方主线和 #451 上一提交会使用同一 `index` 拼接参数，即使后续片段提供了不同的调用 ID。用真实 Print CLI 和本地 Provider 重现，两版都执行了这次跨 ID 拼接的写入，并把工具结果记到后一个 ID。Codex 官方 `main@03236f1db794b3780121c3ac5701f697858fb5c5` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 在 Responses SSE 接收带身份的完整输出项。Orion 的流式收集器先固定该位置上第一次收到的 Provider ID，再用已验证的批次交付工具。 [Codex 主线](https://github.com/openai/codex/blob/03236f1db794b3780121c3ac5701f697858fb5c5/codex-rs/codex-api/src/sse/responses.rs#L431-L437) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/codex-api/src/sse/responses.rs#L415-L420)

同一位置出现两个不同的明确 ID 时，使用已有的不完整流重试与持久化路径。首个 ID 晚到、后续片段省略 ID、稳定 ID 的参数片段和最后的完整快照正常合并。用 Print JSONL 对照持续变化、重试纠正和正常分片，验证工具调用、写入、结果配对和恢复。继续覆盖滤除工具提议的输出上限与内容过滤结束状态。
