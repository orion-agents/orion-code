# 稳定 TUI 窄屏缩放验收

Orion 官方基线为 `6f0dd734031fabd3bd0ee86c76a6b2c83c0ee9b1`。真实 PTY 在工具运行时从 42 列缩到 24 列，测试终端会先裁剪旧屏幕，Orion 收到缩放事件后才提交新帧。旧屏幕的活动行仍满足 `Running tools`，但 `Esc` 被裁掉，旧测试会提前判失败。随后提交的完整帧可正常显示 `Esc`。

复用测试终端已有的 DEC 同步帧解析，在接收完整同步帧且其中包含全屏清除时记录重绘。缩放断言等待一次新的完整重绘，再检查活动行仅有一处、按键提示可见、输入框仍可编辑。使用现有超时预算。产品渲染由当前 Runtime 负责，改动范围为 PTY 验收。

在同一真实 CLI 和脚本 Provider 下，延迟 24 列缩放后的进程继续执行，固定制造旧帧先可见的窗口。对比旧脚本失败与候选成功。另验证半包、增量帧和完整重绘的计数，复跑标准 PTY 冒烟及 Jest。

Codex 官方主线 `8b7448bd1489ccff187abb4d59a35809f9fd020d` 和稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 都用给定终端尺寸下的重排结果做断言。Orion 的真实 PTY 测试额外等待该重排对应的实际输出。 [Codex 主线重排测试](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/tui/src/app/resize_reflow_tests.rs)
