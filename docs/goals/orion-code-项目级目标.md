# Orion Code 项目级目标

> 状态：Active
>
> 维护范围：**Orion Code CLI（TUI 为主产品 renderer）+ Agent Runtime + 工具与扩展协议**。
> v0.4 起 **Desktop 与 Web Workbench 冻结**（v0.4.0 两次尝试已归档，不再投入）；
> terminal-ui 保持技术诊断定位，exec/print 按 CI 兼容需要维护，不新建 product surface。
>
> 2026-11-29 基线：`origin/main@5a6d51f` 已合并，源码 package 版本为 `0.3.67`。
> 公共 npm `latest=0.3.66`，未查到 `0.3.67` 的 npm 精确版本或远端 `v0.3.67` tag。
> v0.4 的 Node 精确产物验收使用 `22.12.0 / 24.0.0 / 26.0.0`，与 `engines.node` 和 CI 矩阵一致。
> 预期工作 Provider 为阿里云千问 Token Plan（`qianwen-token-plan` / `qwen3.8-flash`），以实测为准。
>
> 最近更新：2026-11-30（新增 G8：最小配置与内置 Coding Agent）
>
> **v0.4 战略决定**：放弃 Desktop / Web 产品面，集中把 CLI/TUI 做成**工作中日常可用的
> 高水位工具**。执行方案见 [`docs/plan/v0.4.0-cli-plan.md`](../plan/v0.4.0-cli-plan.md)。
> 下文 §6/§7/§8 的历史状态与多客户端指标保留为决策背景，**不再作为 v0.4 的交付承诺**；
> v0.4 的当前承诺以新 plan 为准。
>
> **新增长期目标 G8**：用户只需接入模型，内置工具默认全部可用。Harness 负责代码理解、
> 执行、验证、上下文管理和任务恢复。参数精简的具体边界与验收见下文 G8。
> 当前分支已落实默认工具可用策略。G8 的其他配置收敛与能力内置按本节判据继续验收。

## 1. 项目使命

Orion Code 要成为一个**可靠、安全、可持续执行项目级目标的终端编码 Agent**：

> 用户只需要说明希望项目最终达到什么状态，Orion Code 就能在明确的权限边界内规划、
> 执行、验证并跨轮次继续工作；只有当当前证据能够证明目标已经完成时，才宣告完成。

它不是一个只生成代码片段的聊天机器人，也不是把模型输出直接连接到 Shell 的薄包装。
Orion Code 的核心价值是位于用户、模型和本地开发环境之间的 Agent Harness：保持目标、
约束执行、管理上下文、编排工具、记录证据，并让用户始终知道系统正在做什么。

**v0.4 聚焦**：这个 Harness 的唯一产品交付面是终端——TUI 必须达到"每天工作中直接用、不
需要 Web/桌面辅助"的水位：会话恢复、Goal 追踪、审批可见、Diff 审查、Provider 切换、
长任务稳定性全部在真实 PTY 下可验收。

## 2. 北极星体验

一个理想的 Orion Code 任务应形成以下闭环：

```text
项目级目标
  → 明确成功条件与边界
  → 制定可更新的执行计划
  → 在用户授权范围内操作
  → 持续验证代码、运行时与外部状态
  → 跨轮次、跨会话恢复
  → 逐项完成审计
  → 交付证据、风险与剩余事项
```

用户体验上的直接表现是：

1. 用户描述结果，不必手工拆成几十个微小提示。
2. Agent 能持续多轮执行，不会把一次模型回复误当成目标完成。
3. 会话重启、上下文压缩或 renderer 切换后，目标语义不会丢失或改变。
4. 高风险或外部动作可预览、可确认、可追踪、可恢复。
5. 最终结论来自构建、测试、文件、运行时、PR、发布状态等证据，而不是模型自信程度。
6. 首次使用只需接入模型。读写文件、运行命令、测试等内置工具默认全部可用。

## 3. 目标用户与核心任务

### 3.1 目标用户

- 在终端中完成真实仓库工作的个人开发者；
- 需要 Agent 持续实现、诊断、测试、发布和维护项目的工程团队成员；
- 使用不同 LLM Provider、MCP Server 或项目 Skill，但希望保留一致执行体验的高级用户；
- 希望在 Zed 或 VS Code 内使用 Orion，但不愿牺牲目标、权限和恢复语义的开发者；
- 希望本地数据、权限和外部操作始终受自己控制的用户。

### 3.2 核心任务

Orion Code 优先支持以下工作：

- 理解现有代码库并实施跨文件功能或修复；
- 诊断失败并用可复现证据定位原因；
- 维护测试、文档、配置、迁移与发布资产；
- 运行持续数轮甚至跨会话的项目目标；
- 在明确授权下操作 Git、GitHub、npm、MCP 和本地工具；
- 对完成状态进行逐项验收，而不是只报告“已尝试”。

## 4. 项目级结果

### G1 — 目标忠实度

Orion Code 必须持续以用户定义的最终状态为准，不得为了更容易实现或更容易通过当前测试，
私自缩小、替换或重新解释目标。

必须具备：

- 持久化的目标状态、预算、阶段和完成条件；
- 可更新但不静默改写目标的计划；
- 多轮 continuation 和中断恢复；
- requirement-by-requirement 的完成审计；
- 目标未完成时保持 active，真正受阻时给出精确阻塞条件；
- 目标完成后保存验证证据和最终交付摘要。

### G2 — 安全且可控的自主执行

Orion Code 应尽可能自主完成正常工程步骤，但自主性不能突破用户授权。

必须具备：

- 工具和命令具有统一的风险元数据；
- 只读、状态写入、破坏性、外部发布等动作可区分；
- 破坏性动作默认预览，并要求显式确认；
- 路径、目标、分支、包名和外部资源在修改前被精确解析；
- 所有 renderer 使用同一确认协议，不能由 UI 私有分支绕过；
- 操作结果与返回状态一致，失败不能被包装为成功；
- 敏感信息不会进入日志、transcript、Git 或发布包。

### G3 — 多客户端、单一运行时

TUI、terminal-ui、exec、ACP、Zed 和第一方 VS Code 扩展必须共享同一 Agent Runtime、
Application API、命令语义、目标状态和结构化事件协议。

产品边界：

- **TUI 是默认交互界面和完整 Mission Control 参考实现**；
- 业务语义先在 Application API 和 contract tests 中定义；终端工作流由 TUI 验收，标准
  editor workflow 由 Zed/VS Code 真实客户端验收；
- **terminal-ui 只保留为技术版本**，用于 runtime 协议验证、诊断、兼容性排查和必要回退，
  不再作为与 TUI 并行发展的公众产品界面；
- Print/Text 和 Print/JSON 是自动化边界；
- ACP v1 是 v0.2.0 的稳定编辑器协议边界；Zed/VS Code 只是受控 client，不拥有 runtime；
- **Ink 已废弃**，不再增加功能、修复非关键体验问题或承载新产品语义；在迁移窗口结束后删除；
- UI 负责展示和输入，不复制目标、命令、权限或 Agent 执行引擎；
- Help、palette、completion 和文档应来自同一命令注册信息。

这里的“terminal-ui 技术版本”不代表可以发生运行时语义分叉。它仍需消费共享事件、遵守
相同权限与目标状态，并承担最小 smoke/parity 验证；TUI 保持完整体验参考，editor client
只实现其承诺的标准能力，不能用 UI 便利性制造语义分叉。

### G4 — 可靠的终端原生体验

Orion Code 必须像一个可信赖的开发工具，而不是偶尔可用的演示程序。

必须保证：

- CJK 输入、多行编辑、粘贴、scrollback、resume 和 Ctrl+C 行为稳定；
- 用户输入、Agent 输出和工具活动具有清晰节奏与视觉层级；
- Banner 在不同宽度下保持已确认的几何，不因 ANSI 或 CJK 发生错位；
- Kitty/iTerm 图像协议只在能力探测成功后发送；
- 不支持图像协议的终端必须无乱码回退到像素或文本 Banner；
- renderer 变更必须经过真实 PTY，而不只依赖字符串快照。

### G5 — Provider 与扩展能力可替换

核心执行链不能绑定单一模型厂商或单一扩展生态。

必须保证：

- Provider、Model 与协议显式建模，错误能定位到配置、端点、协议或权限；
- 模型切换、fallback、context window 和用量状态具有一致语义；
- MCP、Skill 和内置工具通过清晰边界接入；
- 扩展不可绕过权限、审计、目标状态和输出协议；
- Provider 或扩展不可用时，系统说明原因与恢复路径，而不是静默降级或虚假成功。

### G6 — 本地优先、可迁移、可恢复

用户数据默认保存在本地，格式和生命周期必须可解释。

必须保证：

- 配置、会话、目标、记忆、artifact 和审计记录有明确作用域；
- 本版数据写入和恢复具有一致性校验与原子提交；确需迁移时采用可验证、可恢复的流程；
- 清理、修复和删除操作默认不破坏源数据；
- v0.4 按全新版本设计，不承担旧配置或旧数据兼容；本版创建的会话、Goal 和证据必须可重启恢复；
- 项目目录、用户目录和 session 数据之间没有隐式串用。

### G7 — 自动化与可嵌入

Orion Code 必须同时是可靠的交互式 CLI 和可组合的工程基础设施；自动化或客户端接入不能
通过复制、简化或绕过主 runtime 获得能力。

必须保证：

- 非交互执行具有稳定的 stdin/stdout/stderr、JSONL、schema、exit code、cancel 和 resume 契约；
- TUI 与 exec 进入同一个 Application API，消费同一版本化 runtime event；
- `orion acp` 使用官方 stable ACP v1，并与 TUI/exec 共用 API、policy、session、Goal 和 event；
- Zed 通过 ACP Registry、VS Code 通过第一方 Marketplace 扩展分发，并保留真实安装 receipt；
- editor client 不保存 Provider 凭据、不加载内部 Agent/native runtime、不复制权限或完成审计；
- App Server/SDK 若在后续 beta 交付，也必须复用该 API；SDK 不得保留 mock 或平行执行路径；
- CI/脚本默认使用最小权限，遇到必须询问的动作时 fail closed；
- 协议、配置和事件支持 capability negotiation、版本迁移和明确的弃用窗口。

### G8 — 最小配置与内置 Coding Agent

**用户只配置模型连接，Harness 提供完整的 Coding Agent 工作流，内置工具默认全部可用。**
核心编码工作流必须随安装包交付，首次使用无需自己拼装 Prompt、工具、Skill、MCP 或预算参数。
配置项多少不能作为能力完整度指标；减少参数后的任务成功率、可恢复性和可诊断性才是验收依据。

#### 用户需要表达什么

- 模型服务、凭据和模型选择：常见服务采用内置协议与能力档案；自定义服务可填写地址和必要协议。
  单服务、单模型使用不要求手工维护重复 ID 与引用，初始化交互生成所需结构。
- 内置工具默认全部启用，无需设置权限模式、工具白名单或逐个开通。已接入并可用的扩展工具采用同一默认策略。
- 外部发布、删除等操作继续按任务中的用户授权执行，工具在当前进程的系统权限范围内运行。
- 真正需要时才添加额外模型、搜索服务、MCP 或自定义 Skill。扩展不可成为基础编码任务的前置条件。

主题、快捷键、推理力度等低频偏好通过已有产品交互按需设置；默认安装可用，不要求用户阅读完整
YAML 才能开始。新增公开参数必须说明不可由内置策略解决的用户需求、实际消费者和验收证据。

#### 当前参数的收敛方向

以下是开发处置目标；当前支持范围仍以 [CLI 配置参考](../cli-guide.md#yaml-配置参数参考) 和代码为准。
清理单位必须细化到子字段及生产读取链，不能按整个配置块直接删除。

| 类别 | 当前入口举例 | 目标处置 |
| --- | --- | --- |
| 连接与模型选择 | `providers`、`models`、`defaultModel`、备用模型 | 保留必要用户意图；内置常见服务档案、生成引用关系；多模型按需展开 |
| 工具权限 | `toolConfirmation`、全局和项目级 `allowedTools` | 退役用户侧工具权限配置，内置工具和已接入的扩展工具默认可用 |
| 执行边界 | `sandbox`、项目授权 | Harness 处理操作级授权与系统隔离，无需在初始化时选择 |
| Agent 执行细节 | `agentLoop.budget`、`subagents` 的轮数、并发、调用与超时数值 | 从日常公开配置移入内置策略，由 Runtime 根据任务及有限总预算调度 |
| 上下文与模型适配 | 输出额度、温度适配、能力声明、压缩触发与重试策略 | 由协议适配器、内置模型档案和统一上下文策略负责；自定义模型仅按需补充必要且确实生效的元数据 |
| 成本与预算 | `models[].cost`、顶层 `cost`、Goal 总预算 | 清理重复价格入口；价格估算内置并标明未知；用户消费／时间约束与安全上限继续有效，可在创建 Goal 时表达 |
| 内部状态 | `userId`、`firstStartTime`、项目最近会话／模型记录 | 与用户编辑的设置分离存储；新数据仍须可靠恢复，不能通过删字段丢失会话语义 |
| 外部扩展与偏好 | `webSearch`、`skills.paths`、`ui`、独立 `mcp.json` | 保留按需入口；内置默认能力；扩展独立维护，不向核心配置不断叠加调优参数 |
| 无效、重复与退役项 | 未接入的子任务逐任务上限、无消费者的 `lastModel`、过期环境变量提示 | 删除公开入口、解析与写入残留、无效帮助和示例；确有独立用户需求的缺口须另行实现并验收后再公开 |

“内置”必须是生产链路真实执行的策略，不是把某个数值改成硬编码后失去约束。必须保证：

- 代码理解、编辑、命令执行、验证、错误恢复、上下文压缩与工具输出管理默认组成同一工作流；
- 子任务委派由 Harness 有界调度，子任务不得绕过父任务的权限、预算与审计；
- 请求输出额度、上下文预算和模型适配使用同一有效能力来源；禁止配置值与实际请求相矛盾；
- Goal 总量限制、用户中断、失败处理和证据要求持续有效；用户只有显式提出目标才进入 Goal 模式；
- 内置策略可在诊断中解释选择及原因，凭据脱敏；诊断开关不能变成另一套隐藏的日常配置契约；
- 不完整的协议或参数不得仅因通过 schema 校验就声称支持；无效字段必须给出准确定位，不能静默忽略。

#### 实施顺序

1. **参数审计**：以当前 [配置参考中的实现边界](../cli-guide.md#校验生效与当前实现边界) 为起点，
   逐字段核对 schema、加载、写回、生产消费者、帮助与测试，形成保留／内置／删除清单。
   元数据被预算使用不等于模型请求已使用；沙箱、额外 Skill 路径等有实际作用的能力不得误删。
2. **收敛策略与状态**：建立统一内置执行策略，分离内部状态，贯通模型请求与上下文预算；
   再删除不必要的公开参数，确保移除参数后生产行为仍受约束。
3. **精简使用路径**：初始化只收集模型连接所需信息，提供可直接使用的最小配置示例。
   从初始化、示例和帮助中移除工具权限设置，错误说明定位到有效入口。
4. **真实任务准出**：从最终安装包创建全新 profile，用最小配置运行真实仓库任务，记录实际
   模型调用、工具执行、验证结果和重启恢复证据，再判断目标是否达成。

v0.4 不增加旧配置迁移器、旧字段别名或旧格式回退。不得为保留历史测试而继续接受无效参数。
安全边界、本版数据恢复和运行时预算仍属于必需能力；不能通过删除对应测试来达成“配置变少”。

#### 完成判据

- 新用户只提供模型连接，就能完成“读代码 → 修改 → 测试／构建 → 审查结果”的真实任务。
  全部内置工具默认可调用，无需配置权限、执行参数或另装核心编码 Skill。
- 保留的每个公开字段均有真实需求、明确作用域与生产消费者；**接受但不生效的公开字段为零**。
  对未支持协议及无效字段，校验与诊断给出一致结论。
- TUI 与非交互入口采用相同的默认工具可用范围。涉及外部发布、删除等操作时，按任务授权执行。
- 最小配置下能通过中断／恢复、上下文压缩、工具失败、预算耗尽和子任务隔离的回归验证；
  不以无限重试、取消预算或扩大权限换取表面成功。
- 自定义模型的请求参数、实际上下文限额与诊断一致；真实 Provider smoke 验证请求与工具闭环，
  不能只用 YAML 解析测试代替。
- 配置示例、初始化、帮助、诊断与 schema 一致；最终 tarball 干净安装、构建、lint、全量测试、
  Node 支持矩阵与适用的真实 PTY 均通过，保留可复核证据。

## 5. 不可破坏的产品原则

以下原则优先于短期功能数量：

1. **目标优先于回合**：一次回复结束不代表项目目标结束。
2. **证据优先于判断**：完成结论必须能指向当前证据。
3. **单一引擎 + 单一产品面**：CLI 是唯一 Agent 引擎与产品交付面；Desktop/Web 冻结归档，
   不为它们复制或保留平行执行路径。
4. **TUI 承载完整 Mission Control**：目标、计划、审批、证据、Diff、恢复全部在终端可完成。
5. **结构化事件**：业务处理器不直接控制 stdout、进程退出或某个 renderer 的 surface。
6. **安全默认值**：无确认不执行破坏性动作；无能力探测不发送终端图像协议。
7. **配置精简、能力内置**：新增公开参数须证明必要性；v0.4 不为旧配置、旧数据增加兼容路径，
   本版数据恢复和稳定协议契约继续验收。
8. **文档不得超前声称**：实验、兼容和条件能力不能被写成无条件稳定能力。
9. **控制面也是产品**：TUI、exec、ACP 与 editor client 的输入、事件、错误和退出语义必须稳定。
10. **真实环境验收**：本地 PATH、真实 PTY、tarball、Registry、Marketplace 和外部状态都是证据。
11. **有效配置**：公开字段必须在生产链路真实生效；内部状态与调度细节不要求用户手工维护。

## 6. 当前基线与主要缺口

### 6.1 已建立的基础

**v0.1.0～v0.1.3 基础（均已发布）：**

- npm 公共包 `@orion-agents/orion-code`、全局命令 `orion`、TUI 默认产品路径与
  terminal-ui/Print 技术边界已建立，Ink 明确废弃；
- v0.1.2 将单 Session/单 Active Goal 接入 shared runtime：类型化 continuation、完成审计、
  evidence ledger、restart/resume 安全恢复和 renderer parity 已成为真实产品能力；
- v0.1.3 建立 sandbox POC、工具允许列表、计划模式权限门、SSRF/API-key 加固、Git 工具、
  模型配置和增量输入基础；
- command registry、结构化 runtime event、Provider/Model Registry、MCP、Skill、Subagent、本地会话/记忆
  和发布检查线已形成。

**当前发布线：**

- npm 当前 `latest=0.1.4`、`next=0.1.7`；registry 精确版本最高为 0.1.7；
- `main@7ef3df1` 的 package version 是 0.1.8，annotated `v0.1.8` tag 指向该提交；
- GitHub v0.1.8 Release 与 npm 0.1.8 尚不存在，因此 v0.1.8 仍是 source/tag candidate，
  不是外部发布完成状态；
- 开始 v0.2.0 前必须显式关闭 v0.1.8 的 publish/no-publish 决策，并把 source、tag、Release、
  npm version、dist-tag 和 clean install 分别留证。

### 6.2 v0.1.6 准出结果

1. **候选不等于发布。** 本次已将最终版本源、merge SHA、tag、npm 和 registry install
   作为分离证据记录。
2. **Goal 必须可控退出。** 模型不能隐式创建 Goal；非用户 continuation 必须有界；审计完成后
   自动退出 Goal 模式，未完成时统一使用 `/goal exit` 放弃，旧 clear 语法不保留兼容。
3. **终端与 shell 信任边界必须一致。** terminal-ui 不执行模型注入的控制序列；seatbelt secret
   deny 锚定 project root；`exec_command` precheck 与执行使用同一 cwd。
4. **发布验证必须来自最终包。** source tests 不能替代 tarball identity、当时支持的 Node 矩阵 clean install、
   native SQLite 路径、Goal 退出路径与脱敏真实 provider smoke。
5. **外部状态保持显式授权。** 本次 merge、tag、GitHub Release、npm `next` 发布都有明确用户
   授权；`latest` 未变更。

<details>
<summary>v0.1.1/v0.1.2 历史候选快照（已失效，不作当前状态）</summary>

**v0.1.1 已关闭：**

- `/target` 与 `/goal` 的 renderer 路由分叉（已收敛到 shared controller）；
- `/clear-history` 名称、输出与持久化不一致（已 deprecate，指向 `/clear`）；
- 命令注册表与静态文档未统一（已加 command contract + 契约测试）；
- 旧 Task/Agent 命令被误以为主执行链（已隐藏 + deprecate）；
- 中英文 README 与实际默认 UI 口径漂移（已收敛 TUI 主产品身份）；
- 对外文档对 TUI/terminal-ui/Ink 的表达不一致（已统一 product/technical/deprecated）。

**仍开放（v0.1.2 发布 Gate）：**

- **Goal 单 Session 闭环已有 pre-commit candidate，但尚未达到发布 GO**——
  RC2～RC15 均为历史、被取代或主动失效的候选。RC15 在 clean 验证后被独立 CR 发现五项缺口并主动
  失效：多目标外部完成聚合、Goal commit 后 cleanup 语义、并行 child scope 隔离、safe-integer fence
  validation 和 stderr flush。RC16 修复这些问题后，又因 unversioned npm、per-package version、shared
  PR/GitHub URL parser 与 Print shutdown rejection 边界被否决；RC17 继续修复后，仍因 legacy
  multi-target npm/PR/release fail-open 和 PR Oxford-comma 解析缺口被否决。RC18 关闭这些缺口后，
  后续对 Goal 存储、controller fail-closed、deletion fence 与 subagent scope 的审查又修改了
  source/package input，因此 RC18 数据只作历史证据，不再代表当前候选。当前 pre-commit
  candidate 保持 external assertion 调用绑定、subagent usage、Goal terminal persistence、
  deletion fence 诊断、renderer 切换连续性与 Print 确定性终止；当前已有聚焦回归、
  build/lint、Node 22 全量回归、预提交双 pack、clean-prefix install 与 identity-bound PTY 证据。
  Node 20/24 当前完整矩阵、full-source coverage、可重放 evidence manifest 与最终 merge artifact 仍待从
  最终提交重建，不沿用 RC18 测试计数、临时路径或包 hash。
  `--ignore-scripts` 安装下 better-sqlite3 原生模块不可用是预期限制，不代替标准安装证据。
  真实 macOS Terminal 因当前控制策略未验证，login-shell PATH 仍找不到
  `orion`；最终 merge artifact、远端 PR/CI/GitHub Release、npm v0.1.2 和发布后安装仍待关闭；
- **project metadata/storage cleanup 的本地安全 P0 实现保持关闭**——RC2/RC3/RC4/RC5
  均保留为 historical invalidated 候选；
  cleanup 路径只 atomic quarantine 并永久保留，不物理
  `rm`、不误报 deleted；vector 绑定 DB identity、完整 canonical rows、safe integers 并在
  `BEGIN IMMEDIATE` 内重验；plan token 为 256-bit process-local single-use，10 分钟过期；
  Node/macOS 无 race-safe directory-relative write 时可写 metadata repair fail-closed 禁用，
  preview 与 `/doctor` 保持只读；两轮独立对抗 CR 首轮发现 verify→rm 窗口与
  bigint 边界，修复后第二轮 APPROVE；
- quarantine recovery/purge lifecycle 以及 `projects/` 下空 quarantine 可能被再次
  quarantine 的幂等性改进归属 P2，不阻断当前数据安全；
- 高影响 Goal 的 preview→confirm→execute 运行时边界已有自动化验证，但其他存储/破坏性命令
  仍按独立版本持续收敛；
- 命令元数据已定义，但 help/palette/completion 尚未完全消费 risk/deprecated 元数据；
- Node 20 clean install 的安全审计已为 0；Ink/React/Yoga 原生与弃用依赖的物理移除由 v0.2 承接。

</details>

### 6.3 目标实现成熟度（现实状态层）

本节区分"北极星声明"与"当前代码现实"，避免滞后声称。成熟度分四档：
**stub**（类型/骨架存在但未接通）、**partial**（主路径可用但有断点）、**functional**（端到端可用但需加固）、**solid**（可发布、有证据、有回归）。

| 目标                      | 北极星声明                                         | 当前成熟度                    | 关键差距                                                                                                 |
| ------------------------- | -------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| G1 目标忠实度             | 持久化目标、跨回合继续、逐项证据关闭               | **solid（单 Session 范围）**  | v0.1.2 已发布并经 v0.1.4 加固；多 Goal/跨 Session 调度仍属 v0.2                                          |
| G2 安全自主               | 统一风险元数据、破坏性预览确认、失败不被包装为成功 | **functional（加固中）**      | tool/sandbox/fork/web/Git 安全门已有广泛回归；command 统一参数/确认和 ACP 权限桥仍待闭环                 |
| G3 多客户端、单一运行时   | TUI/exec/ACP/editor 共享 runtime/目标/权限/事件     | **functional（CLI）；editor absent** | CLI Goal/Research 已共享 runtime；当前无 ACP 实现、VS Code 扩展或真实 client parity                      |
| G4 终端原生体验           | CJK/scrollback/resume/Ctrl+C 稳定                  | **functional（加固中）**      | TUI/terminal/research/Goal PTY 已有回归；每个新 picker/协议入口仍必须重做真实 PTY                        |
| G5 Provider 可替换        | Provider/Model 显式建模、错误可定位                | **functional（effort 缺口）** | registry/fallback/diagnostics/runtime matrix 已有；能力级别和 provider-aware effort wire 尚未建立        |
| G6 本地优先、可恢复       | 数据可解释、迁移可恢复、清理不破坏源               | **functional（加固中）**      | atomic/CAS/quarantine/native ABI 边界已加固；极端 stale-lock 回收与未来 cleanup 边界仍待硬化             |
| G7 自动化与可嵌入         | exec/ACP/editor 共享 runtime、协议和发布证据       | **stub**                      | print 仍实验、SDK query 为 mock；无稳定 exec/ACP、Zed Registry、VS Code extension/Marketplace            |

**关键认知**：G1 仍是使命核心。当前不再是“Goal pre-commit candidate”阶段；单 Session
Goal 已发布。v0.1.5 的重点是不让命令重构、effort 或 ACP 新客户端绕过这条
已稳定的目标/证据/权限链，并把 **Candidate → Merged → Published → Registry/Client verified**
继续作为不可混淆的证据状态。

## 7. 分阶段交付方向

### 阶段 A - v0.1.x：可靠性与语义收敛

目标：让当前 CLI 的公开能力与真实行为一致。

阶段 A 的版本归属如下，不得互相包装或提前透支：

**v0.1.1（已完成、已发布）：命令契约与身份收敛**

- 统一 command contract、目标命令路由和 renderer event 协议；
- 收敛过时、重复和条件命令；
- 将公开体验和新交互收敛到 TUI，固化 spacing、Banner、CJK、resume 和 PTY 回归；
- 将 terminal-ui 收敛为技术参考与诊断回退，只维护关键兼容、runtime parity 和 smoke test；
- 在帮助和文档中明确 Ink 废弃，不再增加功能，并为后续删除建立迁移与回归门槛；
- 统一 README、帮助、版本文档和包元数据；
- 建立 clean install、tarball、真实 PATH 与发布证据链。

**v0.1.2（已完成、已发布）：Goal 骨架端到端闭环**

- 让 v0.1.1 已存在但未接通的 Goal 骨架真正端到端工作（见 6.3 G1 差距）；
- 结构化 continuation（取代 marker 字符串），不污染 transcript；
- `update_goal complete|blocked` 两阶段提交，runtime audit 才能改变终态；
- 逐 criterion 的 completion audit 与证据账本，模型文本不能自封通过；
- session resume 重绑 GoalCoordinator，跨 session 隔离，restart 进入安全恢复态；
- Goal events 接入 shared runtime、view-model 与 TUI/terminal-ui parity；
- 精确 per-turn accounting、预算 preflight 与 stop reason 分层；
- v0.1.1 sidecar 向后兼容读取、corrupt recovery 与回滚。

**v0.1.3（已完成、已发布）：工具、权限与 Provider 加固**

- 完成 sandbox/allowlist/plan-mode/SSRF/Git 工具的主要安全闭环；
- 建立 Provider/Model Registry、fallback 诊断、增量输入和进一步的 TUI 权限交互。

**v0.1.4 发布线（已发布 stable/next，main 仍有 merged-only 修复）：Research-to-Evidence 与维护收敛**

- 结构化 ResearchPacket、受控 Web research、citation/quality 与 Goal evidence boundary；
- 持久化/CAS、provider recovery、原生依赖、运行时矩阵和发布门的系统加固。

**v0.1.5（已发布至 npm next；tag/release 未补齐）：命令控制面与 provider-aware effort**

- 先把 v0.1.4/main 的 merged-only 修复纳入可安装产物，并关闭已知 CI/锁残余；
- 让 help/palette/completion/docs 来自单一 typed command descriptor，handler 不再依赖全局 console capture；
- 建立可验证的 effort capability/adapter/usage 链，对不支持的 provider 诚实不可用；
- ACP 只作复用 shared runtime 的 experimental v1 适配层；只有在权限、取消、恢复、PTY 和
  package/Registry 证据齐全时，才能升格为稳定对外能力。

**v0.1.6（已发布至 npm next）：Goal 控制与发布可信度收敛**

- Goal 创建只接受显式用户授权，自动 continuation 有界；审计完成自动解除 active 绑定，
  `/goal exit` 作为未完成 Goal 的显式清理入口；
- 收敛 migration/native ABI、测试确定性、terminal control sequence 与 shell sandbox cwd 边界；
- 让 memory drift 校验具有真实、显式且有界的 `/memory validate` 运行入口；
- 在最终发布 SHA 上重建 Node 矩阵、coverage、PTY、tarball、clean install 和 provider 证据。

**v0.1.7（已发布至 npm next）：一流 TUI 体验与 Orion Pixel**

- 用 typed Chrome view-model 重构模式、Goal、模型、权限、队列和工作活动的信息层级；
- 将运行中 Enter steering 与 Tab follow-up queue 明确分轴，并接通历史搜索、外部编辑、
  Esc interrupt 和空 Composer 退出；
- 建立 Orion Pixel 终端设计系统与原创“星际小猎人”，同时保证 classic、高对比、NO_COLOR、
  窄屏和 CJK 降级；
- 所有新交互继续复用 shared runtime、权限与 Goal 协议，并由真实 PTY 和最终 tarball 验收。

**范围约束**：v0.1.x 仍只承诺单 Session、单 Active Goal 的可靠性闭环，不提前承诺
v0.2 的多目标、跨 Session 调度或 unattended 后台执行。

**v0.1.8（source/tag candidate，外部发布未闭合）：可靠性修复与 release metadata**

- `main@7ef3df1`、package 0.1.8 与 annotated v0.1.8 tag 已对齐；
- GitHub Release 与 npm 0.1.8 尚不存在；必须先形成 publish/no-publish 决策，不能由 v0.2.0
  规划替代 v0.1.8 的外部交付证据。

退出条件：已发布能力与文档相符；v0.1.x 的 P0 不破坏 G1/G2/G3，并从最终 artifact 重建
Node 矩阵、coverage、PTY、tarball、clean install 和逐渠道发布证据。

### 阶段 B - v0.2.x：Verified Project Agent

目标：先让 Orion Code 的日常编码、安全控制、恢复和自动化达到一流 CLI 的共同底线，再用
Project Goal + Task Graph + Isolated Agents + Mission Control + Evidence Gate + Stable Editor
Bridge 形成可感知的质变；不把一流误解成无边界地堆齐所有扩展协议。

**v0.2.0：跨 Session 的可验证项目执行**

- Goal 从 Session-owned 升级为 project-owned；Session 只代表一次执行尝试；
- 交付 versioned Task Graph、Artifact、Evidence、Approval 和 crash-safe project journal；
- 收敛重复 Agent 栈，提供 Explore/Build/Test/Review 四类角色、受控并行和隔离 Writer；
- 建立 Repository Inventory 与可追溯 context map，发现项目规则、入口、构建和测试命令；
- 统一 Policy/Approval/Sandbox，保护 dirty worktree，并禁止 requested sandbox 静默降级；
- 将 TUI 升级为 Mission Control：first-run、task tree、approval、diff/test/evidence review；
- 稳定 orion exec、JSONL、schema、exit code、cancel、resume 和 CI 契约；
- 稳定 `orion acp` 的官方 ACP v1 stdio 协议，Zed 通过 ACP Registry 正式安装；
- 发布第一方 VS Code Desktop local workspace 扩展，以薄 ACP client 复用相同 runtime；
- 将精确 npm package、Registry/CDN、Marketplace、真实 client install 分别作为发布证据；
- 物理删除 Ink/React 正式路径和 mock SDK，不保留第二条正式 UI、Agent 或 SDK runtime；
- 通过 Atomic Task、Project Mission、安全/恢复、UX/Automation 和 Editor Integration 五层
  执行型评测证明达到发布门槛。

**v0.2.0 preview 边界**

- session/mission fork、自定义 Agent manifest、Project Goal 导入/导出可以 preview 交付；
- beta client 必须共用 Application API、policy 和 RuntimeEvent schema，禁止复制业务逻辑。

**v0.2.x 后续：平台扩展与无人值守运行时**

- App Server/SDK、网络 transport、multi-client lease 和远程认证；
- Streamable HTTP MCP/OAuth、Hooks、Plugin、通用 LSP registry 和新增原生 Provider；
- VS Code Remote SSH/WSL/Dev Container、Web extension、其他 IDE 和专有 Mission Control editor view；
- 多 Goal 并发、目标队列、优先级、DAG 调度、lease/wake/budget 和本地 daemon；
- 通用阶段编排器、远程 worker、团队策略、云同步与远程审计；
- completion/blocked 协议在多目标、多客户端和远程执行下的一致性。

v0.2.0 退出条件：一个非平凡项目目标能够跨至少三个 Session 和一次进程重启，经过
Explore/Build/Test/Review、隔离写入和 Mission Control 审阅后，用当前证据完成或精确阻塞；
TUI、exec、Zed 和 VS Code 对重叠 Goal、Task、权限和 Evidence 产生一致语义；Registry 与
Marketplace 均从公开渠道 clean install 并跑通 permission/cancel/load 旅程。

阶段 B 最终退出条件：上述能力进一步支持稳定嵌入、多 Goal 和无人值守调度，且
unattended/remote 执行不降低本地优先、显式授权和完成审计标准。

### 阶段 C — v0.3+：远程与更多客户端产品化

目标：在 v0.2.0 已建立的 Application API、ACP 和第一方 client contract 上扩展使用场景，
不复制核心引擎。

- 扩展 App Server transport、multi-client lease、backpressure、auth 和兼容策略；
- Zed/VS Code 之外的 IDE、Desktop、Web 或远程 UI 只作为受控客户端；
- 可观察的 task/subagent 树和结构化 artifact；
- 可移植的 MCP/Skill 扩展契约；
- 团队策略与审计能力建立在同一 runtime 上。

v0.2.0 只证明 Zed ACP Registry 和 VS Code Desktop local workspace 的稳定交付，不提前声称
其他 IDE、Desktop/Web、remote workspace、多人并发或团队策略已经成为稳定产品能力。

退出条件：不同客户端对同一 session、目标和权限状态产生一致结果。

## 8. 项目级成功指标

G8 要求用模型连接配置完成真实编码闭环。全部内置工具默认可用，接受但不生效的公开字段为零。

以下指标作为版本和架构决策的共同验收标准：

| 维度         | 成功条件                                                   | 主要证据                                                                                  |
| ------------ | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 目标连续性   | active 目标能跨回合、压缩和 session resume 保持语义        | 状态持久化测试、resume PTY、目标事件日志                                                  |
| 完成可信度   | 每个完成结论都逐项对应成功条件与当前证据                   | completion audit、测试/文件/外部状态记录                                                  |
| 安全性       | 所有破坏性入口无确认时不产生副作用                         | command contract、negative test、审计日志                                                 |
| 交互一致性   | TUI、exec、ACP/editor 对重叠操作产生等价 runtime event     | parity contract、真实 PTY、ACP fixture、Extension Host                                   |
| 安装可靠性   | 公共包可从干净环境安装并运行                               | `npm pack`、registry install、`orion --version`                                           |
| 质量门槛     | 构建、lint、全量测试和聚焦回归全部通过                     | CI/本地日志；覆盖率不低于仓库 70% 指南；仅允许有 owner、期限和明确审批的分支覆盖率 waiver |
| 文档一致性   | README、帮助、配置示例和版本文档不互相矛盾                 | registry 契约测试、文档审计                                                               |
| 可恢复性     | 中断、失败、迁移和清理都有明确恢复路径                     | recovery test、迁移 hash、rollback 记录                                                   |
| 自动化契约   | exec 的 JSONL/schema/exit code/cancel/resume 可稳定进入 CI | protocol fixture、schema validation、shell/CI E2E                                         |
| 客户端一致性 | TUI、exec、Zed、VS Code 共享 runtime、权限与恢复语义       | ACP contract、Zed/VS Code permission/cancel/load parity                                   |
| 编辑器分发   | Zed Registry 与 VS Code Marketplace 真实可安装             | npm/Registry/CDN/Marketplace 分状态 receipt、clean install smoke                          |

不得用总测试数量替代未覆盖的 PTY、破坏性动作、外部发布或真实安装验收。

## 9. Definition of Done

### 9.1 单个功能或修复

只有同时满足以下条件才算完成：

- 行为与项目级目标和当前版本计划一致；
- 所有 renderer 和调用边界均已考虑；
- 正常路径、失败路径和取消路径有测试；
- 对数据、权限、兼容和迁移的影响已说明；
- 用户可见文档与实际行为一致；
- 没有把实验能力描述为稳定能力。

### 9.2 单个版本

版本发布前必须完成：

- `npm run build`；
- `npm run lint`；
- 适用的全量 Jest、契约测试和真实 PTY；
- 目标 Node 支持矩阵验证；
- `npm pack --dry-run` 和 tarball 干净安装；
- 如版本包含 editor surface：ACP schema/stdout/capability contract、Zed Registry install、
  VSIX audit、VS Code Extension Host 与 Marketplace clean install；
- 用户实际终端/PATH smoke test；
- 版本号、Banner、帮助、README、release note 和 npm metadata 一致；
- P0 问题关闭，并有明确的 Go/No-Go 记录；
- 回滚、弃用和迁移路径可执行。

### 9.3 项目目标

不得因为“代码已写完”“测试大多通过”或“模型认为完成”而关闭项目目标。必须：

1. 重新读取原始目标及其所有显式要求；
2. 为每项要求找到权威证据；
3. 将证据判定为完成、矛盾、不完整或缺失；
4. 对矛盾、不完整和缺失项继续工作；
5. 只有全部要求被证明且无必要工作剩余时，才能标记 complete。

## 10. 明确非目标

**v0.4 起冻结（归档，不投入、不复活）：**

- **Desktop Electron 与 Swift 壳**：两次 v0.4.0 尝试均已归档（`codex/v0.4.0`、
  `codex/desktop-electron`），分支保留但不再推进；候选包存于
  `~/ai-project/orion-code.worktrees/_archived-v0.4.0/`。
- **Web Workbench 产品化**：现有 Web/Host 仅作为 CLI 内部兼容面（exec/CI/print 依赖）维护，
  不再新增面向用户的功能与 UI 改观（v0.4.1 桌面 UI 规划作废，归档为历史文档）。

**长期非目标（延续）：**

- 通用闲聊或内容生成产品；自建基础模型或 GPU 推理平台；
- 默认云同步用户代码、会话或记忆；
- 无人监督地执行外部发布、付款、删除或大范围系统修改；
- 为每种 UI 维护独立 Agent 引擎；把 terminal-ui 建设为与 TUI 并行的公众产品；
- 以命令数量、模型数量或 Demo 效果替代可靠性。

## 11. 主要风险与控制

| 风险                        | 控制方式                                          |
| --------------------------- | ------------------------------------------------- |
| 目标被回合式聊天稀释        | 持久化目标状态；每轮重新对齐成功条件              |
| Renderer 行为分叉           | 单一 runtime、结构化事件、parity contract         |
| 高风险命令误操作            | 风险元数据、preview、精确目标、显式确认           |
| Provider 配置误诊为代码错误 | 先验证 config、protocol、base URL 和直接请求      |
| 文档声称超过实现            | 发布前文档审计；条件/实验/兼容状态显式标记        |
| 终端图像输出乱码            | 能力探测、surface 预留、清理和 ANSI/text fallback |
| 本地数据迁移损坏            | copy/verify/hash/atomic switch/rollback           |
| 测试总量掩盖关键缺口        | 单独记录 PTY、安全、安装和外部状态证据            |
| 依赖与 Node 版本漂移        | 明确支持矩阵、干净安装、原生模块 smoke test       |
| ACP/extension/CLI 版本偏移  | capability handshake、兼容矩阵、fail closed       |
| Editor 权限或 Trust 绕过    | 单一 policy、Workspace Trust negative test         |
| Registry/Marketplace 假完成 | npm、PR、CDN、listing、clean install 分别留证      |
| Extension Host/native 崩溃  | thin client 子进程；不加载 Orion native runtime   |

## 12. 决策与文档维护

发生冲突时，按以下顺序决策：

1. 用户明确的当前目标与授权边界；
2. 本项目级目标中的安全原则和不可破坏约束；
3. 当前版本计划与验收门槛；
4. 当前代码、测试和真实运行证据；
5. 历史兼容与实现便利性。

本文档只维护长期方向、边界和项目级成功条件。具体实施任务、排期和版本差异应维护在
`docs/plan/`、issue 或 PR 中，并反向链接到本目标。历史 `docs/mvp/` 文档可保留但不作当前状态源。

以下情况必须更新本文档：

- 项目使命、目标用户或主要产品边界改变；
- 默认客户端或核心 runtime 边界改变；
- 本地优先、安全确认或完成审计原则改变；
- 新阶段取代当前长期交付方向；
- 项目级成功指标被正式调整。

## 13. 关联文档

- [v0.1.0～v0.1.3 已发布历史](../../CHANGELOG.md)
- v0.1.2 Goal 骨架端到端闭环（已完成、已发布）
- [v0.1.4 Research-to-Evidence 计划](../archive/releases/v0.1.x/v0.1.4-plan.md)
- [v0.1.4 发布检查清单](../archive/releases/v0.1.x/v0.1.4-release-checklist.md)
- [v0.1.5 发布收敛、命令、Effort 与 ACP v1 计划](../archive/releases/v0.1.x/v0.1.5-plan.md)
- [v0.1.6 发布检查清单](../archive/releases/v0.1.x/v0.1.6-release-checklist.md)
- [v0.1.8 计划](../plan/v0.1.8-plan.md)
- [v0.2.0 Coding Agent Platform 计划](../plan/v0.2.0-coding-agent-platform-plan.md)
- [Zed ACP 对接调研与更正](../zed-acp-integration.md)
- [Goal evidence and recovery](goal-evidence-and-recovery.md)
- [English README](../../README.md)
- [简体中文 README](../../README.zh-CN.md)
- [Repository Guidelines](../../AGENTS.md)
