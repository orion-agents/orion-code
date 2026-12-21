# 保留工具输出分页的续读位置

官方 Orion 基线 `ef27eaa262bf83e279a2d96831e94a85f6ec4fd9`（v0.5.8）。默认模型工具回执上限为 4 KiB，`read_tool_output` 默认整页也为 4 KiB。算入 JSON 包装或转义后，通用工具回执裁剪会去掉偏移元数据，并将输出改成头尾摘录。Agent 无法继续读缺失的中间字节。

Codex 的 [官方 main](https://github.com/openai/codex/blob/ad29dc197acc3e38c27f01969b6826214825e188/codex-rs/core/src/unified_exec/output.rs) 和 [稳定版 0.179.0](https://github.com/openai/codex/blob/def35dcf1e9d26e96d542cbe87d9db15d088cb6b/codex-rs/core/src/unified_exec/output.rs) 区分捕获与展示，单独记录省略的输出。Orion 已有可续读的字节分页 API，本轮保留该接口在模型预算下的连续性。

- 成功分页超过模型回执预算时，按序返回能装入 JSON 回执的 UTF-8 前缀，并用实际交付字节数计算下一偏移。保留所属工具调用、artifact ID、总长度与脱敏状态。
- 同一个 ACP 工具对话从偏移 0 开始，连续读取含中文、emoji 和 JSON 转义字符的命令日志。原始和候选入口都只执行命令一次。候选每页 JSON 不超过预算，按偏移拼接后与留存内容逐字节一致，最后一页没有续读偏移。
- 通过小页、显式大页、剩余预算收紧和普通工具回执回归，沿用当前会话授权及回执预算。
