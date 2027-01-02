# Print 模式输出路径预检

## 问题

`orion -p --output-last-message` 的文档要求目标父目录已经存在。当前实现运行完模型和工具才尝试原子写入。父目录缺失、路径中有普通文件，或目标本身是目录时，任务可能先修改工作区，随后因交付路径无效而失败。

Orion 基线是官方 `main@dca84424b37e2092affc335459f67693f16635f3`。Codex 对标基线为官方 `main@2c3aa99b28a441c46d5ccff3deb0e794d7cef93b`，并核查了稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3`。Codex 的本地 Exec 在启动 App Server 前绑定 `--output-last-message` 目标，见 `codex-rs/exec/src/lib.rs` 中的 `BoundOutput::open`。Orion 采用提前报错的交互，并沿用现有的原子交付。

## 实施

- 在创建 Print Runtime 前检查父路径存在且为目录，并拒绝直接指定目录为输出。沿用 `output_write_failed` 和退出码 1。
- 跟随父目录的符号链接。检查目标目录项时使用 `lstat`，与最终写入使用的原子替换语义一致。
- 保留最终原子写入及错误处理，以应对运行期间的路径变动和实际写入失败。

## 验收

- 用真实 CLI 和本地 SSE Provider 复现。Provider 一旦收到测试提示就请求写入工作区的标记文件。四种无效路径均应返回一个失败结果，Provider 请求数为零，且没有工具副作用。可用目标应实际执行工具、替换旧产物并退出 0。
- 模型执行期间将目标换成目录，验证仍返回写入失败且保留该目录。
- 跑现有 Print 结构化交付、项目 E2E 与 Jest 回归。

## 保留非普通文件的输出路径

原草稿允许将已有符号链接或命名管道原子替换成普通文件。启动回合前要求目标为新路径或已有普通文件，沿用 `output_write_failed`。保留父目录符号链接的用法。交付前复查路径类型，避免覆盖运行期间已经出现的非普通文件。

验收使用真实 Print JSONL 与本地 fixture Provider。静态符号链接和命名管道须原样保留，模型请求数为零。运行期间新增目标符号链接时须报错并保留链接。普通文件覆盖、新文件和链接父目录继续通过。Codex 稳定版在启动前绑定输出并写入已绑定的文件句柄。Orion 的现有交付使用原子替换，检查覆盖两个可见时点。 [Codex 稳定版输出](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/exec-server/src/no_follow/mod.rs#L34-L88)
