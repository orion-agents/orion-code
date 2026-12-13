# 验收交互进程延迟输出

基线为 Orion 官方 `main@6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`（0.5.5）。此前同一 CLI 测试在基线和候选上都曾收到有效的 `running` 句柄与空输出，却因为首条回执没有 `READY` 而失败。Shell 启动和模型拿到第一条回执之间没有固定先后。此轮覆盖 [#410](https://github.com/orion-agents/orion-code/issues/410) 已实现的进程契约。

Codex 官方 `main@ef5c0178b76343c8727a907f4ea56066b95fc2a7` 的端到端测试明确断言首次结果有句柄、输出为空，随后轮询取得 `ready`。稳定参考版本为 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e`。 [Codex 官方用例](https://github.com/openai/codex/blob/ef5c0178b76343c8727a907f4ea56066b95fc2a7/codex-rs/core/tests/suite/unified_exec.rs#L3461-L3476)

在现有 Print JSONL 和结构化报告验收内，用临时工作区握手让子进程在首个回执之后才输出 `READY`。受控 Provider 保留原句柄，在有界次数内轮询收集分段输出，再发送一次 `ping` 并读到一次 `GOT:ping` 与真实退出码。JSONL 用例仍验证模型可见大输出压缩后的句柄，结构化用例仍验证最终 Schema 和文件。运行时及其工具权限保持现有契约。

在 Node 22.22.3 上对照同一个由官方基线构建的 `bin/orion`。复现版只控制 `READY` 的出现时机，JSONL 用例因首次输出为空失败，结构化交付错误地报告 `invalid_final_json`。加入轮询后，两者均通过。受控 Provider 仍验证同一进程句柄、输出压缩、一次输入响应、退出码与最终落盘报告。
