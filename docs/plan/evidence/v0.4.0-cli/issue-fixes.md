# v0.4.0 CLI issue 修复记录

日期：2026-11-30。工作树：`orion-code.worktrees/v0.4.0-cli`，分支：`plan/v0.4.0-cli`。
基点：`650a4280640420838fff8988f04a172e16bc53f2`；本记录包含基点上的未提交源码修复，
不代表该 SHA 自身已经包含修复。原有未提交修改保留，未切换主工作树、提交或操作远端 issue。

## Issue 范围与结果

| Issue | 当前分支结论 | 修改结果 |
| --- | --- | --- |
| [#328 工具输出预算](https://github.com/orion-agents/orion-code/issues/328) | 复现并修复 | 共享压缩额度耗尽后仍保留有界正文预览；模型收到预算状态；完整原始事件保留 |
| [#329 Goal 续跑](https://github.com/orion-agents/orion-code/issues/329) | 按当前 v2 Runtime 修复实际接入缺口 | 配置预算接入生产循环；以本轮成功验证和未完成工作决定预算检查点续跑；保留总资源限制 |
| [#281 LSP 同步](https://github.com/orion-agents/orion-code/issues/281) | 首次 hover 已有旧修复，编辑后同步仍缺失 | 文件内容变更递增版本发送 didChange；所有查询先同步；修复 URI 和 UTF-8 分帧 |
| [#282 切模型压缩](https://github.com/orion-agents/orion-code/issues/282) | 复现并修复 | Runtime maintenance transaction 提交目标预算内历史，经持久化回读验证后才返回 committed |
| [#279 Web Git 正文隐藏](https://github.com/orion-agents/orion-code/issues/279) | 本版不适用 | 对应 Web Git 实现及页面已移除；没有恢复已退役 Web 产品，也未将 issue 宣称为已修复或关闭 |
| [#280 Web Git 搜索正则](https://github.com/orion-agents/orion-code/issues/280) | 本版不适用 | 对应 Web History 服务已移除；按退役功能登记 |

## 关键实现与限制

### 工具输出

默认共享压缩额度仍为 64 KiB，复杂／发布档位分别为 96／128 KiB。
耗尽后每个结果保留最多 2 KiB 恢复预览；单结果显式上限更低时以较低值为准。
实际 JSON 字节数完整统计。共享额度是压缩阈值，额外恢复预览受工具调用数上限约束。
`budgetSnapshot: before_result` 明确余额的观测时点，工具不能伪造保留预算标志。
正文、错误和摘要按序列化后大小约束；覆盖中文、emoji、控制字符与超大 metadata。

回归先复现“6 个大结果后，7 个小结果全部遗漏”，再验证小结果正文完整可读。
原始工具事件仍保存全量输出；模型预览不等于完整文件。

### Goal 检查点

当前 v2 产品已经支持持久化 Goal 续跑；旧 8 请求 clamp helper 不在本次产品链路上。
本次接通 `agentLoop` 的预算／档位解析，使用明确的用户 Goal 目标，禁止续跑文字提升档位。
只有明确创建的 Goal 自动运行；普通任务不隐式创建 Goal。

预算边界要求持久化的未完成工作，以及本轮新增的结构化成功验证（零退出码）。
每轮开始捕获真实 ledger ID 基线，排除同时间戳旧证据及跨普通回合的重复使用。
检查点状态、证据和会话活动先持久提交，再安排下一轮。
读取文件、失败测试、模型文字或计划变化不能替代成功验证。
没有显式 todo 时，TaskContext 验收项作为稳定工作列表；不新增第二套完成判定所有者。
派生验收项只进入 currentPlan，不变成普通会话的永久 openTodos，也不覆盖最新用户指令。

新建 Goal 默认总预算为 100 万 tokens 和 2 小时活动回合累计时间；支持配置及 agent/manual 策略。
暂停和重启不清零；总预算耗尽后拒绝 resume，不会再安排一个完整回合。
`/goal status` 展示总量和已用；本次未扩展 `/usage`。连续无进展、阻塞、权限、Provider
故障和用户中断仍优先停止。配置示例与操作细节见[CLI 指南](../../../cli-guide.md)。

### LSP 与模型切换

LSP 首次 didOpen、后续递增版本 didChange，definition/references/hover/diagnostics 查询前同步磁盘内容。
用标准 file URI 编码处理中文、空格和 `#`，支持 LocationLink，按字节解析 Content-Length。
真实 TypeScript Language Server 5.3.0 验证了首次 hover、编辑后类型／中文文档变化及 definition。
服务器仅安装在临时目录，没有新增仓库生产依赖；该真实测试需显式指定服务器路径。

模型切换从 Composer 直写 sidecar 改为活动 Runtime 的 compact maintenance 事务。
目标预算不满足时拒绝 pointer 提交；无 Runtime 时不再报告假成功。
成功路径核对 compact.completed、历史 digest 及 Session restore 投影，再更新 Store。
回归包含真实产品回合、切换到小模型、恢复、关闭重启及下一次目标模型请求。
模型响应使用确定性适配器；这不是付费远端 Provider 的质量或上下文能力验证。

## 验证

- 最终全量 Jest：300 suites 全通过，3,805 passed／5 skipped／0 failed，223.586 秒，自然退出。
- 分支覆盖率：70.36%（17,279／24,557）；维持原 70% 门槛，未降低阈值。
- 构建、TypeScript、lint、Prettier 和 diff 检查：通过。
- 真实 PTY：TUI 与 terminal 的 Goal 创建、暂停、恢复、清除和重启通过。
- 真实 PTY：compact → 关闭进程 → 恢复 → 实际执行 npm test → 完成证据审计通过。
- 全量包含显式启用的真实 LSP 用例，其服务器安装在 `/tmp/orion-issue281-lsp/`。
- 初次全量暴露 2 个 ordinary-session todo 回归；保留原断言修正后，重新完整运行以上 300 suites。
- 临时记录：`/tmp/orion-issue-fixes.SjiW90/`；最终为 `full-tests-final.json`、
  `full-tests-final.log` 和 `compact-resume-pty-final.log`；初次失败报告保留用于追溯。
- 仓库内结果摘要：[issue-fix-summary.json](issue-fix-summary.json)。

这里验证的是当前本地源码。未重新制作或发布 npm 候选包，未复用前次安装矩阵作为本次准出证明，
未推送、关闭 GitHub issues、替换全局安装或启动常驻服务。
