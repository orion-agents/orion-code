# 向 ACP 客户端提供回合恢复状态

官方 Orion `main@dca84424b37e2092affc335459f67693f16635f3` 会将停止决策写入会话。Print JSONL 会公开 `reasonCode` 和 `resumable`。ACP 在输出上限和错误响应中只公开原因，客户端要自行猜测是否可以在同一会话继续，还可能让用户重跑已执行的工具。

Codex 稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 的 App Server 协议定义了结构化 `TurnError`。官方主线 `8988ceb862ebc00965dadb2fda119d478f9fdfcb` 也通过 Python SDK 把错误分类交给调用方。Orion 复用自己已经持久化的回合决策，为 ACP 客户端补齐恢复信息。

## 实施和验收

- 已有提交决策时，在 ACP 停止结果的 `_meta.orion` 或 JSON-RPC 回合错误的 `error.data` 中投影 `reasonCode` 和 `resumable`。两种入口使用同一恢复判定。正常完成、取消、没有回合决策的基础设施错误沿用原协议。
- 用真实 ACP 进程及回环 Provider 对照。以同一任务先执行一次实际工具，再产生流中断。重启 ACP 进程并加载原会话，服务端能读取之前的工具结果，宿主确认工具没有重复执行。保留已有输出上限、拒绝及取消回归。
- 构建并运行全量 Jest 和项目端到端。保持当前 v0.5.9。
