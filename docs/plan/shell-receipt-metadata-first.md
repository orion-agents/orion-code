# 在 shell 预览之前显示恢复工件和退出状态

从官方 Orion main `ea930fb51ced9445b8d4360b75eeff986a92987c` 的实际 Print CLI 复现。Provider 首轮触及输出上限，随后同一会话恢复。模型获得长日志预览、通用工件 ID 和分流 stderr 工件 ID，偶尔选错。记录实际编译版本、工具参数、收据及最终精确诊断。

Codex 稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 的 shell 回执先显示退出码及继续读取的进程 ID，再显示受限预览。Orion 保持结构化工具回执，将有分流输出证据的 `exec_command` 模型回执元数据放在正文前。沿用现有字段、预览大小和会话授权，持久化工具收据继续由原序列化路径生成。 [Codex shell 回执](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/tools/context.rs)

- 定向覆盖压缩与未压缩的模型回执，断言退出码和工件指针出现在预览之前，工具结果保持原结构和字节预算。
- 用真实 Print CLI 跨进程恢复，核对工件 ID、原始命令执行次数、真实模型回复及失败对照。重新运行受控 Provider 和真实模型的小样本。
- 本次改动独立于 #488 的工件保存阈值和 #489 的恢复状态。组合检查覆盖既有依赖审计。
