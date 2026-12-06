# Orion Code

面向终端、本地优先的目标驱动 Coding Agent（CLI/TUI）。

> v0.5.0 通过 ACP 接入 Zed 和 VS Code。上架及验收进度见[编辑器发布计划](https://github.com/orion-agents/orion-code/blob/main/docs/plan/v0.5.0-plan.md)。
> 全局配置使用 `orion.yaml`，可恢复 v0.4.7 创建的会话。
> 源码版本号、本地可运行、候选包验收与 npm 发布分别记录，不互相替代。

[English](README.md) · [CLI 使用与验收](docs/cli-guide.md) ·
[YAML 配置示例](docs/orion.example.yaml) · [变更记录](CHANGELOG.md)

## 能做什么

- 通过共享 Agent Runtime 与 ToolGateway 理解、修改和验证本地仓库。
- 默认 TUI 承载输入、流式活动、审批、审查和任务接管。
- 通过 `orion acp` 让 [ACP v1 客户端](docs/cli-guide.md#acp-接入) 驱动编码任务。
- 保存 Session、Plan 与 Goal，重启后可继续原会话。
- 按需使用模型、Skills 与 MCP，通过 `orion doctor` 检查配置。
- 交付模型的最终答复，并独立呈现工具和验证证据。

本产品不是通用 IDE 或插件市场；支持某个模型，不代表任意编码任务已通过质量评测。

## 安装

支持 **Node.js 22.x（至少 22.12）、24.x 或 26.x**。
精确候选包的验收 floor 为 22.12.0 / 24.0.0 / 26.0.0。

用构建产出的候选包安装，请替换为实际路径。

```bash
npm install -g /absolute/path/orion-agents-orion-code-0.5.0.tgz
orion --version
orion doctor
```

确认 npm 已有 0.5.0 后，可按固定版本安装。

```bash
npm install -g @orion-agents/orion-code@0.5.0
```

从源码运行：

```bash
npm ci
npm run build
npm run start
```

## 配置模型

从 [YAML 示例](docs/orion.example.yaml) 创建 `~/.orion-code/orion.yaml`。
`ORION_CODE_CONFIG_DIR` 可选择独立配置与数据根，新 profile 不导入旧版数据。
测试时不要删除现有默认 profile，更不能把工作仓库作为清理目标。

```yaml
schemaVersion: 1
providers:
  - id: example
    baseUrl: https://api.example.com/v1
    apiKey: $ORION_CODE_API_KEY
    protocol: openai-completions
models:
  - id: example-model
    provider: example
    model: example-model
defaultModel: example-model
```

替换实际可用的 endpoint 和模型名。密钥支持 `$ENV_VAR` 引用，不要提交真实凭据。
无效 YAML、重复键、未知或退役字段必须报错，不能静默变成默认配置。
设置保存保留原子写、锁与 revision 校验，但不保留 YAML 注释。
可写状态文件本身不能是符号链接；配置目录的符号链接仍可使用。

## 使用

先进入希望 Orion 工作的仓库目录：

```bash
orion                              # 默认交互 TUI
orion --ui terminal                # 技术诊断 terminal 界面
orion diff                         # 只读工作区 diff 摘要
orion commit                       # 只生成提交计划，不执行 git commit
orion -p "解释这个仓库"             # 非交互任务
orion -p --output-format json "检查失败测试"
```

`orion -p` 是早期实验性的非交互入口。需要实时确认或 steering 的任务使用 TUI；
非交互审批不能无限等待不可达的弹窗。本版不提供 Web 服务器或浏览器工作台。

安装版本中的 `/help` 是命令清单权威来源。常用入口：`/model`、`/context`、
`/compact`、`/resume`、`/diff`、`/review`、`/skills`、`/mcp`。
`/plan <任务>` 进入持久计划流程；用户明确要求持续目标时使用 `/goal <目标>`。
内置工具默认可用。工具自身校验、工作区路径边界以及已配置的沙箱仍在执行时生效。

Esc 中断当前工作；Ctrl+C 走退出确认。真实中文输入法、快捷键和缩放在实际终端验证。
`/resume` 恢复本版创建的会话，这不构成旧版本数据兼容承诺。

## 开发与准出

```bash
npm run lint
npm run format:check
npm run build
npm run test:coverage -- --runInBand
npm run test:harness-confluence
npm run release:check -- --expected-version 0.5.0
```

准出需绑定同一 tarball 的 SHA-256 与源码身份，在三个 Node floor 验证安装后的 CLI、TUI、
terminal、print、Goal、子任务、SQLite、Skill、MCP、compact/resume。
源码测试不能冒充精确包验收；错包、缺证据、失败门禁和脏发布源码均应保持 NO-GO。
人工终端／IME 验收单独记录，详见 [CLI 使用与验收](docs/cli-guide.md)。

## 安全

不要提交 `.env`、Orion profile、本地数据库或凭据。授权前核对动作和目标路径。
Shell 沙箱能力取决于所选后端和系统平台。

## License

MIT，见 [LICENSE](LICENSE)。
