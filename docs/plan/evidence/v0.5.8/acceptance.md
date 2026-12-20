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
| 真实 Luna 6 连通 | v2 经实际 ACP 调用受认证的 HTTP MCP，服务端确认一次调用，模型回复带回独立标记。相同模型也在 v2 诊断预跑中恢复过中段日志 | `luna6-mcp-O4n0Ni/receipt.json`、`quality-luna6-probe-3/receipt.json` |

首轮全量回归有 6 个套件失败。日志读取工具进入了默认工具集合，挤占了既有请求的工具预算。候选把它改为按证据选择，在预算紧张时允许保留在可发现的工具集合。复验使用上表的最终源码与包。

## 仍待验收

- 主场景三轮配对和独立留样仍待完成。预跑发现诊断值可以从普通子进程环境绕读。修订后改用独立的一次性宿主标记，以实际命令和标记读取计数为准。两次正式预检及同配置复查收到 OpenAI 的 `403 unsupported_country_region_territory`，最终复查连接被重置。原始成功和失败工件均保留。
- 真实模型配对在同一个测试适配层使用 Responses 协议。工具结果按 `call_id` 回放，两侧都计入适配层缓冲时间。基线与候选使用同一个模型和预算。[OpenAI Function calling](https://developers.openai.com/api/docs/guides/function-calling)
- 机器审计记录为 `INCOMPLETE`。路径范围检查无越界。计划修订已完成本地复核，独立审查请求因服务 403 中止，未取得独立结论。审计及证据索引分别见 `audit-v058-v3.json` 和 `acceptance-v3.json`。
