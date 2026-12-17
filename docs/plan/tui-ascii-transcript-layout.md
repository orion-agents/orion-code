# Runtime 计划｜加快 TUI 长命令输出排版

Orion 官方基线 `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。TUI 打开完整命令输出或重新按宽度排版时，会把每个字符送入字素分割和单元格宽度计算，纯 ASCII 长行也走这条路径。Codex 会为超长行缩减展示处理，最新主线也为 Bash 长 token 选择低成本呈现。对照 [官方 main](https://github.com/openai/codex/blob/88157066aad9ea246dda3a4c3e2efa13bf3cbc64/codex-rs/tui/src/render/highlight.rs#L760-L779) 与 [稳定版 0.178.0](https://github.com/openai/codex/blob/1009efd55b938f3e7c7e04d2ca19e4e54b2d389d/codex-rs/tui/src/render/highlight.rs#L660-L677)。

- 对只含可打印 ASCII 和换行的文本直接按终端列切片。保留样式、空行、前缀以及整行输出。含 Unicode 的文本继续走现有字素路径。
- 在 Node 22 下通过生产排版入口比较官方基线与候选。固定长行、含 ANSI 的多行输出、混合 Unicode 和三种窗口宽度。基线与候选的样式行摘要必须一致，记录每种输入的时长，不设固定的 CI 时间阈值。
- 运行真实起动的 TUI PTY，复验长输出、历史、窄窗口与工具运行中拖动。跑全量回归。
