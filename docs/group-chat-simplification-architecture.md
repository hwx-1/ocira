# 群聊极简化 · 全局架构与差异说明

状态：架构评审稿（基于当前工作树源码核对）  
范围：桌面端群聊 UI 重组（纯 FRONTEND），后端 `group.thread.*` 复用边界  
配套：`docs/group-chat-simplification-prd.md`、`docs/group-chat-simplification-api-contract.md`、`docs/group-chat-simplification-implementation-plan.md`

> 本步仅交付文档，未修改业务代码，未运行应用或浏览器复现。所有「核对」均为读码结论，未复现的交互与视觉标注待验证。

## 1. 结论先行

1. **目标形态纯前端可实现**：现有 `group_threads` + `group.thread.list/create/rename/delete` + `group.messages(groupId, threadId)` 已提供对话层数据、隔离与增删改；本轮不需要改数据库 Schema、不需要新增后端 RPC，也不需要另建 `group_sessions`。
2. **三项缺口分属不同层**：
   - 最近对话恢复：**纯前端**（当前只存在 `GroupChatView` 组件内存 `lastThreadByRef`）。改为按账号 `localStorage` 记录即可。
   - 按对话未读：**前端可实现**（本地已读游标 + 服务端已有 `lastMessageAt`/`messageCount` 与实时事件 `group.message`/`group.messagesChanged`/`group.chat_stream`/`group.thread.updated` 计算未读）；若未来需要跨设备一致才需要后端游标，列后续。
   - 跨对话搜索定位：**部分需要后端**。当前无服务端搜索 RPC，`group.messages` 只返回单对话最近 N 条（桌面默认 300）。一期做「已加载窗口内搜索 + 跨对话标题搜索」纯前端即可；要覆盖未加载历史必须新增只读 RPC（见 §5 的 RPC-1，需 RFC）。
3. **发现 1 个 PRD 未列的前端缺陷**：`GroupTimeline` 的滚动锚点键为 `group-chat:${groupId}`（`GroupChatView.tsx:235`），未含 `threadId`，所以 AC-07「切换对话保留各自滚动位置」当前不成立，必须在阶段 2 前端修复。
4. **发现 2 个需要确认的后端保护缺口**（不属于本轮必改，见 §6）：
   - `group.thread.delete` 不校验对话是否存在运行中任务，会直接删除消息与计划（`db/groups/threads.ts:131-146`）。
   - 远程策略 `remote-groups.ts:10` 将 `group.thread.create/list` 视为 management 方法，桌面端不受影响，但移动端既有行为不应被桌面改造牵动。

## 2. 现状架构核对（关键路径）

```text
apps/desktop/src/components/Workspace.tsx:1491-1518  ← 真实业务入口（view === "groups"）
  └─ GroupChatView.tsx (2681 行，状态与视图总装)
       ├─ GroupNavigation.tsx  ← 群列表 + 群内对话树 + 侧栏搜索 + 群聊/运行模式 + 折叠
       │    └─ activity={GroupActivityRail}  ← 桌面布局下嵌入侧栏的常驻区
       ├─ header(.gc-header, 1703-1978)  ← 群名/项目/执行位置/当前对话/GroupTabs/工具按钮
       ├─ GroupTeamOverview (1986)  ← 中宽常驻「团队状态」条
       ├─ GroupTimeline (228-245)  ← 滚动容器，锚点键 group-chat:{groupId}
       ├─ GroupActivityRail (1664-1671)  ← 团队进度/群成员/产物与变更
       ├─ GroupHistorySearch (1838-1842)  ← 当前对话已加载消息搜索 + 引用
       ├─ GroupDialogs (成员/项目/群创建)、GroupSoulDialog、GroupHandoffDialog
       └─ 视图：messages / board / collab / changes（GroupTabs 切换，changeView 1640-1647）

apps/desktop/src/hooks/useCollab.ts
  ├─ refreshGroupThreads(265-270)  group.thread.list
  ├─ refreshGroupMessages(311-327) group.messages { groupId, threadId, limit:300, includeActiveReplies }
  ├─ openGroup(330-350) / openGroupThread(352-358)
  ├─ createGroupThread(1051-1067) / renameGroupThread(1069-1080) / deleteGroupThread(1082-1099)
  └─ 事件：group.thread.updated(690-694)、group.chat_stream(695-728)、group.messagesChanged(814)

packages/agent-daemon/src
  ├─ transport/rpc/groups.ts:153-190  group.thread.list/create/rename/delete
  │     238-267  group.messages（含 threadId 解析与 plan 快照）
  ├─ db/groups/threads.ts  列表聚合（messageCount/lastMessagePreview/lastMessageAt）、默认对话、
  │      自动命名(120-129)、重命名校验(109-112)、删除级联(131-146)
  ├─ db/groups/messages.ts  getGroupMessages(133-141) 按 (group_id, thread_id) 过滤
  ├─ db/schema/groups.ts    group_threads / group_messages.thread_id / 索引
  └─ transport/context/group-context.ts:32  recentGroupDialogue(..., options.threadId)
```

### 2.1 隔离与上下文（复用依据）

| 维度 | 现状 | 结论 |
| --- | --- | --- |
| 消息读取 | `group.messages` 强制 `resolveGroupThreadId`，`getGroupMessages` 按 `(group_id, coalesce(thread_id,'gth_'||group_id))` 过滤 | 复用，无需改 |
| 讨论上下文 | `snapshotGroupTurn` 传 `options.threadId` 给 `recentGroupDialogue` | 复用 |
| 计划/任务/执行器 | `group_plans.thread_id`、任务 `groupThreadId`；前端 `filterThreadBoardTasks/filterThreadWorkers/filterThreadStatuses` | 复用，AC-12 需补回归 |
| 审批 | `db/approvals.ts:10` 校验 `groupThreadId` 对应会话存在；删除对话触发 `drop_thread_grant` | 复用 |
| 草稿 | `groupDraftKey = group:{groupId}:{threadId}`，文本入 `sessionStorage`（`draft-store.ts`），图片队列在组件内存 | 文本已按对话隔离；**图片队列刷新后丢失**，属现有语义，PRD 不要求改 |
| 滚动位置 | 锚点键 `group-chat:{groupId}`（缺 threadId） | **缺口，前端修复** |
| 默认对话 | `ensureDefaultGroupThread` + `is_default` 不可删，旧客户端不传 threadId 落默认对话 | 向后兼容，复用 |

### 2.2 三项能力缺口

| 能力 | 现状证据 | 缺口 | 归属 |
| --- | --- | --- | --- |
| 最近对话恢复 | `GroupChatView.tsx:315` `lastThreadByGroupRef` 仅内存；`872-878` 挂载时读它，缺省取 `known[0]`（服务端 `updated_at DESC`）；另有 `WorkSpace` 传 `initialGroupId={returnGroupId}` | 需要按账号+群持久化与回退顺序 | 前端 |
| 按对话未读 | 无任何 read/unread 字段或 RPC；仅 `GroupNavigation` 有 `isLive` 脉冲点与群级 `collab.statuses`；`Workspace` 的 `unreadTaskIds` 只面向任务侧栏 | 需要前端已读游标 + 由 `thread.updated`/`messagesChanged`/`chat_stream` 推导未读 | 前端 |
| 跨对话搜索定位 | `GroupHistorySearch.tsx` 只搜当前 `messages` 且点击仅 `onReply`；`GroupNavigation` 侧栏搜索能匹配标题与 `lastMessagePreview`/已加载预览但只选对话；无服务端搜索 RPC | 需要「对话标题全量 + 消息（已加载/或服务端）」与消息定位高亮 | 前端（标题+窗口内）/后端（未加载历史，可选） |

## 3. 目标架构分解（前端）

```text
GroupChatView（保留：数据装配、事件、视图切换、消息时间线）
  ├─ GroupNavList（由 GroupNavigation 拆分，扁平化）
  │    ├─ GroupAvatar（新组件，成员拼图）
  │    └─ group 行：头像/群名/摘要/时间/未读点/⋯(置顶等) —— 无展开箭头、无对话子项
  ├─ GroupHeader（单行）
  │    ├─ GroupAvatar(点击→群信息)  + 群名(点击→群信息)
  │    ├─ GroupThreadSwitcher（当前对话 ▾：对话下拉 + 搜索 + 每项 ⋯）
  │    ├─ 新对话按钮
  │    └─ ⋯ 菜单（任务板/协作/变更/执行记录/群规范/群交接/关联项目/执行位置/布局/进度/重命名/删除）
  ├─ GroupInfoPanel（新，抽屉/弹层）：成员管理、群名、群规范、群交接、关联项目、执行位置
  └─ 既有视图/弹窗不动：GroupBoardPanel、GroupDialogs、GroupSoulDialog、GroupHandoffDialog、
      GroupHistorySearch（改造为下拉内搜索或替换）
```

### 3.1 新增前端模块（建议路径）

| 模块 | 路径（建议） | 说明 |
| --- | --- | --- |
| 拼图头像 | `apps/desktop/src/components/group/GroupAvatar.tsx` | 复用 `BotAvatar`；1/2/3-4/5-9/>9 分档；`aria-label`=群名 |
| 对话下拉 | `apps/desktop/src/components/group/GroupThreadSwitcher.tsx` | 列表、搜索、新建、重命名、删除、状态点、未读 |
| 单行顶部 | 由 `GroupChatView.tsx` 内 `gc-header` 重构 | 保持现有回调不变 |
| 群信息面板 | `apps/desktop/src/components/group/GroupInfoPanel.tsx` | 复用现有 Dialog 触发器 |
| 最近对话存储 | `apps/desktop/src/lib/group-last-thread.ts` | `localStorage`，key 带账号作用域 |
| 未读存储与推导 | `apps/desktop/src/lib/group-unread.ts` | 已读游标 + 从 thread 元数据/事件推导 |
| 群内搜索 | `apps/desktop/src/lib/group-search.ts` | 标题全量 + 已加载消息窗口；结果定位 |

### 3.2 组件「移除/迁移」清单

| 现状 | 处置 | 备注 |
| --- | --- | --- |
| `GroupNavigation.tsx` 内展开/对话子项、悬停新建/置顶/重命名/删除 | 拆走：群行扁平化，操作迁到下拉与 ⋯ | 保留侧栏搜索、折叠、群聊/运行模式切换，避免丢能力 |
| `GroupActivityRail` 常驻嵌入 `activity` prop | 不再作为侧栏常驻；团队进度/产物变更迁入任务板与群信息 | 组件可保留供任务板复用，或标注不再使用 |
| `GroupTeamOverview` 常驻条 | 移除常驻；状态改由顶部状态点 + 下拉项状态标签 | `GroupTeamOverview.test.tsx` 同步调整 |
| `GroupTabs` 多页签 | 收进 ⋯ 菜单（`changeView` 逻辑不变） | 若保留单行视图切换由设计定（PRD Q8） |
| `GroupHistorySearch` 独立按钮 | 收进对话下拉或替换为同一搜索面板 | PRD Q4 决定覆盖范围 |

## 4. NFR

| 维度 | 要求 | 验证方式 |
| --- | --- | --- |
| 性能 | 顶部单行不因宽度换行；切换对话不重发整群请求（沿用 `openGroupThread` 只刷目标对话消息）；群头像纯渲染无图床请求 | 7 种宽度 DOM 行数检查；Network 面板确认仅 `group.messages` 增量 |
| 可用性/降级 | `localStorage` 不可用时退化为会话内存；未读游标缺失视为无未读不误报；搜索失败显示错误而非空结果 | 手动禁用 storage / 断连模拟 |
| 正确性 | 对话间消息、上下文、计划、任务严格隔离；当前对话永不显示未读 | AC-12/AC-13 回归；补 `filterThread*` 单测 |
| 兼容性 | 存量 `group_threads` 与消息 ID 不变；不传 threadId 的旧路径落默认对话；不新增 RPC 时不改 `protocol-sdk/src/rpc.ts` 方法表 | 现有 `rpc-contract.test.ts`、`threads` 相关测试通过 |
| 可观测性 | 不出群聊 UI 埋点（PRD Q6）；失败通过既有 `sendError` 提示 | 本次无新增埋点 |
| 安全/隐私 | 群头像只读成员头像渲染，不落盘、不逐格朗读成员名；搜索不跨群 | 代码审查 + AC-01/AC-15 |
| 可访问性 | 顶部按钮 `aria-label`；下拉 Esc/方向键/Enter；未读有文本；窄屏无横向滚动 | AC-03/AC-14/AC-18 |
| 成本 | 不新增基础设施、不改数据库、不改移动端；主要成本为 `GroupChatView` 头部与 `GroupNavigation` 重构及测试更新 | 见实施计划 |

## 5. 关键 ADR

### ADR-01 复用 `group_threads`，不新建 `group_sessions`
- 决策：本轮全部复用现有对话模型与 4 个 RPC。
- 理由：`group_threads` 已具备隔离、默认对话、级联删除、自动命名与事件推送；新建双轨会与 `docs/group-sessions-*` 已存在的长期草案冲突并增加迁移成本。
- 后果：未读与最近对话暂为设备本地语义，多端一致列为后续。
- 备选：服务端落库未读/最近对话（需 Schema + RPC + 迁移，一期不做）。

### ADR-02 最近对话与未读使用设备本地存储（一期）
- 决策：`localStorage` 以账号作用域（`accountKey`，`Workspace.tsx:1496` `groupViewScope`）为前缀，按 `groupId`/`threadId` 存最近对话与已读游标。
- 理由：满足 AC-08/AC-13；PRD 假设 A2 为单机使用；实现成本低、零后端改动、失败可回退。
- 风险：换设备或清存储后不保留；未读为「按本地已读位置与服务端 `lastMessageAt` 比对」的推导结果，不是服务端权威值。
- 回滚：删除本地 key 即可，不影响任何服务端数据。

### ADR-03 未读以「已读游标 + 服务端时间/计数」推导，不新增后端字段
- 决策：打开对话时记录该对话已见的最大消息时间/数量；未读 = 服务端 `thread.lastMessageAt`/`messageCount` 大于本地游标，或事件到达而该对话非当前。
- 理由：`group.thread.list` 已返回 `messageCount`、`lastMessageAt`、`lastMessagePreview`（桌面端不裁剪，`transport/rpc/groups.ts:158`），`group.thread.updated` 在消息写入后触发（`group-send.ts:226-227`）。
- 局限：跨设备不一致；「精确未读数」只能基于 `messageCount` 差值，包含非对话类消息，若产品要求精确计数需后端字段（Q3 待确认）。
- 回滚：关闭未读显示即回到现状，无数据迁移。

### ADR-04 跨对话搜索分两级，未加载历史搜索需 RFC
- 决策：一期前端实现「对话标题全量 + 当前已加载消息窗口」搜索并支持定位高亮；对未加载历史的跨对话搜索，如需满足 AC-15 完整口径，新增只读 RPC（见 `api-contract.md` 的 `group.messages.search` 提议），必须先过 RFC，默认不进入一期代码。
- 理由：`group.messages` 单次上限桌面 300 条（远程 200），无 LIKE/全文索引；后端加搜索涉及协议 SDK 方法表、远程策略、性能与索引，属于新增能力而非 UI 重组。
- 备选：前端按对话逐个拉取 300 条拼接搜索（对话多时请求放大，不推荐）。

### ADR-05 滚动锚点按对话键分离
- 决策：将 `useGroupScroll` 键从 `group-chat:${groupId}` 改为 `group-chat:${groupId}:${threadId}`。
- 理由：AC-07 要求切换对话恢复各自滚动位置；现状共用键导致串位。
- 回滚：改回旧键即可，仅影响本地滚动记忆。

## 6. 后端边界与需要确认的点（不擅自扩大范围）

| 编号 | 现象（源码证据） | 是否本轮阻塞 | 处置 |
| --- | --- | --- | --- |
| BE-1 | `deleteGroupThread` 只校验 `is_default`，未校验运行中任务，直接删消息/计划/看板任务（`db/groups/threads.ts:131-146`） | 否（PRD AC-11 期望拒绝） | 前端可在删除前用 `threadBoardTasks`/`groupWorkers` 做提示性拦截；后端校验建议走 RFC，列为不阻塞的后续项 |
| BE-2 | `group.thread.create` 每次生成新 ID，不幂等（`transport/rpc/groups.ts:160-168`） | 否 | 按 PRD Q7，前端在「当前已是未发消息的新对话」时不重复调用 |
| BE-3 | 无服务端跨对话/历史搜索 | 仅当 Q4 要求搜索未加载历史时阻塞 | 见 ADR-04 与 `api-contract.md` 提议 RPC |
| BE-4 | `group.thread.list` 远程端裁剪字段（`groups.ts:158`），未读推导若依赖 `lastMessageAt` 在移动端/远控不可得 | 否（一期桌面） | 未读与最近对话仅桌面端实现 |

## 7. 失败模式与回滚路径

| 失败模式 | 影响 | 缓解 | 回滚 |
| --- | --- | --- | --- |
| 本地存储写入异常 | 最近对话/未读不持久 | try/catch 退化为内存，不抛错 | 删除 key |
| 未读推导误报 | 用户看到假未读 | 当前对话强制清未读；打开即推进游标；缺失游标不报未读 | 关闭未读显示 |
| 下拉切换竞态（A→B→A） | 消息短时错位 | 沿用 `useCollab` 现有 `loadedThreadsRef` 校验与 `openGroupThread` 顺序请求；请求结果校验 threadId | 无数据写入 |
| 搜索定位目标不在加载窗口 | 跳转后找不到消息 | 明示「仅搜索已加载消息」或在结果上标注范围；未加载历史依赖后端（ADR-04） | 只切换对话不定位 |
| 组件迁移丢能力 | 入口消失（如运行模式、折叠、侧栏搜索） | 实施前逐项核对 `GroupNavigation` 回调清单，测试覆盖 | 保留旧组件，必要时临时恢复入口 |
| 测试大面积失效 | CI 红 | `GroupNavigation.test.tsx`、`GroupTeamOverview.test.tsx` 随组件调整同步改写，保留 `GroupTabs`/Composer 既有断言 | 仅改测试不改行为 |
| 误改后端破坏既有策略 | 移动端/远程回归 | 本轮默认不改 `packages/agent-daemon`、`packages/protocol-sdk`；若需改必须 RFC | 回退代码 + 无 Schema 变更故无迁移回滚 |

## 8. 验收指标与真实入口

- 验收以 PRD AC-01～AC-18 为准；架构侧补充强制项：AC-07（含滚动锚点修复）、AC-12（隔离回归）、AC-18（旧数据兼容）。
- 真实业务入口：`apps/desktop/src/components/Workspace.tsx:1491-1518`（`view === "groups"`），`key={groupViewScope}`、`accountKey={groupViewScope}`——最近对话/未读存储的账号作用域必须沿用 `accountKey`，不要新造作用域，否则切账号会串。
- 群创建与群信息弹窗仍走 `GroupDialogs.tsx`，不要复制第二套实现。
- 测试入口：`apps/desktop/src/components/group/GroupNavigation.test.tsx`、`GroupTeamOverview.test.tsx`、`apps/desktop/src/components/BotAvatar.test.tsx`。

## 9. RFC 变更清单

| 编号 | 事项 | 是否需要 RFC | 触发条件 |
| --- | --- | --- | --- |
| RFC-1 | 新增只读 RPC `group.messages.search`（跨对话/未加载历史搜索与定位） | 是 | 产品确认 Q4 要求覆盖未加载历史 |
| RFC-2 | `group.thread.delete` 增加运行中任务保护 | 是 | 产品/测试确认 AC-11 必须由服务端拒绝 |
| RFC-3 | `group.thread.create` 幂等（客户端 requestId） | 是 | 产品确认 Q7 需要服务端幂等 |
| RFC-4 | 服务端保存最近对话/未读游标（多端一致） | 是 | 产品确认需要跨设备同步 |
| RFC-5 | 桌面端群聊 UI 重组（替换 `GroupNavigation` 内部结构、移除常驻 Rail/TeamOverview、新增拼图头像与对话下拉） | 否（纯前端、不涉及接口与协议变更），仅需设计稿确认 | 本实施计划内 |

## ARCH_STATUS: READY
