# 群聊多会话：链路梳理与架构设计

状态：待评审 范围：群聊会话层（群级共享 + 会话级隔离） 输入：`docs/group-sessions-prd.md`、`上下文管理说明.md`、`可靠性改进说明.md` + 现有代码实读。本文只读梳理，不包含业务代码改动。

## 1. 结论先行

- 现状的群聊是**完全群级**的：消息、任务板、计划、决策门、群交接、成员状态、上下文组装、实时事件、远程视图全部以 `group_id` 为唯一键，没有任何"会话"维度。新增会话层的最小改动点集中在 **存储层（新增 `group_sessions` + 各表加 `session_id`）→ 读取入口（消息/任务板/计划/决策门/上下文组装/未读）→ 写入入口（group.send、board、gates、group 事件）→ 事件与远程投影** 四层，不需要新服务、不需要新进程、不需要新队列。
- 架构选择：**单库同进程演进，会话是群内作用域列，不是独立实体容器**。`session_id` 作为可空列落在现有表上，缺省落到群默认会话；群级数据（成员、角色、总控、工作区、群交接）保持 `group_id` 不变。这样旧客户端、旧接口、远程通道只要"不带 session_id"，行为与现在完全一致，回滚只需停用会话层读写路径，不需要数据回退。
- 隔离红线落到 4 个具体函数：`recentGroupDialogue`/`groupHandoffSnapshot`/`taskGroupHandoff`（上下文）、`getGroupMessages`（读）、`listGroupBoardTasks`/`currentGroupPlan`/`listGroupDecisions`（控制面）、`GroupEvents.relayGroupEvent`（事件落库）。其余代码继续按 `group_id` 查询不会泄露，因为会话隔离是"查询必须带 session_id"，不是"禁止带 group_id"。

## 2. 现状链路与证据

### 2.1 群聊与消息存储

- 表结构：`groups`（id/name/project_path/isolation/coordinator_id/group_soul）、`group_members`（含 `membership_id`）、`group_messages`、`group_plans`、`group_handoffs`、`group_board_tasks`、`decision_gates`、`group_requests`。见 `packages/agent-daemon/src/db/schema/groups.ts`、`schema/board.ts`。
- 消息写入：`appendGroupMessage` 只写 `group_id`（`db/groups/messages.ts:22-41`），同时更新 `groups.updated_at`。幂等靠 `(group_id, request_id)` 唯一索引 + `replayGroupSend`（`messages.ts:47-58`、`schema/references.ts:26`），发送结果存在 `group_messages.send_result`。
- 消息读取：`getGroupMessages(groupId, limit=300, viewer)`，只按 `group_id` 排序取尾部（`messages.ts:78-90`）。`group.messages` RPC 直接透传（`transport/rpc/groups.ts:139-155`）。
- 群内时间线语义：一条消息是否"讨论/派发/进度/结果"编码在 `meta.intent/mode` 与 `kind`（text/progress/result/approval/board/collab/gate），没有会话字段。

### 2.2 上下文组装

- 群聊讨论：`snapshotGroupTurn` 拉 `groupReferenceDetails` + `groupHandoffSnapshot` + `recentGroupDialogue`，`buildGroupReply` 拼 system（角色 + group_soul + 群成员名单 + skills + 指令）与 `[...groupHistory, 当前用户消息]`（`transport/context/group-context.ts:19-79`）。
- `recentGroupDialogue(groupId, before, limit=128)` 按 `group_id` 取公开行（`system/group-handoff.ts:124-141`）。
- 群任务上下文：`taskGroupHandoff(task)` 以 `tasks.group_id`/`bot_id` 判定范围，再取群交接快照 + 24 条公开历史 + 群成员名单（`group-handoff.ts:167-205`）。
- 群交接：`group_handoffs` 每群一行，`revision + entries` JSON，编辑走 `editGroupHandoff`（乐观并发 revision）。群交接是**群级**的（PRD 第 5 节），不需要 session_id。
- 压缩：上下文压缩在模型窗口 80% 触发，按当前消息窗口工作，不改变数据源边界（`上下文管理说明.md`）。因此"上下文隔离"只需保证进入压缩流程前的 `groupHistory` 只来自当前会话。

### 2.3 Agent 调度、任务执行与审批

- 发送入口：`group.send`/`group.share` 在 `transport/rpc/group-send.ts`。路由（`groupRoute` → `routeGroupTargets`）决定 mode/目标 Bot；讨论走 `discussion.runGroupChatDiscussion` 或 `coordinator.handle`；派发走 `dispatch.dispatchGroupWork`（`group-send.ts:197-215`）。
- 群调度器状态：`coordinator`（`transport/runtime/group-coordinator.ts`）、`autoDispatch`（`transport/runtime/group-auto-dispatch.ts`，含 `boardClaimingBotIds`/`busyGroupBotIds`）、`currentGroupPlan(groupId)`（`group-send.ts:109-117`，用于阻止重复开工/跳过前置步骤）。三者都按 `group_id` 索引。
- 任务与审批：任务行带 `group_id`/`bot_id`/`workspace_path`；`approvals` 以 `task_id` 为键、`decision_gates` 以 `group_id` 为键（`schema/execution.ts:19-29`、`schema/board.ts:21-37`）。审批结果与任务事件通过 `GroupEvents.relayGroupEvent` 回写群消息（`runtime/group-events.ts:19-121`）：同步 `group.member_status`（按 `groupId+botId`）并 `appendGroupMessage`（无 session 概念）。
- 并行：群内多 Bot 并发以任务工作树 `isolation` 隔离（`groups.isolation`、`transport/tasks/task-worktrees.ts`），会话层不改变工作树隔离。

### 2.4 实时通信与多端同步

- 事件总线：群相关事件只有 `group.updated`、`group.message`、`group.messagesChanged`、`group.member_status`、`group.gate.updated`、`group.board.updated`，载荷只有 `groupId`（扫描 `emit({type:"group.` 全部命中位于 `transport/rpc/*`、`transport/runtime/*`、`system/discussion-dispatch.ts`、`transport/tasks/dag-tools.ts`）。
- WebSocket 广播与客户端消费：`transport/ws-server.ts`、`apps/desktop/src/hooks/useCollab.ts`；桌面端按 `groupId` 收事件并刷新消息列表。
- 远程/移动端投影：`system/remote-groups.ts` 白名单方法（`group.list/group.messages/group.members/group.gate.list/group.send/group.gate.resolve`）与事件投影（`event()` 过滤，只输出 `groupId` 维度）；`group.send` 远程参数被限制为 `{groupId, requestId, mode, content}`（`remote-groups.ts:49-54`）。
- 云端/桌面历史同步：`system/history-sync.ts`、`db/history-journal.ts`（任务历史增量）；`apps/cloud-relay` 为独立中继，不在本次改动面。
- 任务列表同步：`system/remote-sync.ts` 用 `scope("active"|"archived")` 快照增量，是任务维度而非会话维度。

### 2.5 群删除与级联

- `deleteGroup` 事务删除 `chat_messages/chat_sessions(group)`、`decision_gates`、`group_requests`、`group_handoffs`、`group_messages`、`group_plans`、`group_members`、`group_board_tasks`、`groups`（`db/groups/groups.ts:48-63`）。会话表加入后必须在此补齐 `group_sessions` 与 `group_session_reads` 以及带 `session_id` 的 `tasks`（或按 Q1 保留任务）。

### 2.6 已确认的现状约束（影响设计）

| 约束 | 证据 | 对设计的影响 |
| --- | --- | --- |
| 幂等键是 `(group_id, request_id)` | `references.ts:26` | 会话层不另建幂等体系；`session_id` 加入 `requestHash` 计算即可，旧键继续生效 |
| `tasks.group_id` 是群归属事实来源 | `group-handoff.ts:170`、`tasks` 查询 | `tasks` 加 `session_id`，但历史任务回填必须与 `group_messages.task_id` 一致 |
| 事件载荷只有 `groupId`，桌面端只按群订阅 | `group-events.ts`、`remote-groups.ts` | 事件契约只能**新增**可选 `sessionId`，旧客户端忽略未知字段仍工作 |
| 远程 `group.send` 严格键白名单 | `remote-groups.ts:50-54` | 远程暂不接受 `session_id`（一期），显式落在默认会话；开放前需同步改 allow-list |
| `group_plans`/`currentGroupPlan` 为群粒度 | `group-send.ts:109` | 计划必须按会话隔离，否则会话 B 会被告知"已在当前计划中" |
| 群交接按群唯一 | `schema/groups.ts:41-46` | 保持群级共享，不随会话删除，不做 session 过滤（PRD 风险 1 已接受） |
| `autoDispatch` 用 `busyGroupBotIds(groupId)` | `group-send.ts:97` | 并行会话争抢同一个 Bot：二期如需"同一 Bot 跨会话限流"，入口在此函数 |

## 3. 目标架构

### 3.1 边界划分

- **群级（`group_id`，不动）**：`groups`、`group_members`、`group_soul`、`coordinator_id`、`project_path`、`isolation`、`group_handoffs`、群任务工作树策略、群级长期记忆。
- **会话级（新增 `session_id`，缺省回落到群默认会话）**：`group_messages`、`group_plans`、`group_board_tasks`、`decision_gates`、`group_requests`、`tasks`、群内私聊 `chat_sessions.group_id` 关联（建议随会话，见 PRD Q2）。
- **会话元数据**：新增 `group_sessions`、`group_session_reads`。

### 3.2 数据模型

```
group_sessions(
  id TEXT PK, group_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '新对话',
  title_source TEXT NOT NULL DEFAULT 'default', pinned_at INTEGER, archived_at INTEGER,
  last_message_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, deleted_at INTEGER
)
UNIQUE INDEX idx_group_sessions_default ON group_sessions(group_id) WHERE title_source='default' AND deleted_at IS NULL
INDEX idx_group_sessions_order ON group_sessions(group_id, pinned_at DESC, updated_at DESC)

group_session_reads(
  group_id TEXT NOT NULL, session_id TEXT NOT NULL, viewer TEXT NOT NULL,  -- owner 或 device id
  last_read_message_id INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
  PRIMARY KEY(session_id, viewer)
)
```

存量表统一加 `session_id TEXT`（可空）并建索引：

- `ALTER/建索引`：`group_messages(group_id, session_id, id)`、`group_plans(group_id, session_id, source_id)`、`group_board_tasks(group_id, session_id, created_at)`、`decision_gates(group_id, session_id, created_at)`、`group_requests(group_id, session_id)`、`tasks(group_id, session_id, created_at)`、`chat_sessions(session_id)`（注意该表已有 `id`，列名用 `group_session_id` 避免歧义，见 3.4）。
- 保留 `group_id` 列作为冗余与现有查询兼容；不修改任何既有列的类型、语义或主键，`group_messages.id` 保持 AUTOINCREMENT 不变（AC14 要求 ID/顺序不变）。
- 引用完整性检查表 `schema/references.ts` 需要登记新索引；`initializeSchema`（`schema/index.ts`）按现有约定追加 `migrateGroupSessions(db)`，并在 `historyTables` 之前执行，保证同一事务内建表+加列+建索引完成。

### 3.3 解析规则（唯一入口）

新增一个纯函数 `resolveGroupSession(groupId, sessionId?, { allowDeleted? })`，语义固定为：

1. `sessionId` 缺省/空 → 取该群 `title_source='default' AND deleted_at IS NULL` 的会话（迁移时保证存在且唯一；缺失即报"群聊会话未初始化"，触发按群懒迁移，见 4）。
2. `sessionId` 存在且属于该群 → 返回；不属于该群（跨群引用）→ 与不存在同错，禁止访问。
3. `archived_at IS NOT NULL` → 读允许；写（消息/派发/计划/决策门/审批/撤回/编辑）在路由层统一拒绝（对应 PRD F6/AC7），错误信息固定为"会话已归档，请先取消归档"。
4. `deleted_at IS NOT NULL` → 读/写均拒绝；查询过滤 `deleted_at IS NULL`。

所有既有接口在路由层调用该函数，并把解析出的 `session_id` 显式下传到仓储函数。**仓储函数签名改为必填 `sessionId`，由路由层负责缺省回落**——这是把"默认会话兼容"收口到单点的关键，避免 20 余处调用各自实现回落而漂移。

### 3.4 隔离改动的精确位置

| 链路 | 文件 | 改动 |
| --- | --- | --- |
| 消息写 | `db/groups/messages.ts` `appendGroupMessage` | 入参加 `sessionId`，INSERT 加列，更新 `groups.updated_at` 同时更新 `group_sessions.updated_at/last_message_at` |
| 消息幂等 | 同上 `replayGroupSend` | `(group_id, request_id)` 索引不动；`requestHash` 追加 `sessionId`，防止同 requestId 落到别的会话 |
| 消息读 | 同上 `getGroupMessages`；`transport/rpc/groups.ts` `group.messages` | 加 `sessionId` 条件；`includeActiveReplies` 的类型 `group-dispatch`/`discussion` 也需按 session 名过滤活动回复 |
| 讨论上下文 | `system/group-handoff.ts` `recentGroupDialogue`/`groupHandoffSnapshot`/`taskGroupHandoff`/`publicGroupSource` | `recentGroupDialogue`、`publicGroupSource` 与 `replyToId` 校验加 `sessionId`；`groupHandoffSnapshot` 只变群级 core，`receipts()` 需按 session 过滤（近期任务回执不能跨会话带入） |
| 讨论装配 | `transport/context/group-context.ts` `snapshotGroupTurn`/`buildGroupReply` | `GroupTurn` 增加 `sessionId`；`groupReferenceDetails`（近期工作树记录）按会话过滤；`rosterHint`（群成员）保持群级 |
| 派发 | `transport/runtime/group-dispatch.ts`、`runtime/group-auto-dispatch.ts`、`system/discussion-dispatch.ts`、`runtime/group-coordinator.ts` | `dispatchGroupWork` 入参加 `sessionId` 透传到任务创建；`autoDispatch` 的 `busyGroupBotIds`/`boardClaimingBotIds`/状态消息查询按 session 过滤；自动派活只能在触发消息所在会话内派发 |
| 计划/决策门/看板/协作 | `db/groups/plans.ts`、`decisions.ts`、`board.ts`、`requests.ts`，`rpc/group-board.ts`、`rpc/group-gates.ts`、`system/group-requests.ts` | 写路径写入 `session_id`；`currentGroupPlan`、`listGroupBoardTasks`、`listGroupDecisions` 等加 session 过滤；`group-send.ts` 中"已在当前计划中"检查按会话 |
| 任务事件回写 | `runtime/group-events.ts` `relayGroupEvent` | `groupTasks` 缓存改为 `taskId → {groupId, sessionId, botId}`（从 `getTask` 读 `session_id`），`post()` 写入 `session_id`，`group.message` 事件带 `sessionId`；`member_status` 需带 `sessionId` 或改为 session 作用域 key |
| 任务上下文 | `system/group-handoff.ts` `taskGroupHandoff`/`groupWorkerScope` | 以 `task.session_id` 取对应会话历史与回执，避免跨会话读进度 |
| 群内私聊 | `schema/chat.ts`、`rpc/groups.ts` `group.botChat.open`、`db/chat/*` | `chat_sessions` 增 `group_session_id`；`getOrCreateGroupBotChat` 唯一键 `(group_id, bot_id)` 需改为 `(group_id, group_session_id, bot_id)`，**这是现有唯一索引的冲突点**（见 5.3） |
| 实时事件 | `transport/ws-server.ts`/通配广播、`runtime/daemon-events.ts` | 事件对象追加可选 `sessionId`（不改任何既有字段）；新增 `group.session.updated` 用于会话元数据变更；`group.messagesChanged` 需带 `sessionId` 让客户端只刷新当前会话 |
| 远程投影 | `system/remote-groups.ts` | `visible/message/event` 增 `sessionId` 透传，但 `denial()` 白名单一期不接受 `sessionId`（落默认会话）；`event()` 必须保留 `sessionId` 字段供新端过滤，旧端忽略 |
| 客户端 | `apps/desktop/src/hooks/useCollab.ts`、会话列表组件、`apps/desktop/src/dev/mock-daemon.ts`、`apps/harmony/web/test/desktop.ts` | 只改桌面端，新增会话列表与状态；`mock-daemon` 与 harmony 测试桩补方法名；`group.send` 调用点（`useCollab.ts:951`）增传 `sessionId` |
| 协议 | `packages/protocol-sdk/src/command-contracts.ts`、`rpc.ts`、`rpc-client.ts` | 新增 `group.session.*` 方法与类型；`group.send` 契约允许可选 `sessionId`（`passthrough` 已允许未知字段，但契约显式声明并校验 `.max(64).optional()`）；`rpc-client.ts` 新增方法条目，`group.send` 的 `remote/offline/receipt` 属性不变 |
| 群删除 | `db/groups/groups.ts` `deleteGroup` | 级联增删 `group_session_reads`、`group_sessions`、群内私聊按 session 关联一并清理；`tasks` 按 Q1 结论（建议保留任务历史，仅断开关联/标记 session 删除） |

### 3.5 不变量

1. **隔离**：`recentGroupDialogue`、`groupHandoffSnapshot.receipts`、`getGroupMessages`、`taskGroupHandoff`、`listGroupBoardTasks`、`currentGroupPlan`、`listGroupDecisions`、未读计算 8 个读点必须带 `session_id`；代码评审与测试用 grep 级检查确认无遗漏（可加一条测试：在 S1/S2 各写标记消息后断言所有读点不出现另一会话内容，覆盖 AC10）。
2. **默认会话唯一**：每群最多一个 `title_source='default'` 的活跃会话，由部分唯一索引在 SQLite 层强制。
3. **归档只读**：拒绝发生在路由层统一前置检查，而不是各仓储函数。
4. **幂等不变量**：`(group_id, request_id)` 仍是唯一幂等键，不受会话影响；`requestHash` 包含 `sessionId`，保证"同 requestId 不同会话"被拒而不是静默串会话。

## 4. 迁移策略与旧数据兼容

### 4.1 迁移步骤（在 `initializeSchema` 单事务内按现有惯例执行，可重入）

1. 建 `group_sessions`、`group_session_reads` 与索引（`CREATE IF NOT EXISTS`）。
2. 给存量表加 `session_id` 列（`PRAGMA table_info` 判定，与现有 `migrateGroups` 写法一致，可重复执行）。
3. 为每个 `groups` 行创建默认会话：`id='gs_<group_id>'`（确定性 ID，保证重复执行不产生第二条），`title=name||' · 默认会话'`，`title_source='default'`；`INSERT ... ON CONFLICT(id) DO NOTHING`。
4. 回填：
   - `UPDATE group_messages SET session_id = (SELECT id FROM group_sessions WHERE group_id = group_messages.group_id AND title_source='default') WHERE session_id IS NULL`；同法回填 `group_plans`、`group_board_tasks`、`decision_gates`、`group_requests`、`tasks`、`chat_sessions`。
   - `group_sessions.last_message_at` 由 `MAX(group_messages.created_at)` 回填，`updated_at` 取 `groups.updated_at`。
5. 回填完成后再建 `(group_id, session_id, ...)` 复合索引，避免迁移期间写放大；不必加 `NOT NULL` 约束（SQLite 对已有表加非空约束需重建表，会改变消息表 id 序列与行顺序，违背 AC14；改由应用层保证，读取时 `session_id IS NULL` 行按默认会话兜底作为防御）。
6. **大数据量**：`initializeSchema` 是同步单事务，逐群 UPDATE 在消息百万级时会拉长启动时间。建议迁移上限超过阈值（如 50 万条 `group_messages`）时改为在 `startup-recovery`/`jobs` 中按群分批提交，记录 `group_sessions.migrated_at` 断点，迁移中的群在 API 层以内存回落（缺省会话按 group 解析时使用回退 ID）保持可用。该分支仅在压测确认需要时启用，默认仍走同步事务，避免为未验证的大库假设加复杂度。
7. **回滚**：不删任何旧列与旧 API。关闭会话层可退回单会话视图：客户端不传 `sessionId` 即全部落默认会话（旧客户端行为天然如此）；新写入的会话数据保留但不可见，不丢消息；如必须彻底回退，保留列、停止读写即可，不需要 down-migration。唯一不可逆项是 `chat_sessions` 唯一索引变更（5.3），需专门 double-write 处理。

### 4.2 旧客户端 / 旧端兼容矩阵

| 调用方 | 行为 | 保障 |
| --- | --- | --- |
| 旧桌面端 `group.send`/`group.messages`/看板/决策门 | 不传 `sessionId` | `resolveGroupSession` 回落默认会话，与当前行为一致（AC17） |
| 旧桌面端 `group.botChat.open` | 不传 `sessionId` | 落默认会话的对应私聊 |
| 旧桌面端事件订阅 | 忽略 `sessionId`/未知事件类型 | 已核实 `apps/desktop/src/hooks/useCollab.ts:690-787` 的事件处理是顺序 `if` 且无 `default` 抛错分支，未知 `type` 与多余字段均被静默忽略 |
| 新桌面端 ↔ 旧引擎 | 旧引擎不认识 `group.session.*` | 客户端按 `rpc` 未知方法错误降级为单会话（隐藏会话列表），需在桌面端做一次能力探测 |
| 远程/移动通道 | `group.send` 白名单拒绝 `sessionId` | 一期远程只操作默认会话；远程打开非默认会话列 P1 |
| 新客户端写归档会话 | 服务端拒绝 | 固定错误码/文案，客户端提示"会话已归档" |

## 5. 关键权衡、失败模式与回滚

### 5.1 权衡

| 决策 | 备选 | 选择理由 |
| --- | --- | --- |
| 会话列为可空 + 应用层回落 | 立即 NOT NULL 约束 | 避免 SQLite 重建表破坏消息 ID/顺序（AC14），且让回滚与旧端兼容零成本 |
| 默认会话 ID 确定性 `gs_<group_id>` | 随机 ID 存映射表 | 迁移幂等无需查表；回填 SQL 可直接子查询定位 |
| 会话元数据放独立表而非 JSON 列在 `groups` | 存 `groups` 列 | 列表排序/置顶/归档/未读游标需要索引与并发更新；避免群行写放大（`groups` 已被高频 `updated_at` 更新） |
| 归档只读在路由层统一检查 | 仓储层逐函数检查 | 一处收口，防止漏检；仓储保持纯查询 |
| 群交接保持群级 | 按会话过滤 | PRD 已确认群级共享；按会话过滤会切断"长期决策"价值且迁移需重填来源会话 |
| 未读放 `group_session_reads` 独立表 | 存客户端本地 | PRD F10 与 AC11 要求重启/换端一致，必须落库；服务端只记游标不推推送 |

### 5.2 失败模式

| 场景 | 现象 | 处理 |
| --- | --- | --- |
| 迁移中途进程被杀 | 部分表有 `session_id`、部分行 NULL | 单事务提交则整体回滚；分批模式按 `migrated_at` 续跑，NULL 行由兜底查询归默认会话 |
| 回填 SQL 漏了某张表 | 该表行 `session_id` 长期为 NULL，默认会话兜底可读，新建会话查不到历史（符合预期），但该表项可能泄漏到会话过滤之外 | 用引用表清单 + 测试逐表断言"NULL 行数 = 0"；查询统一加 `COALESCE(session_id, <default>)` 过保守双保险 |
| 用户在会话 S1 发送消息但请求超时后重试落在 S2 | 重复派发 / 串会话 | `sessionId` 进 `requestHash`，同 requestId 不同会话直接冲突报错；客户端重试必须复用原 sessionId（PRD 8 异常表） |
| 客户端切换会话时任务事件继续到达 | 旧会话消息被追加到当前视图 | 事件带 `sessionId`，客户端按 sessionId 分桶；列表未读由游标推进计算，不依赖当前打开视图 |
| 归档会话收到后台任务结果 | 任务结果写入归档会话并触发未读 | `relayGroupEvent` 落库照常、未读不推进（PRD AC18），推送前检查 `archived_at` |
| 同一 Bot 在两个会话同时被 @ | 并行任务共享工作树导致冲突（`isolation=local` 时同目录） | 现有 `isolation` 策略不变；PRD 已列为已知限制；若撞车，`busyGroupBotIds` 可扩展为按 Bot 跨会话加锁（二选一，二选一会话级排队，见 5.4） |
| 删除会话时任务在跑 | 孤儿任务回写消息到已删会话 | 删除前检查存在 `running/queued/waiting_input` 任务则拒绝（PRD F7/AC9）；后台清理时对已删除会话的 `appendGroupMessage` 直接丢弃并记录 |
| 群删除与新表级联遗漏 | 残留可查询会话与游标 | `deleteGroup` 事务补 `group_session_reads`、`group_sessions`；AC19 断言查询为空 |
| 未读游标引用的 `last_read_message_id` 已删除/被撤回 | 未读计算异常 | 游标只做 `id > last_read` 比较，不回查消息存在性；游标大于最大 ID 时视作全部已读 |

### 5.3 已知冲突点：群内私聊唯一索引

`schema/chat.ts` 现为 `UNIQUE INDEX idx_chat_sessions_group_bot ON chat_sessions(group_id, bot_id) WHERE group_id IS NOT NULL`，即每群每 Bot 只有一条私聊。会话级私聊（PRD Q2 倾向随会话）与此冲突，需在建索引前做 SQLite **重建索引**：drop old index → create new index on `(group_id, group_session_id, bot_id) WHERE group_id IS NOT NULL`（索引重建不重建表，消息 ID 不受影响），并在迁移期回填 `group_session_id` 为默认会话。回滚需同样重建旧索引，且当同群同 Bot 已存在多条私聊时旧唯一索引无法重建——因此**若 Q2 定为随会话，此变更不可干净回滚**，须在评审时接受或改为"一期私聊仍随群（群级唯一），不参与会话隔离"（推荐，改动最小，可回滚）。

### 5.4 并发与资源

- 会话级并行 = 现有群内并行 + 跨会话并行。执行层（任务工作树、`semaphore`/`run-scheduler`）本来就按任务粒度调度，不需要新机制。
- 需要新增的单点是 **每 Bot 并发上限**是否跨会话计算。一期建议：`busyGroupBotIds` 保持群级（同一 Bot 同时只跑一个任务，跨会话排队），理由是不引入新的跨会话互斥与死锁面；代价是跨会话并行需不同 Bot（PRD F11 示例正是不同 Bot）。若要放宽，改动点只在 `autoDispatch.boardClaimingBotIds`/`dispatch.busyGroupBotIds` 的查询条件。

### 5.5 分阶段实施与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0-1 数据层 | `group_sessions`/`group_session_reads` 建表；存量表加列回填；`resolveGroupSession`；`group.messages` 与 `getGroupMessages` 支持 session；`group.send` 接受可选 sessionId 并写入 | AC14/AC15/AC16/AC17；`pnpm --filter @myagent/daemon test` 中消息/幂等/迁移相关用例通过（含新增 `db/group-sessions-migration.test.ts`）；迁移前后对同一库做 SQL 断言行数/ID/顺序一致 |
| P0-2 控制面隔离 | `group_plans`/`group_board_tasks`/`decision_gates`/`group_requests`/`tasks` 全部按会话；`group-events`、`autoDispatch`、协调器、`currentGroupPlan` 按会话 | AC1/AC2/AC10/AC13/AC18；新增测试：两会话并行派发互不串消息与计划；`group.messages` 两会话隔离 |
| P0-3 上下文 | `snapshotGroupTurn`、`recentGroupDialogue`、`groupHandoffSnapshot.receipts`、`taskGroupHandoff` 按会话；群交接保持群级 | AC2/AC10；测试断言模型入参 messages 只含本会话，system 含 group_soul + 群交接 + 群成员 |
| P0-4 会话管理接口与客户端 | `group.session.create/list/rename/pin/archive/unarchive/delete`、未读、自动命名（本地截断）、桌面端会话列表与状态点、事件带 sessionId | AC3–AC9/AC11/AC12/AC19/AC20；桌面端群聊 10 项测试补齐会话项；`pnpm --filter @myagent/desktop typecheck` |
| P0-5 远程与兼容 | 远程视图透传 sessionId（不开放非默认会话）；旧端降级验证；群删除级联补齐 | AC17/AC19；远程 `remote-groups` 测试保留原白名单行为 |
| P1 | 会话搜索、拖拽排序、会话级导出（PRD F13–F15） | 按 PRD P1 规则 |

每阶段完成即保留可回滚态（列与表只增不减），P0-1 到 P0-4 可独立停用客户端入口。

## 6. 影响文件清单（按改动强度）

**必改（核心）**

- `packages/agent-daemon/src/db/schema/groups.ts`（新表 + `migrateGroupSessions`）、`schema/index.ts`（注册迁移）、`schema/references.ts`（登记新列/索引）、`schema/chat.ts`（私聊会话列/索引，视 Q2）
- `packages/agent-daemon/src/db/groups/messages.ts`、`plans.ts`、`decisions.ts`、`board.ts`、`requests.ts`、`groups.ts`
- `packages/agent-daemon/src/system/group-handoff.ts`、`system/discussion-dispatch.ts`、`system/group-requests.ts`、`system/remote-groups.ts`
- `packages/agent-daemon/src/transport/context/group-context.ts`
- `packages/agent-daemon/src/transport/rpc/group-send.ts`、`rpc/groups.ts`、`rpc/group-board.ts`、`rpc/group-gates.ts`、新增 `rpc/group-sessions.ts`
- `packages/agent-daemon/src/transport/runtime/group-events.ts`、`group-dispatch.ts`、`group-auto-dispatch.ts`、`group-discussion.ts`、`group-coordinator.ts`
- `packages/protocol-sdk/src/rpc.ts`、`rpc-client.ts`、`command-contracts.ts`
- `apps/desktop/src/hooks/useCollab.ts` + 群聊视图组件（会话列表/状态/草稿/未读）

**需回归测试（不改或小改）**

- `transport/tasks/*`（任务建表写入 `session_id`、工作树、审批）、`transport/bot-chat.test.ts`、`group-completion.test.ts`、`group-board-auto-dispatch.test.ts`、`group-coordinator.test.ts`、`transport/rpc/registry.ts`（注册新路由）
- `apps/desktop/src/dev/mock-daemon.ts`、`apps/harmony/web/test/desktop.ts`（测试桩补方法）
- `system/startup-recovery.ts`、`startup-runtime.ts`（如启用分批迁移）

**不受影响（明确保持群级）**

- `db/schema/execution.ts`（`approvals` 以 task 为键）、`system/history-sync.ts`、`remote-sync.ts`、`apps/cloud-relay`、`apps/web`、`packages/mobile-shared`（远程一期不开放非默认会话）

## 7. 风险与未决

| 风险 | 等级 | 缓解/需确认 |
| --- | --- | --- |
| 群内私聊随会话（Q2）导致唯一索引不可干净回滚 | 高 | 建议一期私聊仍随群；若随会话，在评审中显式接受不可回滚并保留双写窗口 |
| 迁移在同步启动事务内回填百万级消息阻塞启动 | 中 | 阈值触发的分批迁移 + 断点；默认同步与现有迁移一致，不提前优化 |
| 旧客户端对新增事件 `type`、新增字段的容错 | 低 | 已核实事件处理无严格校验（`useCollab.ts:690-787`）；仍建议新增会话事件复用 `group.updated` + 附加字段，减少分支 |
| 客户端切会话时活动回复/流式事件错挂 | 中 | 所有活动回复与 `group.message` 事件必须带 `sessionId`；`includeActiveReplies` 按会话过滤 |
| 跨会话同文件并发修改（PRD 已知限制） | 中 | 沿用工作树隔离机制；`isolation=local` 的群并行修改需强调提示 |
| 自动命名与未读口径边界（Q3/Q4/Q7） | 低 | 一期本地截断、本机偏好、每群 100 会话上限 |
| `tasks.group_id`/`bot_id` 由 `migrateTaskExecution` 后加（`schema/tasks.ts:154-159`），`chat_sessions.group_id` 由 `migrateChatSessions` 后加 | 中 | 会话迁移必须排在 `migrateTaskExecution`/`migrateChatSessions` 之后（挂在 `schema/index.ts` 末尾、`historyTables` 之前）；测试用两个版本冷启的库验证列存在与回填 |
| 删除会话的任务历史保留策略（Q1） | 中 | 建议保留任务历史只读、仅令会话不可查询（修改 `deleteGroup` 旁路），与现有群删除"任务不随群删"的口径对齐 |
