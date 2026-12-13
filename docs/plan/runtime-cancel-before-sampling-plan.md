# 模型请求准备阶段的取消与恢复

## 问题和选择依据

Orion 主分支 `3386f2ef6128ae1a124593d881245d997417b8f3` 在请求准备和 StepSnapshot 绑定时会等待工具注册、配置或快照持久化。取消在等待期间到达时，能力工厂可拒绝 Promise，异常会跳过正常的 Query 结束事件。Thread 只能用未完成回合恢复路径收尾，缺少这次取消对应的 TurnCommit。绑定如果正常返回，Query 也没有在采样前再次检查取消。

优先处理这个边界，因为它关系到真实用户取消后的会话连续性，并影响跨客户端的终态与恢复。Codex 稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 将取消令牌贯穿 StepContext 准备与采样，等待被取消后由回合生命周期统一收尾。[Codex 参考实现](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/session/turn.rs#L619-L676)

## 实现与验收

1. 让能力准备、压缩之后的能力重新准备、最终请求绑定使用同一取消语义。等待返回后检查取消。等待因取消失败时，回到 Query 的既有终态路径，使 Agent Loop 提交正确的持久化回执。普通准备、绑定错误仍按原路径处理。
2. 用可控的等待点复现取消，包括异步准备抛错、绑定抛错与绑定正常返回。确认没有调用模型，用户取消得到 `cancelled`，Goal 的超时边界仍按既有预算语义处理。
3. 通过真实 ACP 进程在能力准备边界取消回合。核对 Provider 请求数、ACP stopReason、持久化 TurnCommit 和后续回合。运行 Runtime、Query 和 ACP 相关回归。

## 验证结果

在相同的临时项目、ACP 初始化参数和脚本 Provider 下，分别运行主分支和候选二进制。同步点暂停在生产能力工厂的 `prepare` 入口，发送标准 `session/cancel`，待取消信号传到能力工厂后释放同步点。

| 观测点 | 主分支 | 修复版 |
| --- | --- | --- |
| ACP 返回 | `cancelled` | `cancelled` |
| 取消的回合实际发起的模型请求 | 0 | 0 |
| Thread 日志 | 恢复路径写入 `turn.interrupted`，缺少 `turn.committed` | `turn.committed` 和 `turn.interrupted` 各一条，顺序正确 |
| 同一会话的下一轮 | 正常完成 | 正常完成 |

三个取消时序断言在主分支均失败。修复版构建成功，7 个聚焦套件全部通过，共 121 项，涵盖 Goal 超时、普通绑定失败、ACP、Thread 持久化和后续回合。Codex 本轮用于源码机制对照。
