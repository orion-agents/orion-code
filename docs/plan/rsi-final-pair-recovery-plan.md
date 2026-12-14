# 恢复 RSI 最后一组中断评估

官方 Orion `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1` 在恢复评估时会在内存中将已退出进程持有的配对标为 `indeterminate`。如果最后一组已经领取，后续循环会跳过已有配对，内存修复没有写入 `comparison.json`。最终检查继续读到旧的 `running`，用户收到 `already running`，这一轮无法结束。

在原有文件锁内回收失效的配对所有者。跳过已有配对时写回已恢复状态，保留已经记录的评估结果和 A/B 顺序。原有活进程互斥与评判规则继续适用。最后一组缺证据时可结算为 `inconclusive`，且没有重复模型调用。

完整 CLI 回归在发送 SIGINT 时还复现了 `ENOTEMPTY`，取消未能写入回执。Node 的子进程错误回调可能先于 `close`，此时评估进程已经开始删除仍在使用的临时目录。将结果读取和临时目录清理延迟到 Worker 的 `close`。在单测中让错误回调先触发，检查关闭前临时目录仍存在，并用真实 CLI 验证取消退出码和续跑回执。

用真实 `orion rsi run` 和脚本 Provider 到达最后一组，保留第一侧回执，强制结束执行进程后用 `orion rsi resume` 恢复。对照官方基线退出失败和候选完成，核查已结束配对的回执、最后一组未完成标记、零新增 Provider 请求和再次恢复幂等。回归覆盖旧用例中的活进程、取消、采纳与回滚。改动限定于现有 RSI 评估的恢复语义。

Codex 主线 `8b7448bd1489ccff187abb4d59a35809f9fd020d` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 提供中断回合恢复的相关参考。此处对照的是恢复时保留已持久化证据的原则，RSI 的配对评判沿用 Orion 现有规则。 [Codex 主线恢复入口](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/core/src/session/daemon_recovery.rs)
