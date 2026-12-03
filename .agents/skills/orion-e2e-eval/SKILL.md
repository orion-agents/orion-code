---
name: orion-e2e-eval
description: 对 Orion Code 项目执行端到端验收。用于验证 Harness 执行水位、ACP 多轮恢复、TUI 和 Terminal 的真实对话与呈现、RSI 取证和评估生命周期。
---

# Orion Code E2E 评测

从目标 worktree 根目录执行。先确认 Git SHA、Orion 版本和待测入口。源码入口需要已编译的
`dist/cli.js`，候选包可用 `--orion /absolute/path/to/bin/orion` 指定。回执逐项标注
检测的是候选二进制还是当前 worktree 源码。POSIX PTY 场景使用 Python 3，源码门禁使用本仓库的
npm 依赖。

```bash
npm ci
npm run build
node .agents/skills/orion-e2e-eval/scripts/run-e2e.mjs --mode fixture
node .agents/skills/orion-e2e-eval/scripts/run-e2e.mjs --mode live
```

- `--mode fixture` 跑 Harness T1 指标和 T2 工具回合、ACP 进程、TUI、Terminal、Goal 恢复及 RSI
  全链路。模型响应用固定测试脚本，工具、文件、PTY、持久化和进程由 Orion 实际执行。
- `--mode live` 用现有模型完成真实对话。默认读取当前 `orion.yaml` 中声明的默认模型。可用
  `--config /absolute/path/to/orion.yaml` 选配置，用 `--env-file /path/to/dotenv` 解析该模型的
  凭据引用。脚本仅在独立临时 profile 和合成项目中运行，每个对话有 75 秒时限。通过验收的回合最多记录 6 次模型请求和 8 次工具调用。
- `--mode all` 依次跑两套。可重复传入 `--surface harness|acp|tui|terminal|rsi` 缩小范围，例如
  `--mode live --surface acp` 只验证 ACP Harness。实时 RSI 会先产生可供取证的 ACP 对话。
- 默认向系统临时目录写回执。`--out` 接受一个尚未创建且父目录已存在的目录。读取
  `receipt.json` 的场景结果、来源、时长及证据。退出码 `0` 代表所选场景均通过，`1` 代表失败，
  `2` 代表部分场景因依赖、平台或凭据条件未运行。

ACP 用例验证真实读文件、重连后恢复同会话上下文、指定文件改码、`npm test` 工具通知与持久化
收据，再由宿主独立复跑测试。PTY 用例检查 CJK 输入提交、屏幕上的最终回复和落盘结果。
报告时列出每个失败或未运行的场景，并注明实际执行的模型、目标二进制与源码 SHA。

需要复判 Harness 水位、人工验证 IME，或开展 RSI 真实模型配对实验时，读取
[证据与进阶验收](references/evidence.md)。
