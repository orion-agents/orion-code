# v0.4.0 归档索引 — 两次尝试

> 归档日期：2026-11-29。两轮 v0.4.0 桌面端尝试均已结束并归档；下一迭代为
> [v0.4.1 规划](../v0.4.1-plan.md)。

## 尝试一 — Swift 原生壳（已归档）

- **分支**：`codex/v0.4.0` @ `0472c5e`（已推送 origin，无 PR/合并/tag）
- **形态**：Swift 原生壳 + 复用 Web Workbench + 独立受管 Host（macOS arm64）
- **交付报告**：分支内 `docs/plan/v0.4.0-delivery-report.md`，证据 `docs/plan/evidence/v0.4.0/`
- **归档理由**：验证了「原生壳 + 受管 Host」架构可行后，v0.4.0 后半程转向 Electron
  路线（更快的打包复现、web 工程复用、跨平台预留）。Swift 壳的工作全部保留在该分支，
  不再推进。

## 尝试二 — Electron 壳（本分支，v0.4.0 终态）

- **分支**：`codex/desktop-electron` @ 本报告头部标注的 HEAD（已推送 origin，无 PR/合并/tag）
- **形态**：Electron 37 壳（受管 Host + context-isolated 桥）+ 复用 Web Workbench
- **交付报告**：`docs/plan/v0.4.0-electron-delivery-report.md`（同目录），证据
  `docs/plan/evidence/v0.4.0-electron/`（m0/m1/m2/m3）
- **状态**：**交付完成**——打包候选、桌面全流程验收、真实 Provider（阿里云千问）
  实测、三处产品缺陷修复；后续见 v0.4.1 规划。

## 主工作区遗留文档快照（本目录）

`archive/v0.4.0-attempt1/` 下四份文件是主工作区 `/Users/hope/ai-project/orion-code`
中 **2026-11-29 14:48-14:57 的工作版**（较 `codex/v0.4.0` 分支已入库版本新 36-162 行）：

- `v0.4.0-plan.md`、`desktop-strategy.md`、`orion-code-desktop-目标.md`、`orion-code-项目级目标.md`

主工作区原件保持未跟踪状态未动（scope discipline）；本快照保证规划演进不丢失。
