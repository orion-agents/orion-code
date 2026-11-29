# Orion Code 桌面产品规划（Goal 模式）

> 状态：路线已定，待实现。2026-11-29。
>
> 决策：桌面优先。在 `orion-code` 同仓开发，采用 **Electron + 共享 React Workbench + 独立本地 Orion Host**。桌面和手机的产品名统一为 **Orion Code**。
>
> 上游：[项目级目标](orion-code-项目级目标.md) · 首期实施：[v0.4.0 Electron 计划](../plan/v0.4.0-plan.md) · [Electron 架构与验证](../architecture/desktop-strategy.md)

## 1. 项目目标

交付一个可在 Apple Silicon Mac 上独立安装、能够日常使用的 **Orion Code**。用户从 Finder 打开应用，选择真实本地项目、确认模型已就绪、描述目标与验收条件，然后在同一个工作台跟踪 Agent、审批工具、检查 diff 和完成证据。退出或中断后，可以回到同一会话和 Goal 继续工作。应用随包启动自己的 Host，用户无需预装 Node/npm 或 Orion CLI。

首批用户是希望把 Orion Code 当作桌面主入口的本地开发者。首个交付用一条真实编码任务衡量体验。窗口能打开、React 能渲染、会话能创建属于技术验证，日用版以安装后的完整工作流和恢复证据为准。

## 2. 产品范围

| 入口 | 产品职责 |
| --- | --- |
| **桌面端** | 主交互入口。首发 Apple Silicon macOS，提供项目和会话、输入与流式对话、Goal 进度、工具审批、diff、暂停和恢复。系统目录选择、菜单、快捷键与退出提示由 Electron 壳承担。 |
| **Web** | 同一套 React Workbench 的浏览器入口。共用界面组件、状态和核心工作流，目录选择和窗口级操作按宿主能力适配。 |
| **CLI/TUI** | 继续服务终端用户、诊断、脚本和会话恢复，承担共享 Runtime 的兼容验收。桌面主流程的体验优化优先纳入 Workbench。 |
| **Windows / Linux** | 延用同一个 Electron 壳和 Workbench。Mac 日用候选通过后按平台建立安装包、原生依赖和行为验收。 |
| **手机端** | 后续复用 Orion API 和业务语义，独立验证移动界面与受控连接。 |

首个日用版的边界为本地工作区、单机使用和按顺序交接会话。远程 Host、多个客户端并行写同一 profile、自动更新、托盘、deep link 和编辑器集成进入后续规划。

## 3. 交付顺序

| 阶段 | 交付 | 退出条件 |
| --- | --- | --- |
| **M0 Electron 安装验证** | 在独立 worktree 添加 `apps/desktop/electron/`，打出最小 macOS arm64 `.app`。从 Finder 启动包内 Host，加载同一 Workbench，验证 HTTP、SSE、终端 WebSocket、SQLite 和实际 PTY 输入输出。 | 拿到可复现的安装包，以及包内 Host、私有连接和退出回收的实测证据。记录实际平台、工具链、启动耗时及包体积。 |
| **M1 桌面日用交互** | 优先打通选目录、Provider 就绪、首次发送、工具审批和变更检查。支持清楚的启动、等待审批、失败、中断及恢复状态，验证中文输入法、多行编辑和焦点。 | 从真实桌面安装产物跑通编码任务。Provider 缺失或发送失败时可见原因和恢复入口，未发送内容仍可编辑。 |
| **M2 Goal 与恢复** | Workbench 提供创建 Goal、看进度与证据、暂停及恢复的主路径。沿用现有权限、审计与持久化。完成 Host 重启和桌面/Web/CLI 顺序交接测试。 | 同一个 Goal 经暂停、退出、恢复和完成审计后仍可追溯。缺失关键证据时保留待完成状态，有副作用的工具请求在重连时未重复执行。 |
| **M3 本地日用候选** | 在声明支持的干净 Apple Silicon Mac 或 macOS VM 上安装候选包。重走下方完整验收，保存候选和证据。 | 所有首期完成条件通过，源码 SHA、安装包摘要和验证记录可对应。 |

首期以 v0.4.0 为目标版本。M0 从确认过的 `origin/main` 建独立 Electron worktree。`codex/v0.4.0@6f2d434` 是旧 Swift 候选的技术基线，已经证明过包内 Node、Host 启停和基础 GUI 会话恢复。逐项审查可复用的 Host 启停、原生依赖打包和会话恢复修复，再经相应测试纳入 Electron 路线。该候选中的首次编码工作流、桌面访问边界与干净装机仍需新产物实测。

## 4. Goal 完成条件

| 条件 | 通过标准 | 证据 |
| --- | --- | --- |
| **安装可用** | 从可归档安装包启动 Finder 中的 Orion Code。在无全局 Node/npm/Orion 的干净环境验证，应用启动包内 Host，可显示自身与 Host 版本。 | 源码 SHA、包 SHA-256、OS/CPU、App/Electron/Node/Host 版本、Finder 操作记录。 |
| **完整编码闭环** | 选择并确认实际 Git 工作区，确认模型状态，输入并提交任务，收到流式响应。拒绝工具操作后文件与索引保持原样。明确批准后能核对真实写入、diff 与验证结果。 | 本地固定响应 Provider 的安装包 E2E、临时 Git 仓库 diff 和测试日志；另用一条代表日常工作的仓库任务走查交互。 |
| **Goal 与证据** | 从桌面创建含可核查条件的 Goal。展示进度、审批、暂停、恢复和审计结果。先验证证据缺失时仍未完成，再补实测证据，看到逐项结论与完成记录。 | Goal ID、会话 ID、运行时状态、条件到证据的映射、完成记录。 |
| **恢复和一致性** | 正常退出、Host 异常退出及重复启动均实测。加载同一会话与 Goal，明确显示在途状态，获准后可继续。用隔离 profile 顺序在桌面、Web、CLI 核对共享历史、权限与 Goal。 | 进程检查、同一会话 ID、恢复前后状态、无重复副作用的检查记录、共享契约测试。 |
| **桌面连接与密钥** | 正常启动的应用可使用所需接口；无桌面会话的客户端无法读取私有数据、写入、订阅 SSE 或接入终端。原生能力限于规定的入口。Provider 密钥和连接凭据从渲染进程可读状态、URL、日志及持久化证据中隔离。 | Host 和 IPC 契约测试、实际 Electron 装包验证、既有 Web 安全回归结果。 |

通过上述条件后交付本地候选。自动验证使用隔离 profile 和[本地 Provider fixture](../../tests/e2e/fixtures/openai-provider.ts)。实机和自动化记录区分通过、失败和未执行。当前构建证据不足时，Goal 保持进行中或记录具体阻塞。运行时按共享的 Goal 完成审计处理。 [Goal 与恢复原则](goal-evidence-and-recovery.md#completion-evidence)

## 5. Goal 模式执行入口

> **目标**：依据本文件，在 `orion-code` 的独立 Electron worktree 中，交付可独立安装的 Orion Code Mac 桌面日用候选。复用共享 React Workbench、独立 Orion Host 和现有 Goal/权限/事件链路。先完成 M0，按 M1–M3 持续实现、测试和修复。对照「Goal 完成条件」逐项提交可复现证据。常规修复自行推进；涉及产品目标变更、真实环境阻塞或外部操作时，记录证据和所需决定。

若由 WorkBuddy 执行，使用上述目标开启一项独立开发任务。源码实现、测试、README 候选说明和本地候选构建属于开发阶段。推送、PR、合并、tag、npm 发布、使用发布签名与对外分发按各自授权执行。公开 macOS 包需完成 Developer ID 签名、公证和真实下载后的安装验证。 [Apple 公证要求](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution)
