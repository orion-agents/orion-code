# ACP 恢复使用会话保存的模型

官方 Orion `main@dca84424b37e2092affc335459f67693f16635f3` 通过 `session/load` 恢复会话时，先以全局默认模型构建 Runtime。默认 Provider 缺少凭据时，恢复提前返回鉴权错误，无法绑定会话中已有且可用的模型。

Codex 稳定版 `rust-v0.180.0@cc8ab2ea5654c15673ca3095fee461c88429a0c3` 的 App Server 有保留原 Provider 的恢复回归。官方主线 `56706f727ecafdd39961fd98bf3c2bc76be74763` 的 TypeScript SDK 还会按保存的 Provider 检查登录。Orion 在校验会话归属后使用保存的已配置模型初始化对应 Provider。新会话仍使用全局默认模型，每条路线仍要求对应凭据。

## 验收

- 两个本地 Provider 使用不同的授权标记。选择备用模型并保存会话，重启 ACP 前使默认 Provider 的凭据不可用。恢复应公开保存的模型，发送下一轮时只走对应的模型和 Provider。
- 同一进程里的新会话仍应因默认凭据不可用返回鉴权错误。反向对照里，保存模型的凭据不可用时应提示鉴权，无需向默认 Provider 发送原会话输入。
- 构建、全量 Jest、ACP 与项目端到端检查。保持 v0.5.9。

## Print 的显式会话恢复

同一缺陷在 `orion --print --resume` 也可复现。保存的 Provider 可用而全局默认凭据缺失时，CLI 在提交前停止。删除保存的模型配置后，原实现还会把恢复请求交给默认 Provider。

Print 在初始化前验证 UUID 对应的会话存在、未归档且属于当前项目，再复用 ACP 的保存模型启动路径。显式恢复按持久化的模型 ID 查找启用的配置，模型缺失、停用或缺少 Provider 凭据时返回原有的恢复错误。新 Print 请求继续使用全局默认配置。

验收使用两个固定响应 Provider，检查实际地址、模型、历史和授权。覆盖缺少默认凭据时的恢复、保存凭据缺失、删除和禁用已保存模型、相似模型 ID、其他项目、新会话及 ACP 回归。 [Codex 恢复原 Provider 的测试](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/tests/suite/v2/thread_resume.rs#L7440-L7473)
