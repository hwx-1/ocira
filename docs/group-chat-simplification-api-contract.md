# 群聊极简化 · API 契约与差异说明

状态：架构评审稿（源码核对，未运行）  
范围：桌面端群聊所用 RPC 的现状契约、前端需要的数据、以及本轮建议「不新增/可选新增」的边界。  
配套：`docs/group-chat-simplification-prd.md`、`docs/group-chat-simplification-architecture.md`

> 约定：本轮以复用现有 RPC 为默认。任何标 **[提议/RFC]** 的接口未获批不得实现，未获批前 C 端按降级方案实现。

## 1. 现有 RPC 契约（已核对）

所有方法名注册在 `packages/protocol-sdk/src/rpc.ts`（`group.thread.list/create/rename/delete` 于 519-522 行）；处理在 `packages/agent-daemon/src/transport/rpc/groups.ts`。

### 1.1 `group.thread.list`

- 请求：`{ groupId: string }`
- 响应：`GroupThreadInfo[]`
```ts
interface GroupThreadInfo {
  id: string; groupId: string; title: string; isDefault: boolean;
  messageCount: number; lastMessagePreview?: string; lastMessageAt?: number;
  createdAt: number; updatedAt: number;
}
```
- 排序：`updated_at DESC, is_default DESC, created_at DESC`（`db/groups/threads.ts:90`）
- 远程端（非桌面）裁剪为 `{ id, title, isDefault, updatedAt }`（`groups.ts:158`）。
- 失败：`群聊不存在`。
- 前端消费：`apps/desktop/src/hooks/useCollab.ts:265-270`；事件 `group.thread.updated` 触发刷新（690-694）。

> 说明：`updated_at` 在发消息、重命名、自动命名时更新（`messages.ts:54`、`threads.ts:112/126`），因此列表排序可近似最近活跃。若要求严格按「最近消息时间」排序，前端可用 `lastMessageAt ?? updatedAt` 排序（推荐）。

### 1.2 `group.thread.create`

- 请求：`{ groupId: string; title?: string }`
- 响应：`GroupThreadInfo`
- 行为：先确保默认对话存在；`title` 经 `trim().slice(0,60)`，空则「新对话」；新 ID 为 `gth_<8位uuid>`；**不幂等**，每次调用新建一条；发出 `group.thread.updated`。
- 失败：`群聊不存在`。
- 前端消费：`useCollab.ts:1051-1067`；`GroupChatView.tsx:909-926`（创建后置为当前并聚焦输入框）。

### 1.3 `group.thread.rename`

- 请求：`{ groupId: string; threadId: string; title: string }`
- 响应：`{ renamed: true; thread: GroupThreadInfo }`
- 校验：服务端 `title.trim().slice(0,60)`，空则抛 `对话标题不能为空`；不存在则抛 `群对话不存在`；超出 60 字符静默截断（前端需自行校验提示）。
- 副作用：更新 `group_threads.title/updated_at`、`groups.updated_at`，发出 `group.thread.updated`。手动重命名后自动命名不再覆盖（`maybeAutoTitleGroupThread` 仅当 `title === "新对话"` 且 `is_default !== 1`）。

### 1.4 `group.thread.delete`

- 请求：`{ groupId: string; threadId: string }`
- 响应：`{ deleted: boolean }`
- 行为：`forget` 总控上下文；默认对话抛 `默认主对话不能删除`；不存在返回 `deleted:false`；删除该对话的 `group_messages`、`group_plans` 及由计划生成的 `group_board_tasks`；删除 `group_threads` 行（触发 `drop_thread_grant` 清理审批授权）；清空模型上下文摘要；发出 `group.thread.updated`。
- **未校验运行中任务**（`threads.ts:131-146`）——见差异 D-3。

### 1.5 `group.messages`

- 请求：`{ groupId: string; threadId?: string; limit?: number; includeActiveReplies?: boolean }`
- 响应（桌面）：`{ groupId: string; threadId: string; messages: GroupMessageView[]; plan?: PlanSnapshot }`
- 行为：`resolveGroupThreadId` 解析/回退默认对话；`getGroupMessages` 按对话过滤，倒序取 `limit` 再反转（桌面默认 300，无上限校验；远程夹在 1..300）。`m` 为消息行：`{ id, groupId, threadId, sender, botId, kind, content, taskId, meta, createdAt, attachments?, images? }`。
- 失败：`群聊不存在`、`群对话不存在`。
- 前端消费：`useCollab.ts:311-327`。

### 1.6 相关既有 RPC（复用，不改）

| 方法与用途 | 与群聊极简化的关系 |
| --- | --- |
| `group.list` → `GroupInfo[]`（含 `memberIds`、`threads`、`defaultThreadId`） | 群列表与拼图头像的成员来源 |
| `group.members` → 成员状态（含 `threadId`） | 群级状态、按对话状态过滤所需原始数据 |
| `group.board.list` / `group.gate.list` / `worker.list` | 任务板、决策门、执行记录入口 |
| `group.create/rename/delete/updateProjects/updateIsolation` | 群信息面板与 ⋯ 菜单 |
| `group.soul.get/save`、`group.handoff.read/edit` | 群规范、群交接（仅本机桌面） |

### 1.7 事件契约（已核对）

| 事件 | 载荷要点 | 对未读/状态推导的作用 |
| --- | --- | --- |
| `group.thread.updated` | `{ groupId, threadId? }` | 刷新 `group.thread.list`，比较 `messageCount/lastMessageAt` 推导未读 |
| `group.message` | `{ groupId, threadId, message }` | 新消息落库（`group-send.ts:225` 等）——服务端 emit |
| `group.messagesChanged` | `{ groupId, threadId?, messages }` | 编辑/撤回类变更（`group-send.ts:33-36`） |
| `group.chat_stream` | `{ groupId, threadId, botId, streamId, phase, ... }` | 流式回复进度；`threadId` 缺省落默认对话 |
| `group.updated` | `{ groupId }` | 群信息/成员变更（拼图头像刷新依据） |
| `group.board.*` / `group.gate.*` | 任务与决策变更 | 下拉项状态标签（执行中/待审批） |

## 2. 前端新增数据契约（本地，不涉及后端）

### 2.1 最近对话（`apps/desktop/src/lib/group-last-thread.ts`）

```ts
// localStorage key: `ocira.groupChat.lastThread.v1:${accountKey}`  （accountKey 取 GroupChatView 的 accountKey/groupViewScope）
// value: { [groupId: string]: { threadId: string; updatedAt: number } }
type LastThreadMap = Record<string, { threadId: string; updatedAt: number }>;
```
- 写入时机：切换对话、打开群自动落点、新建对话、删除当前对话回退后。
- 读取顺序：记录且存在 → `lastMessageAt ?? updatedAt` 最大的对话 → 默认对话。
- 失败降级：storage 异常时退化为组件内存 Map，不抛错。

### 2.2 未读游标（`apps/desktop/src/lib/group-unread.ts`）

```ts
// localStorage key: `ocira.groupChat.read.v1:${accountKey}`
// value: { [groupId: string]: { [threadId: string]: { lastMessageAt: number; messageCount: number; readAt: number } } }
type ReadCursorMap = Record<string, Record<string, { lastMessageAt: number; messageCount: number; readAt: number }>>;
```
- `isUnread(thread, cursor)`: 当前对话恒为 `false`；否则 `thread.lastMessageAt > cursor.lastMessageAt` 或 `thread.messageCount > cursor.messageCount`；无 cursor 时仅用 `lastMessageAt > groupOpenedAt` 判定，避免首次打开大量误报。
- 推进时机：打开/停留在该对话、消息窗口加载完成、点击未读项。
- 群级未读：任一群内对话 `isUnread` 为真即群行显示未读点。
- 限制：不是服务端权威未读；`messageCount` 差值会包含结果/协作消息；若产品要求精确数字，需后端游标（RFC-4）。

### 2.3 群内搜索（`apps/desktop/src/lib/group-search.ts`，一期）

```ts
type GroupSearchHit =
  | { kind: "thread"; groupId: string; threadId: string; title: string }
  | { kind: "message"; groupId: string; threadId: string; threadTitle: string; messageId: number; createdAt: number; snippet: string };
```
- 标题命中：来自 `group.thread.list` 全量结果。
- 消息命中：仅来自 `useCollab` 已加载的 `messagesByThread`（各对话已加载窗口）与 `lastMessagePreview`（可标注「来自摘要，定位需打开对话」）。
- 定位：点击消息结果 → 切到该对话 → 等待该对话消息加载完成 → 在时间线按 `messageId` 定位并临时高亮；目标不在已加载窗口时提示「该消息在更早历史中」并停止跳转（一期降级）。
- 空结果与错误区分（PRD 6.7）。

`GroupChatView` 需提供的最小内部能力：
- `messagesByThread: Map<threadId, GroupMessageView[]>`（当前 `collab.streams` 已按 threadId 存储，需确认读取接口，实现时核对 `lib/group-stream-store`）
- 时间线节点可被 `messageId` 查询/滚动到视口（需在消息渲染处加 `data-message-id`，当前未检索到，实现时核对）

## 3. 可选新增后端接口（需 RFC，默认不实现）

### 3.1 `group.messages.search` **[提议/RFC]**（满足 AC-15 未加载历史）

```ts
// 请求
{
  groupId: string;
  threadId?: string;      // 不传 = 跨该群全部对话
  query: string;          // 1..100 字符
  limit?: number;         // 默认 20，最大 50
  cursor?: string;        // 分页游标（可选）
}
// 响应
{
  groupId: string;
  hits: Array<{
    threadId: string;
    threadTitle: string;
    messageId: number;
    createdAt: number;
    sender: "user" | "bot" | "system";
    snippet: string;      // 命中高亮片段（服务端截取，不返回全文）
  }>;
  nextCursor?: string;
  truncated: boolean;
}
```
- 鉴权/范围：仅本机桌面（remote 直接拒绝或按远程策略裁剪）；不得跨群；不返回附件二进制。
- 实现建议：对 `group_messages` 按 `(group_id, thread_id)` 与 `content LIKE ?`（或 FTS5 虚表）检索；SQLite 已有 `idx_group_messages_thread(group_id, thread_id, id)`，按需评估 FTS 索引迁移。
- 性能目标：单群 10k 消息量级下 P95 < 150ms；结果上限 20/50 条。
- 迁移：若用 LIKE 无需迁移；若用 FTS 需新增虚表与回填。
- 契约注册点：`packages/protocol-sdk/src/rpc.ts` 方法表 + `transport/rpc/groups.ts` + `remote-groups.ts` 白名单。
- 回滚：移除方法即可，不改变已有数据。

## 4. 差异清单（现状 vs 本轮需要）

| 编号 | 差异 | 现状证据 | 本轮处置 | 归属 |
| --- | --- | --- | --- | --- |
| D-1 | 最近对话不持久 | `GroupChatView.tsx:315` 内存 ref；872-878 回退 `known[0]` | 前端 `localStorage`（§2.1） | 前端 |
| D-2 | 无按对话未读 | 仓库无 unread/read 字段或 RPC；仅 `GroupNavigation` `isLive` 与群级 `statuses` | 前端游标推导（§2.2） | 前端 |
| D-3 | 删除对话不校验运行中任务 | `threads.ts:131-146` 只查 `is_default` | 一期前端二次确认 + 运行中任务提示；服务端保护走 RFC-2 | 前端 + 后续 RFC |
| D-4 | 创建对话不幂等 | `groups.ts:160-168` 每次新 ID | 前端防重复提交（当前已在未发消息的新对话时不重复调用） | 前端 |
| D-5 | 无跨对话/历史搜索 | 无对应 RPC；`GroupHistorySearch` 仅当前已加载 | 一期前端窗口内搜索；未加载历史走 RFC-1 | 前端 + 可选后端 |
| D-6 | 滚动锚点键缺 threadId | `GroupChatView.tsx:235` `group-chat:${groupId}` | 前端改为含 threadId（ADR-05） | 前端 |
| D-7 | 重命名超长静默截断、空校验仅报错串 | `threads.ts:109-112`；前端 `commitThreadRename` 静默忽略空 | 前端 1–60 校验与提示，沿用服务端错误串 | 前端 |
| D-8 | `group.thread.list` 远端裁剪 `messageCount/lastMessageAt` | `groups.ts:158` | 一期未读仅桌面端；远程/移动不依赖 | 不处理（记录） |
| D-9 | 搜索命中消息无 DOM 定位能力 | `GroupHistorySearch.tsx` 仅 `onReply`；未检索到 `data-message-id` | 前端为消息节点补充定位标识与定位 API | 前端 |
| D-10 | 默认对话排序规则（`updated_at DESC, is_default DESC`） | `threads.ts:90` | 下拉按 `lastMessageAt ?? updatedAt` 排序，默认对话不特殊置顶（PRD Q2） | 前端 |

## 5. 兼容性约束

1. 不改变 `group.thread.*` 请求/响应字段；若 RFC-1 获批，仅新增方法不改旧字段。
2. 不改变 `group_messages` 存储与 `thread_id` 语义；旧数据（`thread_id IS NULL` 由迁移补为 `gth_<group>`）保持可读。
3. 旧客户端/移动端未传 `threadId` 继续落默认对话。
4. 前端本地 key 必须带账号作用域（`accountKey`），避免切账号串数据；删除群/对话时清理对应本地键。
