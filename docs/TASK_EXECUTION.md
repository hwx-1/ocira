# 任务执行与模型断线恢复

一次用户输入可以触发多次模型请求。模型先读取文件，宿主把读取结果交给模型，模型再决定修改哪些文件。如果下一次请求断线，恢复点是携带这些结果的请求。重新执行整个节点可能重复写文件、执行命令或向用户申请审批。

## 从用户输入到任务结束

| 环节 | Codex 参考实现 | 本仓库实现 |
| --- | --- | --- |
| 识别本轮指令 | [按本轮用户输入收集显式技能](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L1653-L1688) | [turn-context.ts](../packages/agent-daemon/src/orchestrator/turn-context.ts) 取本轮技能和意图。[turn-history.ts](../packages/agent-daemon/src/orchestrator/turn-history.ts) 单独还原历史对话。上一轮访谈不会自动重新启用。 |
| 持续执行 | [工具结果及待处理输入推动下一步](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L702-L791) | [dag-engine.ts](../packages/agent-daemon/src/orchestrator/dag-engine.ts) 在工具步之间回传调用和结果、接收用户补充。需要用户作答时进入 `waiting_input`。 |
| 暂时失败 | [请求错误分类和退避](https://github.com/openai/codex/blob/main/codex-rs/codex-client/src/retry.rs#L19-L47) | [model-retry.ts](../packages/agent-daemon/src/model-pool/model-retry.ts) 按错误类型、服务器等待要求和取消信号决定是否重试。 |
| 响应中断 | [流式失败与取消处理](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs#L2425-L2453) | [retrying-model.ts](../packages/agent-daemon/src/model-pool/retrying-model.ts) 在 SDK 执行工具之前校验完成信号。[registry.ts](../packages/agent-daemon/src/model-provider-runtime/registry.ts) 为独立 Provider 进程处理相同的边界。 |

## 哪些结果决定交付

短问答、明确的单步操作和简单编辑可以直接进入一个 Agent 的工具循环。事件中仍有一个 `source=direct` 的节点，便于观察、取消和恢复。需要多步协作的任务继续使用规划器。模型把可选属性写成 `null` 时按未指定处理，显式空数组仍有单独含义。

| 情况 | 宿主核对的事实 |
| --- | --- |
| 验收目标 | [规划路由](../packages/agent-daemon/src/intent/verification.ts)在选择工具前区分项目测试或构建（`code`）、静态审查（`static`）和命令或环境核验（`operation`）。仅汇总上游结论的步骤无需再跑一次检查。明确要求实际执行时，读文件不能代替命令回执。 |
| 静态审查 | 只开放只读工具。宿主要求读取文件或取得真实 Git 差异，并收到审查结论。空差异、仅有通过标记、被拒的读取均不能证明已完成审查。找错路径后可以在当前步骤重新定位并读取。 |
| 复核上游结果 | [验收记录](../packages/agent-daemon/src/orchestrator/verification-evidence.ts)只关联直接依赖在最后一次写入后执行的检查。复核者还需实际查看文件或差异。已过期、仍在执行或无法确认文件版本的结果不能沿用。 |
| 缺少检查回执 | 若只进行了无副作用的查询，可再补一次受限检查，仍需按现有策略审批。带修复参数的命令、未确认终态的作业和已拒绝的操作不会自动重放。 |
| 试错、修复、复测 | [WorkspaceChecks](../packages/agent-daemon/src/orchestrator/workspace-checks.ts) 在命令结束后计算内容摘要。最终版本有通过记录时，旧版本失败、过期和超时标为 `superseded`。这些行保留原状态，不能当成对应套件通过。 |
| 同一版本上的独立检查 | 例如单元测试失败后只通过 lint，测试失败仍然有效。工作区再变更时重新计算记录的有效性。没有摘要或存在并发写入时无法证明通过。 |
| 格式化和检查 | 单独的 `--write` 或 `--fix` 只算修改。用 `&&` 串联时，最后一次修改之后的检查可以证明最终版本。复测在本轮从内存查回原命令，保留只读限制和审批。带写入的命令不自动重放。 |
| 日志管道 | macOS 上使用 bash 或 zsh 时，宿主在审批前为可识别的检查加上显式的 `set -o pipefail`，限于单个 `tail` 或 `tee` 日志管道。审批、执行、作业记录和复核使用同一条命令。普通管道的退出码不能证明前面的检查通过。 |
| 目标操作 | [操作判定](../packages/agent-daemon/src/orchestrator/operation-evidence.ts) 先匹配用户目标，再取最终回执。独立诊断的退出码不推翻目标结果。启动成功由对应进程的就绪信息证明，构建和测试仍需退出码。 |
| 后台作业 | 以任务、作业编号及实际命令关联。宿主在进程退出时取证，后续写入先等已结束作业完成摘要，避免漏查状态造成版本错位。明确指定的单条检查先把退出码和日志交给模型，再生成答复。普通节点可以并行工作，收尾时等待相关作业并报告进度。两个阶段共享 600 秒等待预算，可用 `TASK_JOB_WAIT_MS` 调整。取消可打断等待，缺少退出码时保留未确认状态。 |

[执行控制器](../packages/agent-daemon/src/orchestrator/agent/governor.ts) 根据工具结果变化和作业活动判断进展。成功写入后重置重复调用计数。只有明确要求文档交付时才追踪文档生成。默认 `TASK_NODE_MAX_STEPS=128`，主循环累计 256 个工具轮次后进入收尾，持续无进展的重复调用会提前提醒和停止。

## 本机 CLI 的两种执行方式

- 桌面任务使用支持工具的本机 Codex 或 Antigravity 模型时，[适配器](../packages/agent-daemon/src/model-pool/gateway/cli-tool-model.ts) 在临时目录请求推理。每轮只接收带当轮标识的工具请求，参数由 SDK 校验，具体执行仍走平台工具、路径限制和审批。
- 独立 CLI Worker 使用交互终端或一次性 JSON 进程。只接受对应进程标准输出中的完整成功事件、非空答复和正常退出。静默或缺少凭据的正常退出进入人工核对。终端恢复输出会使待确认的结果失效。后续每条指令独立审批，一次性 CLI 使用新的进程。

## 重试范围

- 每个模型步骤共有 6 次网络重试，建连和流式中断共用次数。普通退避从 0.8 秒起逐次翻倍，基准封顶 15 秒，加入 20% 的随机浮动。六次合计约 32 至 48 秒。
- `ENOTFOUND`、`ECONNRESET`、连接超时、部分 5xx、临时 429 和缺少完成信号可恢复。遵守 `Retry-After` 的秒数或 HTTP 日期。服务端要求超过本步剩余的 60 秒累计退避预算时直接报告。SDK 请求和响应空闲超时为 5 分钟，收到新数据刷新计时，审批和工具执行期间暂停计时。
- Gemini 网关明确拒绝已发送的思考签名时，[协议适配器](../packages/agent-daemon/src/model-pool/gateway/platform-replay.ts) 移除受影响轮次的签名，以普通上下文保留调用和结果。每步最多额外尝试一次清理过的请求。并发调用缺失成员时禁止拼接残余签名。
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

## 用本机模型验收

在本机启动支持工具的 OpenAI 兼容推理服务。以下示例使用回环地址，按实际端口和模型名替换参数。

```sh
pnpm --filter @myagent/daemon execution:live http://127.0.0.1:8080/v1 default_model --tools --revision
```

[验收脚本](../packages/agent-daemon/scripts/live-execution.mjs) 创建临时主目录、数据库和项目。它先检查单行算术回答走直达路径且没有工具调用。`--tools` 追加经过审批的真实测试命令、运行时生成的随机校验码和非 Git 目录写入回读。`--revision` 追加一次格式检查失败、修复及复测，核对只有报告文件进入任务分支，主工作区保持原样。可用 `MYAGENT_SMOKE_SIDECAR` 指向已编译的引擎。脚本退出时清理测试数据。
