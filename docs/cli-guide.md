# v0.4.0 CLI 使用、配置与准出

## 产品与数据边界

v0.4.0 为全新安装的 CLI/TUI 版本，不导入旧全局 JSON、旧会话或旧 Goal。
默认 TUI 是产品入口，`--ui terminal` 用于技术诊断，`-p` 用于实验性非交互任务。
Web Host、浏览器工作台与桌面应用不在本版发行范围内。

本版新建的 Session、Thread、Goal 和证据必须能保存、重启并恢复。恢复本版数据不是旧数据兼容；
待审批和在途动作必须重新受控，不能通过自动重放已完成工具来伪造连续性。

## 创建独立 profile

设置 `ORION_CODE_CONFIG_DIR` 选择独立的数据根，在其中创建 `orion.yaml`，从
[配置示例](orion.example.yaml)填写 provider、model 与 `$ENV_VAR` 凭据引用。
不要为测试删除现有默认 profile，更不要将清理目标指向工作仓库。

```bash
export ORION_CODE_CONFIG_DIR=/absolute/path/to/new-orion-profile
orion doctor
```

配置错误需要修正实际文件，不能通过静默默认、忽略未知键或自动重写坏文件掩盖。
重复键包括带引号、flow mapping 和嵌套 mapping；错误位置可诊断，但不回显配置原文或秘密。
仅填写当前有效字段；旧顶层密钥、旧 Web appearance 和持久化 renderer 不属于新全局格式。
模型与授权设置的保存使用同一套 YAML 规则，原子写并验证配置 revision；注释不保留。

可写配置／状态文件不接受文件级符号链接，包括 dangling symlink。要共享一个 profile，
可链接其父目录；锁仍按规范化目录和稳定文件名互斥。不要在写入中改变目录的符号链接目标。

## 一次完整任务

1. 在临时 Git 仓库或有可恢复备份的项目中启动 `orion`，确认模型、模式和权限。
2. 提交可验证的小任务，观察流式活动；审批先拒绝一次，确认仓库与 index 未改变。
3. 明确授权后重试，检查实际文件、diff 与验证结果，而不是只看 Agent 的完成文字。
4. 用 Esc 中断，退出后重启，使用 `/resume` 继续同一会话；核对已有副作用没有重放。
5. Goal 单独检查目标、保存证据和完成审计；普通任务不自动升级为长期 Goal。

`orion commit` 是只读提交计划，不是执行本地提交。阶段完成不隐含授权 push、发布或删除。
模型切换、权限、工具和会话帮助以安装版本内 `/help` 为准。

## Goal 续跑与检查点

只有明确创建的 Goal 可以自动续跑；普通对话不会自动升级为 Goal。新建 Goal 默认总预算为
100 万 tokens、2 小时活动回合时间，可在 `agentLoop.goalBudget.maxTokens` 和
`maxElapsedMs` 中设置。总用量和预算随 Goal 一起保存，暂停、恢复和重启不会清零；
重启不自动恢复已暂停的 Goal。该时间是活动回合累计时间，不包含用户暂停期间。
`/goal status` 展示已用与总量；已耗尽的 Goal 不能通过 `/goal resume` 重新获得预算。
需要更多资源时先检查证据、清除当前 Goal，再以适当配置明确新建 Goal。

`agentLoop.continuation: agent` 为默认值；`manual` 在每次 Goal 回合后保存并暂停，
由 `/goal resume` 启动下一回合。配置只影响新建 Goal 的总预算，不能通过重启绕开既有预算。
每轮的请求／工具预算使用明确的用户目标与配置选择任务档位，不使用模型生成的续跑文字
提升档位；当前 CLI 运行链路不会套用旧的 8 请求固定上限。

达到单轮请求或工具预算时先保存 TaskContext、完整工具分组和 Goal 状态。仅当尚有未完成
工作，且这一轮实际产生结构化、成功、带零退出码的验证证据时，才输出检查点并自动进入
下一轮。同一个旧验证记录不能在后续检查点重复换取续跑。读取文件、修改计划、模型声称
“已完成”或失败测试都不能代替成功验证。没有 Agent 编写的 todo 时，TaskContext 使用
自身验收项作为工作列表，以稳定 criterion id 和证据状态展示；已通过或用户授权豁免的
验收项显示完成，未通过项保持待办。显式 todo 的展示优先。

没有剩余计划／验证证据时会暂停并解释原因，使用 `/goal resume` 需要先检查当前状态。
Goal 总预算、连续无进展、持续阻塞、Provider 故障和用户中断仍优先停止续跑。
检查点说明以持久化会话活动显示，实际证据引用和累计资源保存在对应 TurnCommit 中。

## 工具输出预算

默认每轮共享 64 KiB 模型可见工具输出压缩额度，复杂任务为 96 KiB，发布任务为 128 KiB；
`agentLoop.budget.maxModelVisibleToolBytes` 可以覆盖。单个结果默认预览上限 4 KiB，
工具自身的 `maxOutput` 与模型预览分别限制原始执行输出和模型上下文。

额度耗尽后，每个结果仍保留最多 2 KiB 的恢复预览（显式单结果上限更低时取较低值），
保留实际成功／失败、错误及可容纳的正文，不再用同一遗漏提示替代随后的小结果。
完整输出及 artifact 引用仍通过原始工具事件保存。预览不是完整文件，截断不代表命令失败。
共享额度是压缩阈值；模型可见总量仍受“额度 + 工具调用数上限 × 恢复预览上限”约束，
实际字节数包含 JSON 信封并如实计入统计，不通过少计字节规避预算。

每个模型可见结果的 `metadata` 包含 `budgetLimitBytes`、`budgetRemainingBytes`、
`budgetExhausted` 和 `budgetSnapshot: before_result`，明确表示该结果加入前的余额。
Agent 应按预估字节安排批量读取，优先读取行范围或搜索命中，避免反复请求超大输出。

## 分层验收

| 层次 | 证明什么 | 不能证明什么 |
| --- | --- | --- |
| lint / format / TS / Jest coverage | 静态约束和断言；分支覆盖率门槛 70% | 不代表终端和安装包已通过 |
| 临时仓库 + 本地 Provider fixture + 真实 PTY | 输入、审批、执行、取消、保存与恢复 | 不代表真实模型判断质量 |
| 同一精确 tarball 的安装矩阵 | 包身份、native 依赖和生产入口在指定 Node floor 可用 | 不代表 IME 或真实 Provider 已验证 |
| 人工实际终端与工作 Provider | 输入法组合、日用交互和获准的模型调用 | 不替代包哈希、测试和可追溯收据 |

精确矩阵固定 Node 22.12.0 / 24.0.0 / 26.0.0，消费同一 tarball，不在各环境重新构建。
安装前先禁用 lifecycle scripts 并验证包身份与哈希，通过后才允许消费者 native 构建。
矩阵包含 TUI、terminal、print、Goal、子 Agent、SQLite、Skill、MCP、compact/resume。
最终收据绑定源 SHA、版本、同包 SHA-256、探针 runner/target digest 和门禁结果；缺失即 NO-GO。
本地修复中的 dirty 工作区可以诊断，但不能伪造为 clean source 的最终候选。

## 安装与发布事实

“源码完成”“源码测试通过”“精确包通过”“人工验收完成”“已合并”“已发布”分别记录。
未授权或无预算的真实模型调用记录 `not_run`；fixture 响应不能替代真实模型质量。
未人工验证的 IME 记录 `not_run`；UTF-8 字符注入不等于输入法组合过程。
全量测试、覆盖率或矩阵失败时保留实际原因，不删除断言或降低阈值。

源码计划与候选修复记录位于仓库的 `docs/plan/`。
[变更记录](../CHANGELOG.md)和[中文快速开始](../README.zh-CN.md)不承诺 npm 已发布；
registry、tag、Release 与本地安装状态需要独立核验。
