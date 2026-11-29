# Orion Code Electron 桌面架构

> 决策日期：2026-11-29。交付阶段和验收以[桌面产品规划（Goal 模式）](../goals/orion-code-desktop-目标.md)为准。

## 1. 架构

```text
Electron Main（窗口、系统能力、Host 启停）
  ├─ 隔离的 Electron Renderer ── 共享 React Workbench（web/）
  └─ 受管本地 Orion Host 子进程（src/web/）── 共享 Agent Runtime（src/runtime/）

orion web     ── 浏览器运行同一份 Workbench ── Orion Host
orion CLI/TUI ── 共享 Runtime、会话、Goal 与权限契约
```

| 位置 | 职责 |
| --- | --- |
| `apps/desktop/electron/` | Electron 主进程、窄 preload 接口、窗口与目录选择、启动诊断、Host 监管、桌面构建入口。 |
| `web/` | 一份工作台。共用输入、会话列表、Goal、审批、diff 和主题。选择本地目录等能力通过宿主适配处理，浏览器沿用 Host 的入口。 |
| `src/web/` | 复用现有 Web Host、API 和事件通道，新增由应用持有的私有桌面模式。Host 仍决定访问权限、工作区激活和状态。 |
| `src/runtime/` 与持久化服务 | 统一执行、Goal 验收、会话状态、权限决策和审计。 |
| `scripts/release/` | 按目标 OS/架构组装桌面包，记录版本、哈希和验证证据。 |

DeepSeek Harness 官方桌面端用 Electron 启动私有 Host，加载打包的同一 Web 应用，并由桌面层接入菜单、目录选择和关闭处理。Orion 复用这一分层，桌面和 Web 的核心交互同步迭代。Electron 内置 Chromium，因此需要维护 Electron 版本、包体、系统能力差异和每个平台的分发证据。 [DSH 桌面方案](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/apps/desktop/README.md#L34-L48) · [Electron 进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model)

## 2. 首期实现边界

### 运行时和打包

- Electron 主进程使用包内固定版本的 Node 启动 Orion Host 独立子进程。通过私有控制通道完成就绪、实例校验、协议版本核对和有界关闭。桌面退出只回收自己的 Host 与 PTY，并在有任务进行时给出提示。
- 沿用现有 `WEB_API_VERSION=1` 和 HTTP、SSE、终端 WebSocket 的核心契约。启动控制消息独立版本化。独立 Node 进程加载 `better-sqlite3`、`sqlite-vec` 和 `node-pty`，按实际 Node ABI、目标 OS 与 CPU 验证包内运行。
- 桌面以隔离 profile 启动，支持现有配置格式。首次会话作用域取自经 Host 校验且用户确认的项目目录。打包资源目录只用于应用资源。区分用户项目、Host 进程和工作台窗口各自的生命周期。 [现有启动入口](../../src/web/launch.ts) · [Workbench Host](../../src/web/server.ts)

### 连接和权限

- 应用加载包内可信工作台，Renderer 启用 sandbox 与 context isolation，关闭 Node integration。Preload 仅开放明确的桌面能力，主进程验证调用来源与参数。外部链接由系统浏览器打开。 [Electron 安全文档](https://www.electronjs.org/docs/latest/tutorial/security)
- Host 默认监听动态 loopback 端口。桌面连接在首个安装包阶段验证，覆盖私有 bootstrap、API 读写、SSE 和终端 WS。应用侧连接凭据留在受信任的进程和实例范围，Provider 密钥由 Host 解析，工作台显示状态。
- 桌面连接方式在 M0 以包内实测收敛。现有桌面候选只提供基础握手和运行对照。若采用主进程代理或应用私有 scheme，验收范围包含流式事件、终端双向通信、连接过期与重启后的重新引导。普通 Web 的现有 Host/Origin/nonce/CSP 契约也进入回归。

### 工作台一致性

- 共享的 API、组件和状态覆盖同一个目标流程，包含项目选择、模型就绪、消息发送、工具审批、diff、Goal 证据和恢复。菜单、窗口和系统目录选择由 Electron 接入。当前 React Workbench 用作演进基线。
- 浏览器端和 Electron 分别运行核心工作流。Desktop 文件权限、Host 生存期、终端和安装行为由目标 OS 实测。首发 Apple Silicon macOS，Windows 与 Linux 复用壳代码并各自验证安装器、路径和原生模块。

## 3. 迁移基线

- 以最新核对的 `origin/main` 为实施基线，新增独立 Electron worktree。旧 `codex/v0.4.0@6f2d434` 提供历史对照，可从该提交查看 Swift/WKWebView 原型和交付报告。
- 复用前先分别验证旧候选中的 Host 生命周期、包内原生依赖和 v2 会话恢复修复。桌面凭据隔离、首次编码闭环和干净装机作为 Electron 候选必验项。
- 新架构的完整验收来自 Electron 安装产物和实际工作流。CLI/Web 发布证据继续使用仓库现有门禁；对外桌面包按各平台要求完成签名与分发验证。
