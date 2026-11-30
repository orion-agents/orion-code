# v0.4.0 CLI 准出问题修复记录

> 日期：2026-11-30。分支 `plan/v0.4.0-cli`，基于 `650a428` 的未提交工作区修复。
> 本记录不代表已合并、已发布或最终准出；最终候选必须冻结后重新绑定源码与精确包证据。
> 用户已明确本版全新安装，不考虑旧数据兼容。本轮不实现旧配置、旧会话迁移和回退适配。
> 当前状态：已完成源码修复及本地自动化复验；正式准出仍等待干净候选与人工／真实 Provider 验收。

## 修复清单

| 问题 | 实施结果 | 回归入口 |
| --- | --- | --- |
| Web 删除后发布链仍验证 Web / 0.3.x | CLI-only runtime / aggregate V2；CI 与精确安装转接 CLI；保留三精确 floor、包哈希、source、runner / target 校验 | `release-scripts.test.ts`、`runtime-matrix.test.ts` |
| 文件 symlink 经原子替换改变锁身份 | 文件级 symlink 明确拒绝，目录 alias 按稳定路径互斥；等待后再次检查 | `file-lock-recovery.test.ts`、`persistence-concurrency.test.ts` |
| macOS 锁恢复测试确定性崩溃 | 测试观察 canonical 路径，立即监听 worker 失败并完成资源收尾；不依赖 TMPDIR 绕过 | 默认 macOS 临时目录真实子进程回归 |
| YAML 重复键／未知字段可静默生效 | 统一严格 CORE YAML、全层重复键拒绝、已知 schema；启动及设置共用解析与 YAML 写回 | 新增 `config-yaml-strict.test.ts` 与原 Settings / config 测试 |
| 损坏配置被覆盖或策略回退 | 保留原字节、报脱敏诊断；sandbox 与 allowlist 不能吞错退为无策略 | 损坏配置下读取、保存、授权与隔离负向测试 |
| 发布测试被整文件删除 | 恢复并转成本版 CLI 契约；保留错包、篡改、缺证据和 lifecycle 阶段隔离断言 | `release-scripts.test.ts`、`runtime-matrix.test.ts` |
| 版本、发行说明和包内容不一致 | 双语 README 改为 0.4.0 CLI；包仅分发当前 YAML 与 CLI 文档；移除 Web／旧迁移说明 | `package-lifecycle.test.ts`、`documentation-links.test.ts`、实际 tar 清单 |
| 残留旧配置／用量导入 | 删除零产品消费者 YAML loader 与全局用量转换；仅保留本版 usage v2 / ledger | `usage-state.test.ts`、冷进程恢复回归 |
| 对话评测还创建旧文件名 | 隔离 fixture 改写 `orion.yaml`，调用生产 CLI 与真实工具 | `orion-self-eval` T2 三任务 |
| terminal 验收污染 checkout、分包被误判 | 独立 workspace/config，禁止写 runner checkout；屏幕模型增量解码 UTF-8 与保留半截 CSI | 新增 `terminal-fixture-isolation.test.ts`；分包先 RED 后 GREEN |

本版自己的 Session / Goal / usage 保存与重启恢复继续验证，不属于旧数据兼容。
用户原有 `agent-loop.ts`、`llm.ts` 推理流改动保留，不在本轮代为提交。

## 已执行的聚焦验证

- 锁与并发：Node 22.22.3、默认 TMPDIR，2 suites / 21 tests pass。
- 用量／当前持久化：4 suites / 63 tests pass。
- 配置与 Settings：9 suites / 154 tests pass；随后新增的严格配置 suite 31 / 31 pass。
- 严格配置、sandbox、allowlist：65 pass / 3 skipped；跳过的是当前环境无法提供的既有完整 OS enforcement 场景。
- 发布脚本、矩阵与依赖策略：3 suites / 76 tests pass。
- 实际 T2 对话：3 / 3，false completion 0；收据摘要 `6e02b013098f2330`。
  这是本地固定响应 Provider 对生产执行链的验证，不代表真实模型判断质量。
- 全局 lint、format、TypeScript、build、依赖策略、文档链接与代码块检查通过。
- 发布预检的版本、文档、lint、类型已通过；clean worktree 仍按规则失败，未放宽门槛。

聚焦测试部分存在交集，不能将数字相加充当总覆盖。全量覆盖率和精确包矩阵以下续实测为准。
本机校验固定 Node 22.22.3，使用 Command Line Tools 与系统 Python，排除默认 Xcode license 和
失效 Python 包装器的环境干扰；环境失败不计作产品通过，也不据此修改测试断言。

## 整体验证

首次整体验证（Node 22.22.3）：全量 Jest coverage **296 suites / 3761 passed / 5 skipped / 0 failed**，
退出 0、自然结束，无 `--forceExit`；耗时 223.229s。分支覆盖率 **70.03%**（17095 / 24408），
行覆盖率 82.62%，未降低门槛或移出未测试源码。包含本轮锁、YAML、发布和实际 PTY 回归。

架构 confluence 为 GO（9 checks），digest
`c620b21fa2cf6e4862fb526664dade5b2a47f6835d4275d0b8649d6663ea22c9`；
任务／token evaluation 30 iterations 为 GO，comparison digest
`c0a1cfd7b40355741f893fc0cd9a40b50255c24f42e88c7457eb2a28bb6a52db`。
这些是本地确定性门禁，不是模型质量或正式安装包准出结论。

精确包矩阵及新增 compact / 完成审计探针已通过，见下节；最后包含新增 print 与隔离／分包回归的全量覆盖率也已通过。
工作日志与诊断包位于 `/tmp/orion-v040-fix.ocK4T5/`；临时文件不是最终发布凭据，正式准出应保存冻结收据。

### 首次精确包运行发现的驱动缺陷

同包 SHA-256 `1cdeef1a5670ed6151d99396c3300bf1a469a9d44c1fbc995b76ff348bae9f0b`
在 Node 22.12.0 / 24.0.0 / 26.0.0 的首次矩阵均正确返回 NO_GO；原始收据与日志保存于
上述临时目录的 `first-matrix/`，没有拿源码通过覆盖安装失败。

- 三腿的安装、包身份、SQLite、TUI、terminal、Goal controls、子任务、Skill 与 MCP 通过。
- print 驱动用 `json.loads` 读取已由 CLI 改写为 YAML 的 profile，三腿失败；改为经 js-yaml
  读改写并保留 CLI 新增字段，新增真实 print smoke Jest 回归已通过。
- 新 compact 驱动用累计输出确认 draft，可能把历史文本当最新输入帧，三腿在长命令提交阶段失败。
  已改为 raw-mode、真实 input ownership 与本次最新 composer 帧确认，单次 Enter 提交；
  不加固定延时或额外 Enter。负向测试锁定“历史完整行／TTY echo／当前不完整行不能确认输入”。
  原探针独立运行也可能成功，因此未把首次调度触发武断认定为产品 bug。

这两项修正属于测试驱动，不改变被测包；修正后需对同一个 tarball 重跑三腿，runner digest 随之更新。

### 第二次精确包矩阵

同一个 tarball、同一 SHA-256（`1cdeef1a5670ed6151d99396c3300bf1a469a9d44c1fbc995b76ff348bae9f0b`），
三条精确 Node floor 的 installed 矩阵均 exit 0、runtime decision=GO：

| Node | 系统 | 探针 | 结果 |
| --- | --- | --- | --- |
| 22.12.0 | macOS arm64 | 15 / 15 | pass |
| 24.0.0 | macOS arm64 | 15 / 15 | pass |
| 26.0.0 | macOS arm64 | 15 / 15 | pass |

三腿的 artifact hash、各 probe runner digest 与 installed target digest 完全一致。每腿均执行
无 lifecycle 的安全安装／身份验证，再在不同 prefix 允许消费者 native 安装；SQLite / sqlite-vec、
CLI version/help/public exports、内置 Skill、TUI、terminal、print、Goal 控制、子任务、Skill、MCP
和独立 compact / 恢复 / 完成审计探针均真实运行。没有用 source runner 替代 installed runner。

独立探针实际提交 `/compact 2` 并核对事件、pointer 与 commit receipt，SIGKILL 后恢复相同 Session / Goal，
在显式继续前没有 Provider 请求；继续后通过真实 `read_file` 和临时仓库 `npm test`，核对同一 TurnCommit
的 passed criterion、非空 evidenceRefs、structured / success test ledger 及 `verified_completion`。
不声称此单探针独自覆盖所有 mutation / inflight 无重放场景，需组合其他持久化与审批测试证据。

并行运行后发现既有 terminal 驱动在 runner checkout 临时追加 AGENTS 标记，并用固定路径放置
审批／context fixture；三腿之间存在文件竞争。仅恢复了本轮追加的重复尾部（AGENTS 与原 HEAD
字节一致，未改用户规则），已将驱动全部移入各自临时工作区。屏幕模型的逐包解码和丢失半截 CSI
也已通过确定性分包测试复现并修复，未删原屏幕断言、未增加固定等待掩盖。

### 最后一轮复验与机器收据

隔离与分包修复冻结后，再以同包 SHA-256 重跑三个 floor：**三腿均 exit 0、各 15 / 15 probes pass**；
runner / target digest 在三腿完全一致，验收前后 AGENTS 字节保持不变。

同一冻结代码的最终全量 coverage 自然结束、exit 0：

- **298 suites / 3769 passed / 5 skipped / 0 failed**，234.177s，无 `--forceExit`。
- 分支覆盖率 **70.03%**（17095 / 24408），行覆盖率 **82.62%**，未放宽 70% 门槛。
- 包含新 print smoke、terminal 隔离／分包测试及发布负向回归；原 Runtime / 权限／持久化断言保留。
- 发布检查实际执行了打包、安全安装、消费者 native 安装与 CLI/YAML 探针；pack pass，hash 与三腿相同。
- lint、format、TS/build、依赖策略、production audit、文档检查、Harness 与 T2 验证均通过。

持久保存的机器记录：

- [验证摘要](review-fix-summary.json)：实际测试计数、覆盖率、三腿与未执行项。
- [全量测试收据](review-fix-full-tests.json)：命令／输出 digest、source 与实际 pass 状态。
- [CLI 汇总收据](review-fix-receipt.json)：内含实际 artifact 与三腿收据；完整重算后 **NO_GO**，
  唯一失败的自动化 check 是 `source_clean`。digest
  `fb9281da47780b6b49297977e8e5d2d301c8e31c70fb672ff7c0c7479c194898`。

本轮修复尚未提交，且保留用户既有推理流改动，所以没有把诊断包伪装为干净发布源码。
正式冻结后必须重建／重新绑定正式候选；人工终端／IME、真实工作 Provider 和远程 CI 仍分别验收，
不能仅把上述自动化通过改写成“全部准出完成”。

**runtime GO 不等于最终 release GO。** 本包明确记录 `source.dirty=true`，最终汇总必须因未冻结源码
保持 NO_GO；本轮没有放宽 clean source 条件。Linux 的相同矩阵已接入 CI，但本轮未远程运行 CI。

人工中文 IME、真实工作 Provider 的本轮调用和发布状态均未在本轮重新验收；缺少授权／预算时不运行付费请求。
未提交、未推送、未创建或合并 PR、未打 tag、未发布 npm、未替换本地常驻服务或全局安装。
