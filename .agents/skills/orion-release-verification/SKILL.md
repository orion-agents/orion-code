---
name: orion-release-verification
description: 审查 Orion Code 版本 Plan 是否推进项目 Goal，并核对候选提交、修改范围、真实 E2E 和发布验收证据。用于写版本计划、评审实现或准备整版交付。
---

# Orion Code 版本验收

以仓库内的项目级 Goal、批准的版本 Plan 和实际候选提交为准。每次为需求保留一条追踪链：项目目标 → 可观测缺口 → 需求 ID → 允许改动 → 验收场景 → 候选证据。详见 [契约和证据](references/contract.md)。

## 审查 Plan

1. 每项需求说明现有行为、面向用户的收益和对应的项目 Goal。已知缺陷取得基线证据；假设写出能证伪的测试。
2. 要求端到端证据走正常产品入口。工具调用与结果、退出或恢复、落盘与改动由宿主独立核对。计划同时列出失败路径、范围外事项和依赖。
3. 将必要的验收用例与改动路径写入版本契约。范围有变化时先比较原因、风险和受影响的验收，在 Plan 留下可审查记录。

## 验收候选

1. 核对候选提交的 diff。按需求 ID 阅读代码和测试，检查实际语义，确认是否扩大权限、改变持久化或影响现有调用方。机器路径匹配只证明文件在范围内。
2. 按需使用 [orion-e2e-eval](../orion-e2e-eval/SKILL.md) 跑实际入口，用 [orion-self-eval](../orion-self-eval/SKILL.md) 区分 fixture 与真实模型质量证据，用 [orion-rsi-loop](../orion-rsi-loop/SKILL.md) 验证应用、独立复测和回滚。涉及 VSIX 或 Zed 的项，读取对应真实客户端记录，注明版本、启动的 CLI 与配置隔离方式。
3. 独立读取实际日志与产物，逐项核对断言、退出状态、候选身份和工件摘要。按验收结果填 `PASS`、`FAIL` 或 `NOT_RUN`。保留失败记录、限制和复验结果。
4. 用脚本核对提交、路径、场景覆盖和证据摘要。将审计输出和人审结论一起保留。发布资格按 Plan 的完整要求判定，版本与发布权限遵循该次任务授权。

```bash
node .agents/skills/orion-release-verification/scripts/audit.mjs \
  docs/plan/v0.5.5-acceptance.json HEAD /absolute/path/evidence.json
```
