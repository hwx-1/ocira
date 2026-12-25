# Daemon 连接与 RPC

`ws-server.ts` 接入 WebSocket、stdio 和配对客户端。它解析请求、维护连接身份、处理 `auth.*`、按方法名查表，并统一写回 JSON-RPC 响应。未鉴权时只开放鉴权和 `system.ping`。连接级鉴权通过后，业务模块仍要检查账户归属、设备范围和具体权限。

`runtime/daemon-runtime.ts` 为每个守护进程装配一组服务和一张路由表。`start()` 接入进程生命周期，`onReady()` 在监听成功后启动 Bot 同步和积压任务恢复。连接关闭时，`disconnect()` 通知各模块清理聊天流、屏幕会话、终端租约和未开始的任务认领。

## 按功能查找代码

| 功能 | 请求处理 | 相关运行时 |
| --- | --- | --- |
| Bot | `rpc/bots.ts`、`bot-resources.ts`、`bot-automations.ts`、`bot-runs.ts`、`bot-connectors.ts` | 自动运行与提醒由 `BotRunsRpc` 接入 |
| 群聊 | `rpc/groups.ts`、`group-send.ts`、`group-board.ts`、`group-gates.ts` | `runtime/group-discussion.ts`、`group-dispatch.ts`、`group-auto-dispatch.ts`、`group-events.ts` |
| 对话与记忆 | `rpc/chat.ts`、`memory.ts` | `runtime/chat-turns.ts`、`chat-stream.ts`、`context/` |
| 任务与 Worker | `rpc/tasks.ts`、`workers.ts`、`mailbox.ts` | [任务运行时](tasks/README.md)、`runtime/task-host.ts`、`worker-instructions.ts` |
| 插件与技能 | `rpc/plugins.ts`、`plugin-install.ts`、`plugin-panel.ts`、`skills.ts` | 审批桥位于 `tasks/plugin-approvals.ts` |
| 账户、设置与远控 | `rpc/account.ts`、`settings.ts`、`remote.ts`、`computer.ts`、`terminal.ts` | `runtime/connections.ts` 提供连接身份，`daemon-events.ts` 控制广播范围 |
| 模型与工作区 | `rpc/models.ts`、`experts.ts`、`projects.ts`、`attachments.ts`、`files.ts`、`git.ts` | 诊断、主机和迁移分别位于 `rpc/system.ts`、`hosts.ts`、`migration.ts` |

## 新增方法

1. 在协议 SDK 的 `RpcRequestSchema` 中声明方法。在所属业务文件的 `routes` 中实现处理器，多个同类方法可共用 `routeGroup`。
2. 从 `RpcContext` 读取连接身份。用 `reply` 或 `fail` 回复一次请求，`notify` 只通知发起连接。任务事件通过 `DaemonEvents.broadcast` 持久化并投递，已有独立存储的事件通过 `emit` 投递。
3. 新业务模块在 `DaemonRuntime` 中装配并注册。用类型导入和 `Pick` 明确依赖，构造时仅保存依赖，等运行时装配完成后再调用其他模块。
4. `rpc/registry.test.ts` 比对 SDK 全部方法和业务路由，`rpc-contract.test.ts` 验证真实连接的鉴权与错误响应。模块测试可先设置临时数据目录，再动态导入 `testing/daemon-runtime.ts`，避免启动后台服务。
