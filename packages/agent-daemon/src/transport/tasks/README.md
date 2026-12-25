# Daemon 任务运行时

每个 `DaemonRuntime` 持有一个 `TaskRuntime`。WebSocket 和 stdio 共用连接鉴权、JSON-RPC 响应和错误映射。`../rpc/tasks.ts` 将已鉴权的连接信息和移动端复核策略交给对应任务处理器。

## 代码入口

| 场景 | 文件 | 职责 |
| --- | --- | --- |
| 接入与装配 | `rpc.ts`、`task-runtime.ts`、`task-host.ts` | 声明调用方身份、收集处理器、连接守护进程服务 |
| 任务指令 | `task-commands.ts`、`task-queries.ts` | 创建、编辑、追问、读取记录、归档和撤回 |
| 回合执行 | `task-state.ts`、`task-lifecycle.ts`、`task-preparation.ts` | 维护执行实例、分配并发槽位、准备环境、处理取消和结束 |
| 排队与续跑 | `task-queue.ts`、`task-follow-ups.ts` | 本地和分布式租约、排队追问、待回答问题 |
| 审批 | `approval-manager.ts`、`plugin-approvals.ts` | 策略、计划审批、撤销、决策持久化、插件与 MCP 回调 |
| 单任务 DAG | `dag-scheduler.ts`、`dag-tools.ts`、`task-delegation.ts` | 内核分派、节点工具、子任务委派 |
| 跨任务 Run | `run-scheduler.ts` | 推进依赖、传播失败、重启恢复 |
| 上下文 | `task-context.ts`、`../context/` | 回合历史、检查点、项目指引、普通对话和群聊上下文 |
| 执行与交付 | `worker-tasks.ts`、`cli-tasks.ts`、`task-worktrees.ts` | 内置 Worker、外部 CLI、隔离工作树与交付操作 |
| 结算 | `task-receipts.ts` | 调用持久化结算、发布通知、失败后重试写入 |

## 修改时需要保持的行为

- 连接身份由传输层提供。处理器使用 `reply` 返回结果，抛出的错误由统一入口映射为 RPC 错误。
- 同一任务可有多个回合。异步回调要核对当前执行实例，旧回合不能清除新回合的状态。客户端断线只释放尚未启动的认领。
- 需要计划审批的任务在审批通过后重新核对范围，再创建隔离工作树、运行项目钩子。终端输出变化会使原有的完成确认失效。
- 结算写入成功后才发布完成事件、推进 Run 或消费下一条指令。重试结算时保留已有副作用，避免重复执行工具。
- 新增任务 RPC 时在对应模块的 `routes` 注册。新增模块在 `TaskRuntime` 装配，重复注册会报错。`task-runtime.test.ts` 核对协议方法覆盖、排队取消和本机审批边界。
