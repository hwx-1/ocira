# Agent 执行与上下文

从一次任务的执行路径定位代码。现有调用方可以继续使用 `MultiExpertDagOrchestrator`、`runAgentLoop`、`ModelPoolGateway`、`McpManager` 和 `system/bot-store.ts` 的公开接口。

七个模块的调用链、权限复核时机、检索上限和回归方法见 [AI 运行时分析与重构](AI_RUNTIME.md)。

## Workflow

`orchestrator/dag-engine.ts` 管理一轮执行的开始、结束、取消和资源释放。`orchestrator/workflow/services.ts` 集中绑定数据库、模型、专家、插件和记忆服务。构造编排器时可通过第二个参数替换这些服务。执行期间的广播、审批和用户引导由 `DagEngineHooks` 提供。

| 工作 | 入口 |
| --- | --- |
| 获取本轮意图、可见记忆、项目指引和群聊交接 | `workflow/turn-context.ts` |
| 生成和校验计划、等待审批、初始化工作区 | `workflow/planner.ts`、`workflow/plan-routing.ts`、`workflow/prepare.ts` |
| 判断依赖、写入范围和并发上限 | `workflow/scheduler.ts`、`workflow/dependencies.ts` |
| 组装节点工具、上下文和执行参数 | `workflow/node-tools.ts`、`workflow/node-context.ts`、`workflow/node-runner.ts` |
| 驱动主节点与认领任务的模型循环 | `agent/runtime.ts`、`agent/continuation.ts` |
| 解析流、配对回执和发布桌面进度 | `agent/stream.ts`、`stream-continuation.ts`、`agent/receipts.ts`、`agent/node-reporter.ts` |
| 收紧权限、生成每一步可用工具和检查 CLI 写入 | `tool-policy.ts`、`tool-session.ts`、`tool-profile.ts` |
| 临时协作、任务认领和实时引导 | `workflow/delegation.ts`、`workflow/subagent-context.ts`、`workflow/subagent.ts` 和 `swarm/` |
| 插入修复和复验节点、核实最终交付 | `workflow/repair.ts`、`workflow/delivery.ts`、`workflow/settlement.ts` |

表中的路径相对于 `orchestrator/`。调度器通过回调执行节点，每次节点结束后重新读取依赖图。新增的复验节点通过 `recoveredBy` 接管原验证节点的下游依赖。

## 桌面工作流

桌面在发起和追问时传入 `autoWorkflow`。守护进程按轮次保存该意图，`intent/turn-intent.ts` 根据本轮原始请求决定是否需要拆解。简单问答沿用单次执行，显式委派沿用子 Agent 协作。需要拆解时，模型生成步骤、指令和直接依赖。引擎先校验结构和权限，再发出 `dag.plan_created`。桌面按此事件绘制流程图，不从操作日志猜测步骤。

| 操作 | 执行边界 |
| --- | --- |
| 修改步骤 | `transport/tasks/task-workflow.ts` 校验本机身份、活动轮次、执行尝试和指令版本。`orchestrator/workflow/revisions.ts` 立即更新待执行步骤，运行中则等到模型或工具调用边界。已开始的工具继续执行。 |
| 暂停和恢复 | `orchestrator/workflow/control.ts` 管理版本号和暂停状态。全部执行者停下后，`transport/tasks/task-lifecycle.ts` 归还并发名额与防休眠引用，恢复时重新排队。 |
| 处理失败 | `scheduler.ts` 继续运行独立分支。建议只返回待审阅的文字。重试沿用原步骤和写入范围，旧凭据仅用于追溯。结束重试会跳过依赖未满足的步骤。 |
| 回放和切换轮次 | 桌面 `apps/desktop/src/lib/workflow-state.ts` 按同一规则处理实时事件和 SQLite 回放。历史轮次只读，已落库的执行标识不能授权新的操作。 |
| 验收目标 | `intent/verification.ts` 在选工具前区分项目检查、静态审查和命令操作。纯汇总无需额外验收。`orchestrator/verification-evidence.ts` 按当前工作区核对本步与直接上游的检查记录。`orchestrator/operation-evidence.ts` 核对目标、退出码和后台任务终态。静态审查只读文件或差异，不能代替要求执行的测试。配置变更与新会话验收分开调度。 |
| 失败和认证 | `orchestrator/workflow/outcome-report.ts` 使用引擎回执生成进展与阻塞说明。失败仍以失败状态结算。需要本机认证时等待用户选择继续核验或只汇总。 |
| 跨轮继续 | `system/workflow-checkpoint.ts` 记录步骤引用和摘要，校验会话归属、工作区、轮次及原始步骤。`orchestrator/workflow/resume.ts` 只调度未完成的步骤，结果不明的操作先只读核对。旧批准和验证证据不会转入新轮次。 |

用 `src/transport/task-workflow-stdio.test.ts` 和 `src/transport/workflow-recovery-stdio.test.ts` 验证从本机 RPC 到模型适配、调度、跨轮恢复和事件回放的完整路径。测试在临时目录启动引擎，模型响应由本地 HTTP 服务提供。设置 `OCIRA_TEST_SIDECAR` 可以复测打包后的引擎。

## 本机 Git 指令

桌面和引擎共用 `protocol-sdk/src/git-command.ts` 的整句解析。聊天只读取本机发来的单条用户消息。项目任务在选模型和创建工作树前识别指令，执行时由 `transport/tasks/task-preparation.ts` 复核原文、桌面身份、权限和工作树绑定。排队指令独立执行，不作为提示词注入正在运行的模型。已绑定独立工作树的任务只能操作自己的分支。

`git/collab-intent.ts` 管理会话内的计划和回执。`git/current-branch.ts` 按实际提交号生成下一步计划。`git/collab-service.ts` 在仓库锁内校验审批、分支和文件快照，记录执行结果。提交与推送各需一次本机审批和一次明确执行。编辑和撤回会移除被替换轮次的执行资格，保留操作记录。桌面用 `gitOutcome` 区分待审批、受阻、只读报告和实际执行，避免把对话结束提示成代码已推送。

`transport/git-current-stdio.test.ts` 通过真实进程、SQLite、临时工作树和本地裸仓库验证聊天与项目任务的完整流程。可用 `OCIRA_TEST_SIDECAR` 切换到打包后的引擎。

## 群聊总控

群聊中的一个对话对应一条独立的计划执行链。计划用群 ID、对话 ID 和首条需求消息 ID 标识，版本号随状态转换递增。

| 环节 | 负责模块 | 约束 |
| --- | --- | --- |
| 识别指令 | `protocol-sdk/src/group-command.ts`、`transport/rpc/group-send.ts` | 桌面端和引擎共享指令语义。按 `requestId` 去重，执行授权以引擎核对的本机身份和设置为准。 |
| 选择下一步 | `group-plan/continuation.ts`、`group-plan/state.ts` | 区分新目标、恢复、重试、重新验收、返工、等待决定和检查记录。已完成的计划不能重新开工。 |
| 分工 | `transport/runtime/group-coordinator.ts`、`group-planning.ts`、`system/group-plan.ts` | 需要新分工时才询问总控。成员、文件交付、依赖图必须整体验证通过。 |
| 复用交付 | `group-plan/review.ts`、`group-plan/schedule.ts`、`db/groups/plan-deliveries.ts` | 验收项只引用原计划的步骤 ID。按原负责人合并修复，复测依赖本轮修复的全部分支。仅缺验证时直接复测。 |
| 成员占用和中途调整 | `db/workers/workers.ts`、`transport/runtime/group-dispatch.ts` | 调度直接查询存活任务。同群的不同对话可以并行派发，计划之间共用同一个成员时依次执行。补充指令只进入对应对话，等待输入的任务仍占用成员。 |
| 派发与验收 | `transport/runtime/group-plan-runner.ts`、`db/groups/plans.ts` | 触发执行前检查授权，创建任务时核对计划版本。验收回复、结论、任务板变化与通知在同一事务中落库，提交后才广播。 |
| 恢复与显示 | `db/schema/group-plan-history.ts`、`transport/rpc/groups.ts`、`apps/desktop/src/lib/group-stream-store.ts` | 旧记录升级时只接受原总控对对应验收消息的回复。客户端按计划来源和版本合并快照，延迟返回的历史不能覆盖实时进度。 |

“开始”和“继续”都能接续已明确的验收项。未通过验收时，`protocol-sdk/src/group-plan.ts` 解析末行的 `REVIEW: BLOCKED` 及结构化指令。`work` 指向需要修复或复测的原步骤，`decide` 要求用户给出具体选择，`plan` 触发一次受约束的重新分工。旧版纯文本结论只在写入或升级时经 `group-plan/legacy-review.ts` 归类。恢复时直接读取计划记录。群消息仅展示正文，执行授权只保留在当前进程内。进度查询直接汇总任务板，客户端使用查询时的结构化快照，展开步骤无需重新询问总控。

下游按执行尝试和提交号读取 `worktree.committed` 事件。`sandbox/git-worktree.ts` 合并互相独立的前置提交。新版分析和验证步骤在提交前检查 Git 基线和待提交内容，不能交付文件改动。旧版允许验证步骤交付修正，迁移保留当时已绑定且完成的执行尝试所用的交付规则。旧计划的新执行尝试同样遵守新版规则。重启会暂停未完成的计划，保留交付和未解决事项，收到本机指令后才能继续。

状态、迁移、并发和真实引擎回归分别见 `group-plan/state.test.ts`、`db/groups/plan-lifecycle.test.ts`、`transport/group-coordinator.test.ts` 和 `transport/group-plan-stdio.test.ts`。最后一项测试使用本地模型替身及真实 Git 工作树，操作区检查见 `scripts/diagnostics/desktop-group-composer-ui.mjs`。

## 插件进程与宿主调用

- 桌面构建入口为 `apps/desktop/scripts/build-sidecar.mjs`。同目录的 `plugin-runtime.mjs` 按目标架构下载并验证 Node 发行包，缓存目录可由 `OCIRA_NODE_CACHE` 指定。Tauri 分发守护进程、配套 Node 和许可证。`plugin-runtime/executor.ts` 只从打包引擎旁加载执行器。显式配置的其他 MCP 命令仍需用户自行安装。
- `plugin-runtime/manager.ts` 负责注册、替换和撤销工具。项目插件在工具筛选和调用时都核对项目。普通子进程只直接读取入口代码目录，项目文件请求经 `broker.ts` 检查声明目录和用户授权目录。Node 权限参数不能提供完整的网络或操作系统隔离。
- `process-registry.ts` 为每次 `plugin.tool.call` 生成 `correlationId`。使用 `child-entry.ts` 的插件直接调用 `callHost`。自行实现 IPC 的插件需在对应 `capability.*` 请求的**顶层**原样传回该标识。任务、轮次、取消信号和工具范围由宿主保管。工具结束、超时、取消、插件停用或崩溃后，旧标识失效。
- `packages/protocol-sdk/src/plugin-kernel.ts` 的 `PluginTaskCapabilities` 定义参数。`host-capabilities.ts` 检查活动任务与工作区，`transport/tasks/plugin-approvals.ts` 接入模型、人工审批和事件。插件无需传入任务标识。写入类请求在调用前检查授权，结果返回前再次检查。取消不会回滚已经完成的外部操作。

| 宿主方法 | 范围 |
| --- | --- |
| `task.read` 与 `task.write` | 读取当前任务摘要或追加进度事件，禁止修改调度状态 |
| `session.read` 与 `session.write` | 按插件、项目和任务隔离的临时字符串。每个进程最多缓存 64 项，停用即清除 |
| `memory.read` 与 `memory.write` | 按插件和项目隔离的 SQLite 键值，每个项目最多 64 项，单条 16 KB。升级指纹变化或卸载时删除 |
| `worktree.write`、`remote.invoke` 与 `computer.use` | 使用当前步骤已授权的文件写入、MCP 或桌面工具，保留原工具的参数校验和审批 |
| `model.invoke` | 每次申请人工审批，限定本轮明确选择的 API 模型，单步文本生成，不开放工具和本机 CLI |
| `panel.rpc` 与 `notification.send` | 仅本插件面板信息、设置和 ping。通知沿用桌面任务通知偏好，分发成功不代表操作系统已显示 |

回归入口为 `plugin-runtime/process-registry.test.ts` 和 `plugin-runtime/manager-process.test.ts`。`scripts/diagnostics/stdio-plugin-zip.mjs` 对编译后的引擎进行无系统 Node 验收，覆盖普通插件、DSH、Provider 和 MCP。

## MCP 与工具

- `mcp/registry.ts` 为每个管理器组装连接池、授权缓存和调用器。`server-pool.ts` 持有客户端及工具名称归属，`invocation.ts` 处理审批、调用和事件。审批返回后会再次校验服务实例。
- 新传输实现 `mcp/types.ts` 的 `McpClient`，通过 `McpClientFactory` 注入。全局插件由 `plugin-runtime/mcp-registration.ts` 注册，Bot 专属服务由 `mcp/bot-session.ts` 管理。节点通过 `NodeToolSession.forNode` 获取本次允许调用的工具。
- `transport/mcp-access.ts` 按当前 Bot、项目、专家权限和已启用的可信插件筛选服务。职责和技能提供选择依据，不能安装服务或授予权限。专属连接和每次调用都在发起操作的桌面端审批，审批后重新校验权限。
- 任务用 `bot_mcp_connect` 分页加载函数，下一步更新工具集。对话和群讨论由 `transport/runtime/chat-mcp.ts` 提供固定的发现和调用函数，`bot_mcp_call` 只接受当前页的工具名和符合其参数定义的输入。结束时回收专属连接，共享连接由插件运行时管理。
- 支持本机 stdio 和 Streamable HTTP。HTTP 不跟随重定向，不注入凭据。需要浏览器登录的服务可配置经过确认的 stdio 桥接。用 `transport/mcp-chat-stdio.test.ts` 检查对话、讨论和任务，用 `mcp/http-client.test.ts` 检查 JSON、SSE 和取消。
- `tools/` 提供动态工具注册、参数转换、行协议解析、追踪类型和元数据脱敏。插件运行时和 MCP 都可直接使用这些模块。

## RAG、Memory 与 Context

1. `rag/turn.ts` 统一任务、认领、私聊和群聊的资料范围，按轮次管理调用方允许读取的记忆、Bot 文件与技能目录。`memory/selection.ts` 限定查询范围并复核返回行，将置顶的显式项目规则与普通证据分开。子 Agent 按认领任务重新检索，只接收项目范围的记忆。
2. `rag/model.ts` 在本机加载固定版本的多语言模型。`rag/vector.ts` 定义向量空间、余弦相似度和混合评分。`rag/hybrid.ts` 为 Bot 主题和已授权技能共享本轮查询向量。
3. `memory/storage/indexer.ts` 在记忆写入事务内维护关键词索引和向量。`memory/storage/vectors.ts` 管理各范围的索引版本、增量补建与近邻排序。`memory/storage/vector-tree.ts` 按批维护持久化分区树，使用 `rag/partitions.ts` 的球面聚类拆分节点。查询先用 `rag/vector-block.ts` 的量化块和离群向量索引筛选，再以原始向量精排。`memory/storage/candidates.ts` 合并候选，`memory/ranking.ts` 执行最终排序。`db/sqlite.ts` 提供同一数据库连接及迁移事务。`memory/summary/` 按来源授权、证据提取、摘要合成和人工复核拆分。
4. `system/memory-context.ts` 对接运行时设置和数据库。`system/bot/` 分别处理 Bot 文件、主题记忆、技能、提示词和角色加载。文件记忆以历史资料形式加入上下文。
5. `context/` 根据模型窗口计算预算，裁剪可选来源，压缩历史并保留工具回执。新增来源在 `sources.ts` 中明确必选或可选规则。`model-pool/gateway/` 在选定路由后应用预算，分别交给 SDK、本机 CLI 或第三方 Provider 执行。

## SQLite 与数据访问

`db/sqlite.ts` 打开和关闭连接，安排初始化顺序，并提供同步事务。`db/connection.ts` 负责 Node 与 Bun 两种驱动的适配。首次插件迁移的备份先于 WAL 切换，随后 `db/schema/index.ts` 在同一事务里依次执行建表、旧列补齐、索引创建和数据回填，包含记忆与插件注册表的初始化。

`db/repositories.ts` 给各模块传入同一条数据库连接，并显式组装跨模块依赖。新代码可按业务使用 `daemonDb.repositories.tasks.getTask(id)`，已有的 `daemonDb.getTask(id)` 由 `db/compatibility.ts` 保留。`db/api.ts` 汇总原入口导出的类型与用量分类函数。

| 数据 | 模块位置 |
| --- | --- |
| 任务、轮次、事件、编辑回退、租约、追问队列、DAG | `db/tasks/` |
| 聊天会话、消息、具名智能体记录 | `db/chat/`、`db/named-agent-store.ts` |
| Bot 身份、账户归属、自动化、运行记录和 Webhook | `db/bots/` |
| 群成员、群消息、任务板、提案、决策与恢复 | `db/groups/` |
| Worker 指令、收件箱、审计、Run 及其子任务 | `db/workers/`、`db/runs/` |
| 项目、对话快照、附件 | `db/projects.ts`、`db/project-conversations.ts`、`db/attachments.ts` |
| 模型、用量、认证、审批、后台作业和插件 | `db/models.ts`、`db/usage.ts`、`db/auth.ts`、`db/approvals.ts`、`db/jobs.ts`、`db/plugins.ts` |

新增业务时，在对应模块实现操作，按需在 `db/schema/` 增加迁移并在 `db/repositories.ts` 组装依赖。跨模块原子操作使用 `daemonDb.transaction(() => ...)`。回调必须同步完成，抛错或返回 Promise 都会回滚。把网络调用和其他异步准备放在事务外。

`db/repositories.test.ts` 覆盖连接隔离和跨模块回滚。`plugin-registry/migration-recovery.test.ts` 覆盖旧库迁移前备份和升级失败恢复。

## 验证

在仓库根目录运行 `pnpm --filter @myagent/daemon typecheck` 和 `pnpm --filter @myagent/daemon test`。模块隔离测试位于 `testing/module-boundaries.test.ts`，会拦截核心模块对运行时单例的意外加载。调度、重试、MCP 审批和记忆可见性分别在各自目录内测试。
