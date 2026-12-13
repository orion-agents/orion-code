# 统一 Print 模式的信号取消与恢复

## 优先级与基线

Orion `main@3386f2ef6128ae1a124593d881245d997417b8f3` 的 Print Runtime 只在 JSONL、严格退出或结构化交付模式监听取消信号。默认文本和普通 JSON 的进程可能被系统直接结束，跳过 Runtime 的回合提交和资源收尾。输出格式决定了中断能否落盘，影响依赖 `orion -p` 的 CI 和脚本。#429 在独立代码路径处理模型请求准备阶段的取消，本轮聚焦 Print 入口。

Codex 稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 的非交互入口收到系统取消后，通过运行时的 `turn/interrupt` 处理当前回合，再消费终态。[Codex exec 的信号接入](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/exec/src/lib.rs#L1372-L1388) · [回合中断处理](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/exec/src/lib.rs#L1558-L1586)

## 实施及验收

1. 先用真实 Print 子进程和可控 Provider 保持活动请求，分别向文本与普通 JSON 发送信号，检查进程退出方式和恢复前的 Thread 日志。
2. 将现有 Print 的 Runtime 取消处理用于所有输出格式。保留普通格式的 Shell 状态码以及严格模式的结果契约，取消后等待 Runtime 持久化和清理。
3. 验证普通文本与 JSON 对 SIGINT 和 SIGTERM 均能提交一次取消回执，固定 Provider 只执行一次请求，随后能恢复同一会话。运行现有 JSONL、严格退出和交付回归。

## 对照结果

测试启动真实 `orion -p` 子进程，在本地脚本 Provider 收到第一条模型请求并保持等待时，向 Print 进程送信号。主分支和候选使用相同的工作区结构与独立临时 profile。

| 输出格式与信号 | 主分支 | 修复版 |
| --- | --- | --- |
| 文本或 JSON，SIGINT | 被信号终止，未写取消回执 | 正常退出，状态码 130 |
| 文本或 JSON，SIGTERM | 被信号终止，未写取消回执 | 正常退出，状态码 143 |

修复版的四种组合均收到且仅收到一条取消前的 Provider 请求。进程退出前均保存一条 `turn.committed` 和一条 `turn.interrupted`，再启动的进程通过 `--resume` 在同一会话完成下一轮。普通 JSON 输出仍能解析。已有 JSONL 取消用例通过。

## v0.5.5 基线补验

在发布后的 `main@21f4ca204f567d410b640b352630bc9fd93c4265` 上继续审阅本次修复。补验用真实 `exec_command` 创建可交互子进程，再让 Provider 等待，向 Print 进程发送信号。对照从 npm 安装的 v0.5.5 和合入最新主分支的 PR 候选，核对退出码、取消回执、子进程是否退出，以及恢复后旧进程句柄是否明确过期。这个场景覆盖真实工具留在运行态时的资源回收。

已发布的 v0.5.5 在默认文本收到 SIGINT、普通 JSON 收到 SIGTERM 后均留下仍在运行的工具子进程。候选版退出时两种场景的工具 PID 均已回收，分别返回 130 和 143，并保留对应取消回执。通过 `--resume` 继续会话时，原工具句柄明确返回已过期。以编译产物执行的五组回归共 59 项通过，另有一项可选 pytest fixture 跳过。
