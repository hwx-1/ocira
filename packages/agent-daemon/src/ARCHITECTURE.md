# Agent 执行与上下文

从一次任务的执行路径定位代码。现有调用方可以继续使用 `MultiExpertDagOrchestrator`、`runAgentLoop`、`ModelPoolGateway`、`McpManager` 和 `system/bot-store.ts` 的公开接口。

## Workflow

`orchestrator/dag-engine.ts` 管理一轮执行的开始、结束、取消和资源释放。`orchestrator/workflow/services.ts` 集中绑定数据库、模型、专家、插件和记忆服务。构造编排器时可通过第二个参数替换这些服务。执行期间的广播、审批和用户引导由 `DagEngineHooks` 提供。

| 工作 | 入口 |
| --- | --- |
| 获取本轮意图、可见记忆、项目指引和群聊交接 | `workflow/turn-context.ts` |
| 生成和校验计划、等待审批、初始化工作区 | `workflow/planner.ts`、`workflow/plan-routing.ts`、`workflow/prepare.ts` |
| 判断依赖、写入范围和并发上限 | `workflow/scheduler.ts`、`workflow/dependencies.ts` |
| 组装节点工具、上下文和执行参数 | `workflow/node-tools.ts`、`workflow/node-context.ts`、`workflow/node-runner.ts` |
| 处理模型续跑、输出流和工具回执 | `agent/execution.ts`、`agent/stream.ts`、`agent/receipts.ts` |
| 临时协作、任务认领和实时引导 | `workflow/delegation.ts`、`workflow/subagent-context.ts`、`workflow/subagent.ts` 和 `swarm/` |
| 插入修复和复验节点、核实最终交付 | `workflow/repair.ts`、`workflow/settlement.ts` |

表中的路径相对于 `orchestrator/`。调度器通过回调执行节点，每次节点结束后重新读取依赖图。新增的复验节点通过 `recoveredBy` 接管原验证节点的下游依赖。

## MCP 与工具

- `mcp/registry.ts` 为每个管理器组装连接池、授权缓存和调用器。`server-pool.ts` 持有客户端及工具名称归属，`invocation.ts` 处理审批、调用和事件。审批返回后会再次校验服务实例。
- 新传输实现 `mcp/types.ts` 的 `McpClient`，通过 `McpClientFactory` 注入。全局插件由 `plugin-runtime/mcp-registration.ts` 注册，Bot 专属服务由 `mcp/bot-session.ts` 管理。节点通过 `NodeToolSession.forNode` 获取本次允许调用的工具。
- `tools/` 提供动态工具注册、参数转换、行协议解析、追踪类型和元数据脱敏。插件运行时和 MCP 都可直接使用这些模块。

## Memory 与 Context

1. `memory/task-recall.ts` 在检索时检查可信来源和读取授权。`memory/selection.ts` 限定查询范围并复核返回行，将置顶的显式项目规则与普通证据分开。子 Agent 按认领任务重新检索，只接收项目范围的记忆。
2. `memory/storage/` 管理记忆表迁移、索引、候选查询和写入。`db/sqlite.ts` 提供同一数据库连接及迁移事务。`memory/summary/` 按来源授权、证据提取、摘要合成和人工复核拆分。
3. `system/memory-context.ts` 对接运行时设置和数据库。`system/bot/` 分别处理 Bot 文件、主题记忆、技能、提示词和角色加载。文件记忆以历史资料形式加入上下文。
4. `context/` 根据模型窗口计算预算，裁剪可选来源，压缩历史并保留工具回执。新增来源在 `sources.ts` 中明确必选或可选规则。`model-pool/gateway/` 在选定路由后应用预算，分别交给 SDK、本机 CLI 或第三方 Provider 执行。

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
