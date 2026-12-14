# 任务执行与模型断线恢复

一次用户输入可以触发多次模型请求。模型先读取文件，宿主把读取结果交给模型，模型再决定修改哪些文件。如果下一次请求断线，恢复点是携带这些结果的请求。重新执行整个节点可能重复写文件、执行命令或向用户申请审批。

## 从用户输入到任务结束

| 环节 | Codex 参考实现 | 本仓库实现 |
| --- | --- | --- |
| 识别本轮指令 | [按本轮用户输入收集显式技能](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L1653-L1688) | [turn-context.ts](../packages/agent-daemon/src/orchestrator/turn-context.ts) 取本轮技能和意图。[turn-history.ts](../packages/agent-daemon/src/orchestrator/turn-history.ts) 单独还原历史对话。上一轮访谈不会自动重新启用。 |
| 持续执行 | [工具结果及待处理输入推动下一步](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L702-L791) | [dag-engine.ts](../packages/agent-daemon/src/orchestrator/dag-engine.ts) 在工具步之间回传调用和结果、接收用户补充。需要用户作答时进入 `waiting_input`。 |
| 暂时失败 | [请求错误分类和退避](https://github.com/openai/codex/blob/main/codex-rs/codex-client/src/retry.rs#L19-L47) | [model-retry.ts](../packages/agent-daemon/src/model-pool/model-retry.ts) 按错误类型、服务器等待要求和取消信号决定是否重试。 |
| 响应中断 | [流式失败与取消处理](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L2425-L2453) | [retrying-model.ts](../packages/agent-daemon/src/model-pool/retrying-model.ts) 在 SDK 执行工具之前校验完成信号。[registry.ts](../packages/agent-daemon/src/model-provider-runtime/registry.ts) 为独立 Provider 进程处理相同的边界。 |

## 重试范围

- 请求建立阶段最多重试 4 次，发生流中断后该步总上限为 5 次。计数从第一次重试开始，原始请求另计。两个阶段共用计数器，每个新的模型步骤重新计数。上限参考 [Codex 的默认配置](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs#L68-L76)。共享计数器是本项目的选择。
- `ECONNRESET`、连接超时、部分 5xx、临时 429、响应缺少完成信号等可恢复。退避从 0.5 秒起逐次翻倍，加入 20% 的随机浮动。遵守 `Retry-After` 的秒数或 HTTP 日期。单次要求超过 60 秒就明确报告等待上限。SDK 请求和响应空闲超时为 5 分钟，收到新数据会刷新空闲计时。审批和工具执行期间不计算模型空闲时间。
- 用户取消会中止等待。鉴权失败、余额不足、确定的输入错误、工具执行失败都不会触发同一请求重放。手动选择的模型保持锁定。Auto 仍按照原有规则在尚未输出文本或提交工具调用时尝试其他候选。
- 流中断时丢弃本次未提交的工具调用。重连保留原消息、模型通道和已完成工具结果。重复前缀只展示一次。若新答复改变内容，任务历史使用成功响应，实时事件日志保留断连记录。重试不绕过原有审批，也不重启能直接修改文件的本机 CLI。
- 这里恢复的是仍在运行的任务中断掉的模型请求。守护进程退出、用户取消、达到重试上限后，不会在后台擅自重新执行任务。上游服务可能已处理断开的请求，本地无法保证其只计费一次。

## 故障回归

在仓库根目录执行以下命令。脚本启动临时工作区、独立数据库和本地模拟上游，实际经过任务 RPC、模型适配器、文件审批、写入及回读。

```sh
pnpm --filter @myagent/protocol-sdk build
pnpm --filter @myagent/protocol-sdk --filter @myagent/daemon --filter @myagent/desktop --no-bail test
node scripts/agent-model-smoke.mjs
MYAGENT_TASK_KERNEL=legacy node scripts/agent-model-smoke.mjs
```

在 Apple Silicon Mac 上还可以通过桌面应用使用的标准输入输出通道检查编译后的引擎。

```sh
pnpm --filter @myagent/desktop build:sidecar
MYAGENT_SMOKE_SIDECAR=apps/desktop/src-tauri/binaries/agent-daemon-aarch64-apple-darwin node scripts/agent-model-smoke.mjs
```

恢复用例按顺序注入 503、写文件指令已收全但未收到结束信号、写入后的连接重置和文本流提前关闭。脚本核对重连前后的消息、审批和写入次数、最终文件、回读结果以及任务终态。另有 429 等待时取消、401 拒绝和持续断连达到重试上限的用例。
