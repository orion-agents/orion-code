# v0.4.0-cli M4 — 本地部署 v0.4.0

> 后续复核：本页保留 2026-11-29 的本地部署事实，不代表完整 M4 准出。
> 2026-11-30 审查发现发布链、锁与 YAML 问题；修复及本轮复验见
> [review-fixes](review-fixes.md)，正式候选仍须冻结后独立验收。

> 日期：2026-11-29。分支 `plan/v0.4.0-cli` @ `90784ce`。
> 结论：**v0.4.0 已本地部署并验收通过**。全局 `orion v0.4.0`（含 4 项 M3/M4 修复）在
> 干净登录环境、默认 profile、真实工作 Provider 下完成任务；lock 雪崩缺陷已修复。
> 发布收据契约（Web→CLI）转接仍是合并/tag/发布前的准出项。

## 1. 版本统一（0.4.0）

| 文件 | 变更 |
| --- | --- |
| `package.json` / `npm-shrinkwrap.json`（顶层+root） | `0.3.67` → `0.4.0` |
| `tests/coding-task-eval.test.ts:65` | packageVersion pin → `0.4.0` |
| `CHANGELOG.md` | 新增 `[0.4.0] — CANDIDATE (local deployment)` 条目（candidate 口径：未 tag/未发布） |
| `README.md` / `README.zh-CN.md` | 头部状态改 v0.4.0 CLI-only；安装 pin `@0.4.0`；README.zh-CN 配置引用 `orion.yaml` |

## 2. 构建与安装

- `npm run build` exit 0 → `npm pack --ignore-scripts` → `orion-agents-orion-code-0.4.0.tgz`（1.4M，723 文件）
- `npm install -g ./orion-agents-orion-code-0.4.0.tgz` exit 0
- `command -v orion` = `/Users/hope/bin/orion`（wrapper → nvm v22.22.3 全局包）
- **`orion --version` = `orion v0.4.0`** ✓（此前全局是 v0.3.17）

## 3. 验收（干净登录环境 + 默认 profile + 真实工作 Provider）

```
env -i HOME=$HOME PATH=<nvm22.22.3+system> /Users/hope/bin/orion -p "回复：v0.4.0 部署验收通过"
```

- exit 0；真实 qwen3.8-flash 回复"v0.4.0 部署验收通过 ✅"并自查了工作区 git 状态。
- `orion doctor`：Config / LLM / Provider Config（qianwen-token-plan + 真实 endpoint）/ Proxy 全绿。
- 默认 profile `~/.orion-code/orion.yaml`（v0.4 全新重建）为生效配置。

## 4. 部署过程中发现并修复的锁系统缺陷（`90784ce`）

一次 SIGKILL 导致 **1134 个孤儿锁**、每次后续 `orion -p` 撞锁超时的雪崩。三个交互缺陷：

1. **死主 PID 的孤儿锁要等 30s stale 宽限，而等待者 2s 超时**——数学上不可恢复。
   修复：死 PID 是确定性孤儿证据，立即回收；30s 宽限仅保留给活 owner。
2. **同进程重入死锁**：resume 路径对同一 session 锁嵌套获取 → 加进程内重入表。
3. **锁路径未规范化**：`/var/folders` → `/private/var/folders` 符号链接使同进程以两个
   路径字符串操作同一物理锁 → realpath 规范化。

回归测试：`tests/file-lock-recovery.test.ts` 新增 2 例（死 PID 立即回收 <2s、嵌套获取），
file-lock 系 16/16 pass。

## 5. 环境限制（外部，非产品缺陷）

**WorkBuddy/CodeBuddy shell 向所有 node 进程注入 `node-safe-delete-shim`**（改道
`unlinkSync` 到废纸篓）。该环境下 orion 的锁释放/清理被 shim 妨碍，出现锁超时与
SAFE_DELETE_FAIL_CLOSED 日志——**用户真实登录 shell 无此注入，不受影响**。
在 WorkBuddy 自动化环境运行 orion 时需剥离 `NODE_OPTIONS` 并清理 shim 留下的
DEAD 孤儿锁（本报告全部验收均在剥离后或干净 `env -i` 下完成）。

## 6. 遗留（合并/发布准出）

- release-receipts / assemble-release-receipt / release-check 仍绑定 Web E2E 收据契约——
  M4 后续：CLI 收据契约转接（SHA/版本/包哈希绑定 + 三 Node floor + PTY/Goal 探针）。
- agent-modes 等极个别 PTY 用例对并发敏感（记录于 m3.md §7），候选验收时按隔离复跑处置。
- 未做：PR、合并 main、tag、GitHub Release、npm 发布（按授权逐项执行）。
