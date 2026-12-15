# 保留 Provider 最终消息中的完整回复

官方 Orion `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1` 读取 Chat Completions 响应时，在收到任意文本增量之后便忽略后续 `message.content`。部分兼容 Provider 先发流式前缀，最后发完整消息。此时 Print 可能成功交付截断文本，也可能因 JSON 不完整无法交付。会话恢复会继承同一份截断输出。

在共享的响应收集器里合并最终消息。如果快照完整覆盖已收到的文本，则只发送新增后缀。相同快照产生零增量，冲突快照继续保持已展示的文本。保留已有重试、生命周期、权限和工具处理行为。

现有草稿 #435 已经调整同一响应收集循环以处理网络断流。本轮在独立的官方 main 工作树复现并验证后，将改动放入 #435 的原分支，联测最终快照和断流恢复。 [草稿 PR #435](https://github.com/orion-agents/orion-code/pull/435)

## 验收

- 同一个脚本 Provider 先发半段 JSON，再在最终帧发完整的 `message.content`。用两份编译版本跑真实 Print CLI，验证 JSONL 文本增量、唯一完成记录和 `--output-schema`、`-o` 一致。恢复同一会话时，下一次模型请求包含且只包含一份完整历史回复。
- 单测覆盖快照独立到达、同帧带增量、与当前文本相同以及冲突的情况。验证新增文本只发布一次。
- 在 #435 的真实 Print 断流夹具中，先发前缀，再发带明确停止原因的完整快照，收到后缀后主动断开本地连接。预期最终回复仍完整，运行仅发一次 Provider 请求。复跑已有断流恢复和结构化交付场景。

Codex 官方主线 `2cf1fa1e9ed5bbb516d47a21a4c22dd4b23111aa` 及稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 都将文本增量与最终输出项交给运行时分别处理。Orion 此处使用现有 Chat Completions 协议字段。 [Codex 主线事件解析](https://github.com/openai/codex/blob/2cf1fa1e9ed5bbb516d47a21a4c22dd4b23111aa/codex-rs/codex-api/src/sse/responses.rs#L423-L434)
