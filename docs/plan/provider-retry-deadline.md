# 在排队和退避时遵守 Provider 重试时限

Orion 官方基线 `d1b05eba5f2ddc095706b29988b44a2975d89948`。协调器只在每次尝试开始前检查 90 秒的默认预算。若共享并发槽或 429 冷却尚未释放，已排队的请求可能越过预算后仍发送。若下一次退避本来就无法在预算内结束，当前实现也会等待。Codex 官方 `main@14fbbc517aa244b1d3042296b760fc46831164dd` 与稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 均按服务端的绝对重试时间调度。Orion 继续尊重现有共享冷却，按本地预算判断该轮是否还能重试。[Codex 主线](https://github.com/openai/codex/blob/14fbbc517aa244b1d3042296b760fc46831164dd/codex-rs/core/src/responses_retry.rs#L231-L246) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/responses_retry.rs#L202-L217)

在共享槽位排队时使用当前请求剩余时间，到期后移除该等待项并报告容量等待超时。已经发出的 HTTP 请求沿用原取消与超时行为。下一次退避或同 Provider 冷却超过剩余时间时结束本轮，保留原错误与全局冷却。较短的退避正常重试，用户取消仍产生取消结果。

用虚拟时钟定位排队、短退避和长退避边界。用生产 Runtime 和脚本 HTTP Provider 对照高于默认预算的 `Retry-After`，并用缩短的预算复现排队超时。记录请求次数、等待时长、队列状态、共享冷却和其他 Provider 的推进情况。

## 长冷却的定时器边界

Node.js 单次定时器有最大延迟。等待共享冷却的请求需要在该范围内分段唤醒，且保留服务端原始冷却截止时间。`Retry-After` 从秒转换为毫秒时拒绝溢出的数字，拒绝非有限的冷却时间。参考 Codex 官方主线 `709e721fb1c718dc7c5d126693015fa08b3497b7` 与稳定版的带检查截止时间计算。[Node.js 定时器](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args) · [Codex 主线](https://github.com/openai/codex/blob/709e721fb1c718dc7c5d126693015fa08b3497b7/codex-rs/http-client/src/retry_after.rs#L24-L43)

虚拟时钟验证分段后没有提前发请求并且到期可唤醒。生产 Runtime 使用本地脚本 Provider 验证普通受限请求能在自身预算内结束，独立 Provider 能继续，请求等待期间没有超范围定时器警告。原有短冷却和取消路径参加回归。

## HTTP 503 的共享冷却

官方主线 `d1b05eba5f2ddc095706b29988b44a2975d89948` 仅在 HTTP 429 限流时写入共享冷却。一个回合收到 HTTP 503 和 `Retry-After` 时，下一回合仍能立即向同一 Provider 发请求。HTTP 503 的 `Retry-After` 描述服务预计不可用的时间。Codex 官方 `main@809ed3d5e4d4a83158cde1f4383e173df01fb9bd` 记录服务端指定的截止时间，稳定版 `0.177.4@50c90d2e9294930c2a5ee77eb106498f1e2a096e` 在切换传输方式时继续使用该截止时间。 [HTTP 503](https://www.rfc-editor.org/rfc/rfc9110.html#section-15.6.4) · [Codex 主线](https://github.com/openai/codex/blob/809ed3d5e4d4a83158cde1f4383e173df01fb9bd/codex-rs/http-client/src/retry_after.rs#L24-L47) · [Codex 稳定版](https://github.com/openai/codex/blob/50c90d2e9294930c2a5ee77eb106498f1e2a096e/codex-rs/core/src/responses_retry.rs#L154-L159)

将可重试 HTTP 503 的明确冷却截止时间交给现有的 Provider 调度器。下一次尝试按相同截止时间和自己的剩余预算入队，且其他 Provider 继续使用空闲槽位。用虚拟时钟验证有、无重试头及服务恢复后的请求。用生产 Workspace Runtime 和脚本 HTTP Provider 对照官方主线、现有草稿和候选，记录服务端收到的请求次数与各回合结果。
