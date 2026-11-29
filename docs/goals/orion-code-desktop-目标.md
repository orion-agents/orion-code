# Orion Code 桌面端项目目标

> 2026-11-29 方案评估。沿用已确认的 OpenClaw 三层架构与长期双壳方向。本次建议调整首发范围和实施顺序。
>
> 目标依据见[项目级目标](orion-code-项目级目标.md) G3、G7 和阶段 C。背景见[桌面架构调研](../architecture/desktop-strategy.md)。

## 1. 首期目标

桌面端和手机端统一使用产品名 **Orion Code**。

交付一个可在干净的 Apple Silicon Mac 上从 Finder 安装并启动的 **Orion Code 桌面端本地预览版**。用户选择本地项目后，可以创建或打开会话、看到流式进度、响应工具授权、查看实际工作结果，并在重启后继续使用已保存的会话和目标。应用随包提供 Node、Orion Host 和 Web UI，用户无需预装 Node/npm 或 Orion CLI。

首批用户是已经使用 Orion Code、希望在窗口中操作现有项目的开发者。典型任务是在一个本地仓库开启编码会话，核对 Agent 的工具请求与文件变更，下次打开应用继续同一个任务。首发优先 Apple Silicon Mac 是本次建议，依据是现有开发和验证环境以及单平台交付成本。最低支持 macOS 版本由打包验证确定，并在预览包中标明。

首期完成以安装产物和验收证据为准。对外 Beta 在同一产物流程上增加 Developer ID 签名、公证和 Gatekeeper 验证，作为下一道发布门槛。Linux/Windows、Intel Mac、后台常驻、通知、托盘、deep link、自动更新、远程 Gateway、Keychain 迁移和 Orion Studio 集成列入后续评估。

## 2. 技术决策

**Swift + WKWebView → 共享 React Workbench → 独立本地 Orion Host → 现有 Agent Runtime。**

- **原生壳**建议放在 `apps/desktop/macos/`，负责窗口、应用启停、Host 子进程监管和启动失败反馈。首版使用系统标题栏和 Dock，优先复用现有 macOS 目录选择流程。若实际应用的目录选择体验需要 Swift 接管，增加 `NSOpenPanel`，路径仍经 Host inspect 和用户确认后生效。
- **Workbench**由同一 Host 提供静态产物和 API，优先让 WKWebView 以同源方式直连 Host，验证现有 fetch、SSE 和终端 WebSocket。协议沿用 `WEB_API_VERSION=1`，已有 Web API、Workspace、Session、Goal、审批、Git 和文件服务由 Host 继续提供。出现 WebView 兼容性缺口时再评估最小传输适配。
- **Host**复用 `startOrionWebServer` 及现有 Workbench controller，增加桌面私有启动模式。桌面使用可配置的预览 profile，复用现有配置和数据格式。权限、审计、Goal 和会话持久化由同一 Runtime 实现。将启动控制消息限定在父子进程之间，桌面壳可按版本识别 Host。

现有 `orion web --port 0 --no-open` 具备前台启动和动态 loopback 端口基础。CLI 后台模式继续沿用原生命周期。桌面 Host 就绪后通过结构化消息报告实例 ID、端口和版本，壳核对该进程身份及协议兼容性。用户退出应用时回收该进程和受管 PTY，有在途任务时明确提示。Host 意外退出时恢复连接和已落盘记录，进行中的操作按 Runtime 恢复语义显示。

### 选型取舍

| 路线 | 判断 |
| --- | --- |
| Swift + WKWebView | 符合 macOS 原生壳决策，首版只维护一个壳。优先验证 WKWebView 的三种传输、Finder 环境和内置 Node 的签名可行性。 |
| Tauri v2 | 保留为 Linux/Windows 路线。复用相同 Host 契约，按首个目标 OS 和 CPU 架构验证 system WebView、sidecar、原生模块和安装包。若首批用户改为 Linux/Windows，先选其中一个平台实施。 |
| Electron | 也能实现隔离的薄壳。部署 Chromium 增加包体和升级成本，现阶段沿用已定原生壳路线。Swift/WKWebView 验证遇到无法解决的阻碍时，按具体证据重新评估。 |
| Orion Studio | 基于 Zed/GPUI 的独立编辑器，可在后续作为协议客户端接入。共享 Workbench 的桌面应用继续在 `orion-code` 源仓交付。 |

OpenClaw 提供的是三层架构参考。它目前也有 Windows 原生 Hub，平台矩阵按 Orion Code 的用户和维护成本确定。 [OpenClaw Linux/Windows 文档](https://github.com/openclaw/openclaw/blob/main/docs/platforms/linux.md) · [Tauri sidecar 文档](https://v2.tauri.app/develop/sidecar/) · [Electron 进程隔离](https://www.electronjs.org/docs/latest/tutorial/sandbox/)

## 3. 实施顺序

| 阶段 | 交付与退出条件 |
| --- | --- |
| **P0 技术验证** | 从确认的上游 SHA 搭建最小 Swift + WKWebView 应用。由 Finder 启动随包 Node/Host/UI，验证 `better-sqlite3`、`sqlite-vec` 和 `node-pty` 在目标 OS/架构可工作。完成同源 fetch、SSE、WS 和桌面连接鉴权试验，记录冷启动、包体、Git/PATH 等系统依赖及最低 OS 版本。用实测确定打包、连接和签名路径。 |
| **P1 可试用桌面应用** | 完成应用启动、异常提示、目录选择与确认、会话闭环和凭据配置引导。把私有 Host 鉴权、退出和崩溃恢复纳入同一阶段交付。用隔离 profile 和现有本地模型 fixture 回归，普通 `orion web` 路径同时通过既有契约测试。 |
| **P2 本地预览验收** | 在声明支持的干净 Mac 或 macOS VM，从安装包安装并运行真实 WKWebView。完成下节验收，保存源码、构建和运行证据。CLI 和 Web 的常规发布流程继续独立。 |
| **对外 Beta** | 提前核对 Apple Team 和 Developer ID 可用性。对应用和内置可执行组件完成签名与 Hardened Runtime 验证，公证并附加票据，复测下载产物的 Gatekeeper 行为。可使用签名的 `.dmg` 分发，自动更新单独验收。 [Apple 公证文档](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) |

P0 如果未通过，保留实测结果并按失败点处理。打包失败优先验证 Node 版本和原生模块布局；连接失败优先定位 WebView 的实际传输及访问控制差异。通过 P0 后再扩展界面和原生能力。

### 连接与凭据边界

- 桌面监听仅绑定 `127.0.0.1`。现有 `Host`、`Origin`、mutation nonce 和 CSP 继续生效。现有 `/health` 和 Web nonce 可用于原有用途，桌面进程识别和私有数据访问由新增契约承担。
- 私有桌面会话需要覆盖页面入口、bootstrap、API 读写、SSE 及 WS 升级。P0 优先验证原生侧建立短期、实例绑定的 HttpOnly 会话，使用隔离的 WebView 数据存储并锁定导航。连接票据通过受限的原生通道交接，避免出现在 JS、URL、日志和持久化文件。Cookie 的隔离与重启失效要在真实 WKWebView 验证。应用只在当前 Host 来源和主 frame 调用有明确范围的原生能力。
- Provider 凭据继续由 Host 通过现有配置解析，Workbench 只展示配置状态。预览版提供已有配置的使用路径，以及缺失或无效配置的定位和修复入口。以 Finder 启动实测凭据解析和工具路径。测试使用隔离 profile 和本地 fixture，排除机器已有模型凭据的影响。

## 4. 首期验收

| 验收项 | 可复现的通过条件 |
| --- | --- |
| 安装和首次启动 | 从可归档的 `.app` 分发包安装。在无全局 Node/npm/Orion 的测试环境中从 Finder 启动、打开 Workbench、选择并确认目录。应用内显示实际所用 Host 版本。验证缺少可选系统工具或 Provider 时，能看到对应反馈和可操作的配置入口。 |
| 工作流 | 用现有固定响应的本地 Provider fixture，在临时 Git 仓库完成「建会话 → 流式对话 → 显示工具授权 → 拒绝后无文件副作用 → 授权后验证实际文件和可见 diff」。验证 Goal 状态和会话历史，终端完成一次真实 PTY 输入输出。 |
| 恢复 | 刷新、退出再启动、Host 异常退出和重复打开应用均实测。同一桌面 profile 仅有一个受管 Host。重启后用新连接取快照，历史和已保存 Goal 可见，未完成操作显示中断或待恢复。确认恢复期间有副作用的工具调用未重复执行，新一轮请求可正常完成。 |
| 客户端一致性 | 用隔离测试 profile 验证桌面、Web 和 CLI 顺序交接同一会话 ID，核对可共同读取的 Goal、历史和权限结果。复用相同 fixture 检查授权与事件语义。桌面首期验收止于顺序使用，项目级阶段 C 的并发和远程场景另行验证。 |
| 本地访问控制 | 无桌面会话的客户端无法读取私有 bootstrap、会话或事件，也无法写入或加入终端 WS。拒绝外部导航、无权限原生调用和重启后的失效票据。保留现有浏览器安全测试，确认 Provider 密钥和桌面票据从生产 UI 与发布证据中隔离。 |
| 产物证据 | 记录源 SHA、Host/Node 与 Web API 版本、OS/架构、产物 SHA-256、自动测试结果、安装运行记录及限制。按现有 receipt 约定保留桌面证据，等对外 Beta 门槛通过后再标注可分发。 |

## 5. 已核对的实施基线

2026-11-29 核对本地 `main@a054c44`（package 0.3.52）、远端 `main@5a6d51f`（package 0.3.67）和 npm `latest=0.3.66`（tag `v0.3.66` → `0c04f5a`）。以实施时的上游 SHA 建独立工作区，分别记录源码、安装包与公开发布状态。

- [Host](../../src/web/server.ts)和[前台启动](../../src/web/launch.ts)已有动态端口、loopback、`/health` 和优雅关闭。`/bootstrap`、SSE 及读取接口的边界与 mutation nonce 不同，桌面需完整验证私有连接。
- [Web API client](../../web/src/api.ts)已有 fetch、EventSource 和 WebSocket。[目录选择](../../src/web/native-directory-picker.ts)已有 macOS 实现和 Workspace 确认路径。
- [依赖清单](../../package.json)包含本机模块。现有 [Playwright 配置](../../playwright.config.ts)使用 Chromium/Chrome，桌面需要真实 WKWebView 和安装产物证据。[Provider fixture](../../tests/e2e/fixtures/openai-provider.ts)可用于可重复验收。
- `5a6d51f` 上的 Web API、Host、SSE、终端 WS、Workspace Picker 基线通过 5 组共 56 项 Jest 测试，使用测试 fixture。
- 本机 Apple Silicon 的 Command Line Tools 已通过 AppKit/WebKit 最小用例的 Swift 类型检查。默认 Xcode 工具链有许可阻塞，完整应用构建、Developer ID 和公证须在对应环境实测。
