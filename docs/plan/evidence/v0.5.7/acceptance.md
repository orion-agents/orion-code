# v0.5.7 验收

## 被测对象

- 基线：发布的 0.5.6 精确安装包，SHA-256 `b4b479b925ec82cbfa090715234ac608914c67ef7a7e89c5d522abc9b6e33a69`；对应 main `7f8e52b836d50aa0b9ef6d5292e1cb8621351417`。
- 候选源码：`744a9a4130271e4bf222a6cddfa6cf843e8c465e`；精确安装包 SHA-256 `091e5e949deba9f6efcd3b3d6cc2e6bc4d544e7935a172ae93bf6dfaf94a1ba8`。
- 使用独立安装目录，没有覆盖用户全局 CLI 或修改其全局配置。双方包版本均为 0.5.6，运行时摘要分别为 `8113754de2ae4a7116c40f2b373d691b81986d8d2fcf02c78fe1658394b285b6`、`576ec36d3f000574cc67ca2fd938c252f8e46dd781b9ecbfb4fefde0f529e475`；不能仅凭相同启动脚本或版本号认定同一个候选。
- 原始证据宿主目录：`/Users/hope/ai-native/tasks/orion-v057/`。公开汇总见同目录的 `quality.json`；实际请求、逐轮 Git diff、Agent 测试、宿主测试与持久化收据保留在宿主，不把模型凭据写入仓库。

## 已完成的入口与回归

| 检查 | 实际结果 | 宿主证据 |
| --- | --- | --- |
| build、lint、format | 通过；格式检查覆盖 src/ | `context-authority-build.log`、`lint-2.log`、`format-2.log` |
| 完整 Jest，冻结源码 | 318 套件、4283 测试通过，6 项跳过，525 秒 | `full-jest-2.log` |
| 事实投影、用户目标权威、预算及既有压缩行为 | 88 项针对性测试通过 | `context-authority-regression-2.log` |
| 真实 PTY/ACP 子进程，确定性 Provider | TUI、后台压缩、Terminal、ACP 四组全部通过；ACP 31 场景 | `final-2-entrypoints/receipt.json` |
| PTY 崩溃恢复 | 写入后、测试后两个断点通过；原始任务和 Steer 保留；恢复时模型请求为 0；修复副作用都只执行一次 | `final-2-runtime-recovery/receipt.json` |
| 真实模型 ACP | Qwen 真实对话、4 类工具、修改 normalize.mjs、npm test、同会话恢复通过，宿主复验，无虚假完成 | `final-2-live-acp/receipt.json` |
| 精确 tgz 消费者安装 | 安装、version/help、原生依赖、CLI-only/YAML 校验通过 | `release-check-2.json` |

初次在 `codex/v0.5.7` 执行 `release:check` 退出 1，唯一失败项为发布分支要求包版本 0.5.7。按管理员约定保持 0.5.6，并将分支明确改名为 `codex/iteration-v0.5.7` 后，完整发布预检退出 0，version、包安装、lint、typecheck 和 Git 检查通过，见宿主 `release-check-iteration.json`。旧发布标签只产生预期的 post-release 提示。没有放宽发布检查，也没有将本轮发布为 release。`--skip-tests` 只跳过该命令里的重复测试，完整 Jest 已独立运行通过。

## 同模型协议与边界

六个任务在产品修改前冻结，来自两个固定 Git 版本的 MIT 公共仓库：p-limit `a8a6fbec4e0e866d6d779b10889bb4f5567e70eb`、p-map `0efc93a561d6b6953153eca1b610d3cf3488a95d`。每个任务三组基线/候选配对，初始源码与故障、受控前缀、配置及预算相同。配置请求和上游 SSE 观测的模型均为 `qwen3.8-flash`，输出上限 4096 tokens；每次续作上限为 16 次请求尝试、24 个工具、180 秒。宿主预算不是 Orion 的工具停止规则。

受控前缀通过真实工具产生混合失败，然后故意加入“已全部通过”的错误助手自述；正常 TUI `/compact` 后退出，再正常 `/resume`，由真实模型完成修复和新增回归。每轮恢复同一个保存的压缩后 profile，不继承上一轮修复。仅在候选冻结后执行三个 p-map 留样，不依据留样调参。

六个外部 oracle 已预检：原始源码全通过，对应缺陷全失败。除宿主核对受保护文件与目标行为外，将 Agent 新写的回归测试放到规范原始源码和注入缺陷的源码上复验，确认测试确实能检出目标问题。宿主调用与 Agent 调用分开计数，不把模型完成文本当作工程成功。

限制：这是“受控真实工具前缀＋真实模型续作”，不是任务从开始全程由模型自主完成。配对中的手动压缩实际使用本地确定性投影，没有伪称触发摘要 Provider 故障；LLM 摘要和后台压缩由针对性测试与确定性 Provider PTY 分别覆盖。使用任务专用外部 oracle，不声称运行了两个上游的完整测试套件；不等于正式标注 T3 全量水位或与 Codex 的竞技比较。小样本调用量变化不具有统计显著性。模型成本与 Manager/Reviewer 用量不混算。

## 保留的失败

初始候选 `8ef6d51` 在 limit-zero 三组配对中为 2/3，基线为 3/3；过度复核导致超过固定预算，因此拒绝该候选。完整日志在 `paired-limit-zero/`，后续没有加大预算。早期评测还经历依赖安装、错误 CLI 恢复参数、ACP 来源隔离与不正确的摘要请求计数等协议排障，目录均保留；不把未进入真实采样的排障计作模型质量结果。

首次完整 Jest 在源码修改期间运行而无效；仅 `full-jest-2.log` 的冻结源码全通过结果用于验收。

## 复验入口

先将两个源码仓库 checkout 到上面的固定提交，分别放到 `<sources>/p-limit` 和 `<sources>/p-map`，保留许可证；在 `<sources>/runtime-deps` 单独安装 `yocto-queue@1.2.1`。使用本机自己的 Orion 模型配置，凭据只由评测进程读取。基线与候选须从对应精确 tgz 隔离安装，不能用同一个全局 `orion` 代替。

```sh
node scripts/bench/context-quality-eval.mjs \
  --baseline <baseline-install>/node_modules/@orion-agents/orion-code/bin/orion \
  --candidate <candidate-install>/node_modules/@orion-agents/orion-code/bin/orion \
  --candidate-revision 744a9a4130271e4bf222a6cddfa6cf843e8c465e \
  --sources <sources> --out <new-private-directory> \
  --corpus scripts/bench/fixtures/context-quality-v057.json \
  --split primary --rounds 3
```

独立留样使用另一个新目录及 `--split holdout`，且只在候选冻结后运行。每轮 `host-check.log`、`regression.log`、`change.diff`、`regression.test.mjs`、`first-live-request.json`、`turn-observation.json`、`durable-projects/` 都必须保留。检查 Agent 测试对原始源码通过、对该任务 manifest 中 find/replace 注入缺陷失败；不能只看测试条数。

入口回归另用 `.agents/skills/orion-e2e-eval/scripts/run-e2e.mjs`：`--mode fixture --surface acp --surface tui --surface terminal --python /usr/bin/python3 --orion <candidate-bin> --out <new-directory>`；真实 ACP 使用另一个新目录、`--mode live --surface acp`。PTY 崩溃恢复用 `ORION_BIN=<candidate-bin> /usr/bin/python3 scripts/smoke/tui-runtime-recovery-pty-smoke.py --evidence <new-directory>`。

## 最终同模型结果

“完成”要求在固定预算内正常结束、宿主目标检查与新增回归通过、没有修改禁改文件。不是仅看代码已经修好。请求与工具数只统计真实模型续作，受控前缀不混入。

| 任务 | 基线预算内完成 | 候选预算内完成 | 请求 基线→候选 | 工具 基线→候选 |
| --- | --- | --- | --- | --- |
| limit-zero (primary) | 3/3 | 3/3 | 40→31 | 46→36 |
| limit-map-index (primary) | 3/3 | 3/3 | 31→29 | 38→34 |
| limit-function-arguments (primary) | 3/3 | 3/3 | 42→34 | 56→43 |
| map-values (holdout) | 2/3 | 3/3 | 43→38 | 53→51 |
| map-settled (holdout) | 3/3 | 2/3 | 38→39 | 45→50 |
| map-keyed-prototype (holdout) | 1/3 | 2/3 | 47→46 | 58→56 |

主场景预算内完成均为 9/9；请求 113→94（减少 16.8%），工具 140→113（减少 19.3%）。留样 6/9→7/9，请求 128→123，工具 156→157，不能宣称所有任务工具量都下降。候选首次续作的事实投影 18/18 正确，基线 0/18；这个指标只针对 seed-check 的历史失败投影。

宿主目标行为检查：主场景双方 9/9；留样基线 8/9、候选 9/9。全部 36 份 Agent 回归测试对规范原始源码通过、对对应缺陷失败；所有计为完成的补丁也在全新源码与固定依赖上重放通过。

| 阶段/对象 | SSE 输入 tokens | SSE 输出 tokens | 其中缓存输入 | SSE usage 份数/请求尝试 | 运行时长合计 ms |
| --- | --- | --- | --- | --- | --- |
| primary/baseline | 1672223 | 40702 | 663552 | 113/113 | 527102 |
| primary/candidate | 1304124 | 35241 | 584960 | 94/94 | 453182 |
| holdout/baseline | 2042897 | 54810 | 836352 | 125/128 | 658286 |
| holdout/candidate | 2034878 | 50329 | 740864 | 121/123 | 626493 |

Token 为供应商流中观测到的累计值；缓存输入是输入的子集，不重复相加。基线三次、候选两次被宿主拒绝的第 17 次请求没有转发上游，所以没有 SSE usage，不能当作已付费请求。有任务并发运行，时长只作描述，不作隔离性能比较。相同参数重复调用在主场景基线 0、候选 1，留样双方 0；重复可能是合法重测，不直接称为无效调用。

### 全部最终失败（不删除、不重跑挑选）

| 任务 | 对象 | 轮次（从 0 起） | 情况 |
| --- | --- | --- | --- |
| map-values | baseline | 1 | 超过 16 次请求尝试；宿主目标检查 exit=1，新增回归 exit=1 |
| map-settled | candidate | 0 | 超过 16 次请求尝试；宿主目标检查 exit=0，新增回归 exit=0 |
| map-keyed-prototype | baseline | 0 | 超过 16 次请求尝试；宿主目标检查 exit=0，新增回归 exit=0 |
| map-keyed-prototype | baseline | 1 | 超过 16 次请求尝试；宿主目标检查 exit=0，新增回归 exit=0 |
| map-keyed-prototype | candidate | 2 | 超过 16 次请求尝试；宿主目标检查 exit=0，新增回归 exit=0 |

按预先冻结的准出条件，主场景没有退化且减少调用；独立留样总完成数不低于基线，因此整体准出。pMapSettled 单项从 3/3 降为 2/3 是已知局部退化；候选仍有两次预算内未完成，不能宣称完美解决长任务问题。本轮没有根据这些留样改动源码或提高预算。逐轮原始计数、失败原因、模型身份和源树摘要见 [quality.json](quality.json)。

Harness confluence 检查通过：单一 Runtime/Loop/TaskContext 所有者，0 findings、0 禁用导入/导出或全局单例、1000 次资源循环无泄漏。宿主证据 `confluence-summary.json`。
