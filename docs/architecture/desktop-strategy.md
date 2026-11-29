# Orion Code 桌面端方案调研

> 调研日期：2026-11-27。目标：在「单一 Agent Runtime、桌面只是受控客户端」的项目级约束下，
> 参考 openclaw 桌面端做法，给出 Orion Code 桌面端的落地路径。
>
> 本文保存 2026-11-27 的工程调研。首发平台、实施阶段和验收口径以
> [桌面端项目目标](../goals/orion-code-desktop-目标.md)为准。

## 1. 架构结论

**推荐架构：薄壳 + 共享 Web UI + 独立本地 `orion web` Host。**
最初调研采用 Tauri 跨平台起步作为比较基准。首期方案建议先在 Apple Silicon Mac 用 Swift 和 WKWebView 验证。

理由有三：

1. **架构对齐**：项目级目标 §G3/G7/阶段 C 明确「Desktop/Web 只作为受控客户端、不得拥有 Agent 引擎、
   editor client 不存凭据/不加载 native runtime」。桌面壳必须只做「WebView + 原生能力桥 + 进程监管」，
   Agent Runtime 继续留在 Host 进程——这正是 openclaw 的双壳模式。
2. **复用面大**：orion-code 已有 React Web UI（约 27k 行）、本地 Host（约 17.5k 行）、
   版本化 runtime protocol 与结构化事件（约 52.5k 行 runtime）。桌面端不需要重写三者中的任何一个。
3. **openclaw 已验证可行**：Linux/Windows 用 Tauri v2 壳承载同一套 Control UI，macOS 另做原生壳，
   提供了「一份 Web UI + 多原生壳 + 共享 Gateway」的实践参考。Windows 推荐原生 Hub，Tauri 为后备。

Electron 可以通过渲染层隔离与独立 Host 满足薄客户端原则，部署时需要维护自带 Chromium。
单一引擎与 Provider 凭据约束适用于所有壳技术。

## 2. openclaw 桌面端怎么做（实证）

仓库：`/Users/hope/ai-project/openclaw`，入口 `apps/`：`macos`（Swift/SPM）、`linux`（Tauri v2）、
`ios`、`android`、`macos-mlx-tts`、`shared`、`swabble`。**没有 Electron**。

### 2.1 双壳，一份 Web UI，一个 Gateway

| 平台 | 壳 | 关键证据 |
| --- | --- | --- |
| macOS | Swift 原生 app（SPM） | `apps/macos/Package.swift`、`apps/macos/Sources/OpenClaw/`、WKWebView 见 `DashboardBrowserMessageHandler.swift`、`CanvasWindowController.swift`、`NativeConversationBridge.swift` |
| Linux / Windows | **Tauri v2** | `apps/linux/src-tauri/Cargo.toml`（`tauri 2.12.5`、autostart/deep-link 插件）、`apps/linux/README.md` 标题即 "OpenClaw for Linux and Windows" |
| Windows（推荐） | 原生 Windows Hub | `apps/linux/README.md`：Windows 推荐原生 Hub，Tauri 壳是后备 |
| 共享 Web UI | `ui/` | 所有壳都加载同一套 Control UI |

`apps/linux/README.md` 一句话概括了模式：Tauri 壳「discovers nearby Gateways over Bonjour, installs the
CLI when local setup needs it, delegates local Gateway service management to `openclaw gateway`, opens the
selected Gateway's Control UI, and stays available in the system tray」。

**要点**：Gateway 是独立的 CLI 管理服务（macOS 用 LaunchAgent：
`apps/macos/Sources/OpenClaw/GatewayLaunchAgentManager.swift`），壳只负责启动/连接/托盘/更新，
**不在壳进程里跑 Agent Runtime**。

### 2.2 原生桥是「按能力域划分的薄通道」

JS 侧适配层在 `ui/src/app/native-*`，按宿主能力探测（`window.webkit.messageHandlers.*` 用于 macOS
WKWebView；`window.chrome.webview` 用于 Windows WebView2）：

- 枚举到的 handler：`openclawBrowser`、`openclawGateways`、`openclawNav`、`openclawNotifications`、
  `openclawConversation`、`openclawDeviceSettings`、`openclawLink`、`openclawWindowDrag`、
  `openclawUpdate`、`openclawControlUi`、`openclawNativeEmbedDepth` 等 12+ 个。
- 每个域有独立 TS 文件与配对测试（`native-browser-bridge.ts/.test.ts`、`native-gateways.test.ts`、
  `native-notifications.test.ts`、`native-window-drag.test.ts`、`native-gateway-auth.ts` 等）。
- 消息签名形如 `window.webkit.messageHandlers.openclawBrowser.postMessage(message) -> Promise reply`，
  契约 key 由 `ui/src/app/native-browser-bridge.ts` 单方拥有，Swift 侧注释明确引用它（"Wire keys are
  owned by ui/src/app/native-browser-bridge.ts"）——**单一契约源在 Web 侧**。

这是值得直接抄的模式：**不是一条万能 IPC 大通道，而是按能力域切分、每域可单独测试**。

### 2.3 安全与隔离

- macOS 用 app profile 隔离：`~/.openclaw-<name>`、独立 Keychain services、端口段 20000–59999、
  独立 LaunchAgent label；profile 模式禁用 app relocation / Sparkle 更新。
- 只读浏览器 session 与 dashboard 的 native 命令、认证脚本隔离（Linux README）。
- 凭据由 `native-gateway-auth.ts` 经 gateway-client 的 device token / token / password 协商，UI 只展示
  用户输入的值。

### 2.4 分发

- macOS：Sparkle 更新 + 签名/TCC 权限（`apps/macos/README.md`、`scripts/restart-mac.sh --sign/--no-sign`）。
- Tauri 壳：系统托盘、deep link、autostart、Bonjour 发现、CLI 安装委托。

## 3. orion-code 现状（可复用面）

### 3.1 已经具备的（直接复用）

| 层 | 路径 | 说明 |
| --- | --- | --- |
| Web UI | `web/src/`（约 73 个 ts/tsx，27k 行）、CSS 8k | React 18 + Vite 7；`web/src/api.ts` 用 `fetch('/api/v1/...')` + `EventSource('/api/v1/events')` |
| Wire 协议 | `src/web/protocol.ts`（`WEB_API_VERSION=1`）、`src/runtime/protocol/` | 前后端共享 TS 类型，事件包裹 `WebEventEnvelopeV1` |
| Host | `src/web/server.ts`、`src/web/workbench-controller.ts` | Node http + ws，127.0.0.1:4242，组装 runtime / git / review / file / terminal 服务 |
| Runtime | `src/runtime/product-bootstrap.ts` → `product-orion-runtime.ts` → `agent-loop.ts` | 单一引擎入口；公共 API `src/index.ts` 的 `createOrionRuntime` |
| 服务 | `git-read-model-service.ts` / `git-diff-document.ts` / `git-history-service.ts` / `review-service.ts` / `file-*-service.ts` / `terminal-manager.ts` | 纯投影/服务层，不含 UI |
| 事件 | `src/web/event-hub.ts`（replay）、`agent-runtime-protocol.ts`、`ui-events.ts` | 结构化事件，桌面端可直接消费 |

### 3.2 需要改造的

- `src/web/server.ts`：保留现有浏览器 loopback/Origin/nonce/CSP 契约。新增的桌面私有模式要覆盖页面、
  API 读写、SSE 和终端 WS，先在真实 WebView 验证从同源页面直连的行为。
- `src/web/launch.ts` / `host-daemon.ts`：复用已有前台动态端口和关闭基础。桌面子进程增加机器可读的
  启动、身份验证和回收契约，CLI 保留现有后台模式。
- `web/src/api.ts`：WebView 优先沿用同源 HTTP、SSE 和终端 WS。实测发现不兼容时再评估传输适配。
- `scripts/release/`：新增桌面 artifact receipt（与现有 web-E2E receipt 并列），签名/公证证据。
- `web/vite.config.ts`：复用现有构建目标，按真实 WebView 验证结果决定兼容性调整。

### 3.3 明确禁止复用的

- 桌面壳内新建第二条 AgentLoop / runtime / protocol（单一引擎原则，目标文档 §5、§G3/G7）。
- Provider 凭据进前端或 WebView 可访问 JS（G7：editor client 不保存凭据）。
- `Ink` / `terminal-ui` 当新产品界面（G3：Ink 已废弃、terminal-ui 只作技术版本）。

### 3.4 项目级约束（必须写进实施计划）

`docs/goals/orion-code-项目级目标.md`：G3（:99-119）多客户端共享 runtime/API/事件；G7（:158-172）
自动化不可复制/绕过主 runtime；阶段 C（:413-427）Desktop/Web/远程 UI 只作受控客户端；
非目标（:488-500）禁止每 UI 独立 Agent 引擎、禁止提前扩张 Desktop 产品面。
另：`docs/plan/v0.2.0-coding-agent-platform-plan.md` 明确把 Desktop/Web clients 排除在 v0.2.0 之外。

## 4. 选型对比

| 方案 | 优点 | 代价 / 风险 | 适用 |
| --- | --- | --- | --- |
| **Tauri v2 薄壳** | 共享 Rust 壳，平台 WebView 和原生权限范围可配置 | 各 OS 的 WebView、sidecar 和原生依赖需要分别验证 | Linux/Windows 后续覆盖 |
| **Swift 原生壳（macOS）+ Tauri（其他）** | macOS 可直接使用 AppKit、WebKit 和系统集成，两个壳共享 Workbench 和 Host | 两套壳及相关构建工具链 | 长期平台方案，首期建议 Swift |
| Electron | TypeScript 团队易上手，Chromium 渲染行为一致，可独立运行 Host | Chromium 包体和升级成本，渲染隔离与 IPC 授权仍需落实 | WebView 兼容性有实测阻碍时重评 |
| 纯 PWA / 浏览器快捷方式 | 零壳成本 | 无原生能力（通知/对话框/deep link/tray）、无法做 Gateway 生命周期监管 | 仅作对照，不算桌面端 |

## 5. 实施阶段

详见[桌面端项目目标](../goals/orion-code-desktop-目标.md#3-实施顺序)。先验证自包含 Node、原生依赖和
私有 Host 接入，随后交付单平台可试用应用和真实安装证据。对外 Beta 增加签名、公证与 Gatekeeper 验证。

## 6. 主要风险

1. **Host 生命周期**：桌面壳崩溃或升级可能留下 Host 残留或重复实例。首版用子进程监管和 profile 锁验证，后台服务独立评估。
2. **安全边界被「图方便」削弱**：最容易犯的错是为了让 WebView 跑通而放宽 Origin/nonce 校验——必须新增受控 client 模式而不是关闭校验。
3. **跨客户端语义分叉**：Web 与桌面 UI 若各自维护 session/权限状态会漂移；应共用 protocol 与 event。
4. **版本发布复杂度**：桌面 artifact 与 npm tarball 双轨，release gate 需扩展而非绕过。
5. **付费/模型质量测试**：本次调研未涉及；桌面端不引入新的模型评测义务。

## 7. 参考路径索引

- openclaw 桌面入口：`/Users/hope/ai-project/openclaw/apps/`
  - macOS：`apps/macos/Package.swift`、`apps/macos/README.md`、`apps/macos/Sources/OpenClaw/`
  - Linux/Windows：`apps/linux/README.md`、`apps/linux/src-tauri/Cargo.toml`、`apps/linux/src-tauri/src/`
  - 共享 UI：`apps/shared/OpenClawKit/`、`ui/src/app/native-*.ts`（尤其 `native-browser-bridge.ts`、`native-gateway-auth.ts`）
- orion-code：`docs/goals/orion-code-项目级目标.md`、`src/web/server.ts`、`src/web/workbench-controller.ts`、
  `web/src/api.ts`、`src/runtime/protocol/`、`src/index.ts`、`scripts/release/`
