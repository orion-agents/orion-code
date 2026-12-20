# v0.5.8 候选验收

候选源码为 `7ad46fb0b44435fa07713135504505cfed8bdb6b`，计划冻结于 `8b3dd0928fc5dce73e00b22922c238c8d59ed252`。基础源码为 `9d38739b5321d941f0d75a20b11dd90ced9f1187`。候选 npm 包沿用 0.5.6，SHA-256 为 `e785f7d19e1e488ded288f8b95bc293e147301373dec6aa7e35e87e9142459b6`。从候选提交重新构建的包与已安装测试的精确 tgz 逐字节一致。VSIX SHA-256 为 `a4f9a7ccc286458d4e27fe9595e6ccee945c6eedb7bbce04a71ff5c3846743bd`。

原始工件保存在本机 `/Users/hope/ai-native/tasks/orion-v058/`，下表路径相对该目录。所有运行使用隔离的临时工作区和 profile。

| 检查 | 实测结果 | 工件 |
| --- | --- | --- |
| 全量 Jest | 321 个套件通过，4292 项通过，6 项跳过，分支覆盖率 70.84% | `full-jest-v3.log` |
| 构建和精确包 | build、lint、格式、依赖策略、CLI/YAML 和原生依赖安装检查通过 | `build-final.log`、`format-v3.log`、`deps-v3.log`、`release-check-v3.log` |
| PTY 与 ACP | TUI、后台压缩、Terminal 和真实 ACP 子进程四组通过。服务端模型应答采用确定性 fixture | `entry-fixture-v3/receipt.json` |
| Shell 输出 | 首次运行的中段证据可分页恢复。不同会话的工件引用被拒绝。冷启动工具预算回归通过 | `focused-v3.log`、`full-jest-v3.log` |
| HTTP MCP | 实际 HTTP/SSE 传输和双账户会话隔离通过。401、403、404、断流、超时及取消时，恢复前服务端均仅收到一次调用 | `mcp-session-isolation.receipt.json`、`mcp-fault-matrix.receipt.json` |
| OAuth | 隔离 OAuth 服务完成真实 CLI 登录回调、状态校验、凭据落盘及刷新后重连。凭据由私有文件保存 | `focused-v3.log` |
| 原生 VS Code | 在隔离 VS Code 安装候选 VSIX，验证审批拒绝及无副作用、键盘展开详情、窄窗、取消工具、切换会话和重启恢复 | `vscode-native-G42bgi/receipt.json`、`vscode-native-G42bgi/approval.png`、`vscode-native-G42bgi/rejected.png` |
| 真实 Luna 6 入口 | 最终候选经 ACP 调用受认证的 HTTP MCP，服务端收到一次工具调用，回答带回独立标记。TUI 与 Terminal 也各通过一次真实模型 PTY 工具回合 | `luna6-mcp-0AkqKY/receipt.json`、`luna6-live-entry-gd1jTn/results/receipt.json`、`luna6-live-entry-gd1jTn/upstream.json` |

首轮全量回归有 6 个套件失败。日志读取工具进入了默认工具集合，挤占了既有请求的工具预算。候选把它改为按证据选择，在预算紧张时允许保留在可发现的工具集合。复验使用上表的最终源码与包。

## Luna 6 配对结果

基线安装包来自 `744a9a4130271e4bf222a6cddfa6cf843e8c465e`，SHA-256 为 `091e5e949deba9f6efcd3b3d6cc2e6bc4d544e7935a172ae93bf6dfaf94a1ba8`。基线的生产源码、包清单和锁文件已与计划基线 `9d38739` 对比一致。冻结同一候选后执行六个任务，每项三组，36 次的实际模型均为 `gpt-6-luna`。两侧经同一 Responses 测试适配层，按调用 ID 回放工具结果。[OpenAI Function calling](https://developers.openai.com/api/docs/guides/function-calling)

| 场景 | 基线完成 | 候选完成 | 模型请求 | 工具调用 |
| --- | --- | --- | --- | --- |
| 主场景 | 6/9 | 9/9 | 59 → 62 | 69 → 66 |
| 独立留样 | 6/9 | 9/9 | 54 → 57 | 61 → 58 |

主诊断任务从 0/3 到 3/3，三组请求数为 `[5, 5, 10] → [5, 8, 5]`，合计 20 → 18。双方均按要求只执行一次原诊断命令。中段证据与第一次执行的调用 ID 和工件 ID 相符。审批样本复核了拒绝收据和受保护文件，所有样本的宿主 oracle 均在独立进程重新执行并与原结果一致。留样逐项结果、耗时与用量见同目录 [quality.json](quality.json)。

早期评测发现诊断标记可从普通子进程环境读取，正式测试改为服务端仅提供一次的标记。正式启动前的 OpenAI 地区 403 和连接中断记录保留。独立评审复核了主诊断的参数、调用身份、恢复来源和质量阈值，并指出宿主 oracle 的环境隔离缺口。留样前修复该评测脚本，主场景的原始结果另用隔离环境重放全部宿主断言。Python 宿主审计额外检查同一工件的内容来源并保存文件 diff。产品二进制在两组正式测试之间完全一致。

核对 Codex 源码 `dafb6781ee76b06ed41bdbe004484087925e22a6` 中的审批历史单元与 MCP Streamable HTTP 重试测试。配对样本是隔离的合成工程任务，数据反映该六个场景的结果和适配层下的观测成本。项目间泛化、真实长项目的整体效率和与 Codex 的效能差异需独立对照。

正式原始回执保存在宿主目录 `luna6-formal.A4FF3R7B`。结构审计 `audit-v058-final.json` 确认 12 项全部通过，路径范围无越界。原始失败审计 `audit-v058-v3.json` 仍留存。
