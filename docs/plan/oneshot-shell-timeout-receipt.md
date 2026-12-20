# Runtime 计划｜一次性命令的超时回执

官方基线为 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。Print JSONL 现有的 `tool.finished` 可报告实际退出码。一次性 Shell 真正超时却只显示通用失败，消费者需要解析错误文案才能判断是否应重试。进程主动退出 124 时，退出码本身也无法证明 Orion 的计时器触发。

Codex 在一次性命令捕获结果中显式记录超时状态。对照 [官方 main](https://github.com/openai/codex/blob/5c2e0dcd195b29870d45c3ef07f22c0b355fd3bd/codex-rs/core/src/exec.rs#L826-L835) 和 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/core/src/exec.rs#L827-L836)。

## 方案与验收

- 一次性 `exec_command` 的本地超时计时器触发时，在持久工具回执记录 `timedOut: true`。Print 从已验证的执行失败回执投影该字段，不合成退出码。
- 用真实 Print JSONL 和本地 Provider 对照四个场景。成功退出 0、普通失败 7、主动退出 124 均只报告真实退出码。计时器超时报 `timedOut: true` 且无退出码，回合正常读取工具失败并继续。
- 复验构建、全量回归及项目级 Harness、Goal 恢复与 ACP 端到端场景。
