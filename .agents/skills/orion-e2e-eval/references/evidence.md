# 证据与进阶验收

## Harness 水位

| 证据 | 从哪里读 | 可据此判断 |
| --- | --- | --- |
| T1 结构门禁 | `harness-structural.json` 的 `comparison`、逐项实际值与门槛 | 固定语料上的预算、组装开销、工具与完成机制 |
| T2 对话和运行时 | `harness-conversation.json`、ACP Jest 收据、PTY 与 RSI 日志 | 实际进程、文件操作、错误终态、恢复与工具执行是否符合预期 |
| 真实模型小样本 | `receipt.json` 中的 `live-*` 场景 | 指定模型在本次合成任务中的工具调用、终态、完成证据与延迟记录 |
| 正式 T3 | 已审定的标注样本、真实模型运行收据和手工复核 | 召回、精度、误报与 false completion 的分轮质量统计 |

复跑对照使用同一测试语料、模型配置、入口、预算与执行环境。报告保留通过数、失败数、未运行、
实际模型请求数、工具调用失败数、终态与命令证据。工具成功或 `end_turn` 后仍须检查宿主断言。
正式 T3 流程与阈值沿用 [orion-self-eval](../../orion-self-eval/SKILL.md)；小样本的真实对话记录
单列，汇总回执的 `formalLiveQuality` 保留正式结果缺失的事实。

TUI 和 Terminal 固定响应回归覆盖各自的 PTY、缩放、工具输出与恢复。真实对话的 CJK 注入验证
编码和提交行为。验证操作系统输入法候选、组合期间的光标和缩放行为时，在用户实际终端和 IME 中复跑。

## RSI 真实模型配对

`--mode live --surface rsi` 先产生真实对话，再用 `orion rsi triage` 检查已提交回合的可读性。
`--mode fixture --surface rsi` 复用生产 CLI 的成对评估、采纳、观测、回退、回归阻断和取消恢复用例。

评估 Skill 修改的收益时，在单独的工作树和可保留的 profile 中运行真实任务，保留原始回合供 RSI
读取。以 `orion rsi triage` 返回的会话与回合 ID 构建 `selection.json`，用独立开发样本和持出
样本构建 `suite.json`，让宿主检查目标文件和其余路径。两侧配对使用同一个本机 OpenAI 兼容服务、
模型和预算。[CLI 的 RSI 操作指南](../../../../docs/cli-guide.md#rsi-优化项目-skill) 有输入字段和
完整示例的位置。

```bash
orion rsi run --target skill --input selection.json --suite suite.json --out ./rsi-run
orion rsi status --run ./rsi-run --json
```

检查每个配对、基线健康、持出回归及候选摘要，运行中断时可用 `orion rsi resume --run ./rsi-run`。
评审通过后的采纳、观测和回退用独立 Git 工作树保存证据。
