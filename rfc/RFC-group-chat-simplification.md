# RFC：群聊极简化（桌面端 UI 重组）

- RFC Owner：RFC（技术评审）
- 状态：已评审，准予进入前端实现
- 关联材料：`docs/group-chat-simplification-prd.md`（PRD）、`docs/group-chat-simplification-architecture.md`（架构）、`docs/group-chat-simplification-api-contract.md`（契约）、`docs/group-chat-simplification-implementation-plan.md`（实施计划）、`design/group-chat/handoff.md`、`design/group-chat/validation/report.md`、`design/group-chat/validation/design-review.md`
- 本步为纯文档交付：源码只读查证，未修改业务代码、原型、设计稿；文中所有「核对」为读码结论，未经运行复现项标注「待验证」。

## 0. 评审结论（先行）

1. **范围**：`FRONTEND`，仅改动桌面端 `apps/desktop/src/**` 的群聊页面、组件、样式与测试；不改数据库 Schema、不改后端 RPC、不改协议 SDK、不改移动端/Web/远控。
2. **后端零改动结论已核对成立**：`group.thread.list/create/rename/delete` 已注册（`packages/protocol-sdk/src/rpc.ts:519-522`）并在 `packages/agent-daemon/src/transport/rpc/groups.ts:153-190` 实现；`group.messages` 已按 `threadId` 解析并过滤（同文件 `238-267`；`db/groups/messages.ts` 按 `(group_id, thread_id,...)` 过滤；索引 `idx_group_messages_thread` 见 `db/schema/groups.ts:102`）。三项缺口（最近对话持久化 / 按对话未读 / 群内搜索定位）一期均可纯前端实现或降级实现。
3. **判定：PASS**。无阻碍前端开工的未决项。上游 Q1/Q2/Q4/Q5/Q7/Q8/Q9/Q10 等仍开放的问题，已在本 RFC 的采纳决定中给出了前端可直接编码的默认口径（见第 3 节），无需等待设计或架构再确认；设计稿中尚未落实的 8 项修订（GC-V01～GC-V08）作为业务实现验收项关闭，不要求在原型 HTML 上返工（第 6 节）。
4. **需并行跟进的非阻塞项**：`GroupChatView.tsx` 滚动锚点键缺 `threadId`（D-6）必须在实现阶段修复；`deleteGroupThread` 无运行中任务保护（BE-1/D-3）、跨对话全历史搜索（RFC-1）等不进入本 RFC，列为后续独立 RFC。

## 1. 仓库文档验收要求核对

- 仓库无 `AGENTS.md`/`CLAUDE.md` 于业务目录（仅存在于 `node_modules` 的第三方包内，不适用）。
- 根 `package.json` 无 `docs-only`/`docs:check`/`repo:check` 类脚本；可用脚本为 `dev/build/typecheck/test` 等整仓 turbo 任务，不针对仅文档变更。
- `.github/workflows/verify-desktop.yml` 的 `paths` 仅命中 `apps/desktop/**`、`packages/agent-daemon/**`、`packages/protocol-sdk/**` 等，纯 `docs/**` 或 `rfc/**` 不触发桌面构建与测试；`.github/workflows/deploy.yml` 以 `paths-ignore` 忽略 `**.md`。
- 结论：本步（仅新增 `rfc/RFC-group-chat-simplification.md`）适用检查仅为「文件存在、章节齐全、引用路径存在、与上游原文一致、git 差异仅含本文件」。不运行 `pnpm test`/`build`/`typecheck`（`pnpm` 整仓检查与本步无关，属文档验收范围之外，若历史上有人跑过则属误跑，不因此扩大范围）。

## 2. 现状

### 2.1 真实业务入口（已核对）

| 层 | 路径 | 核对结果 |
| --- | --- | --- |
| 路由/视图分发 | `apps/desktop/src/components/Workspace.tsx:1490-1518` | `view === "groups"` 时渲染 `<GroupChatView key={groupViewScope} accountKey={groupViewScope} initialGroupId={returnGroupId} .../>`；作用域为 `JSON.stringify([userId/email, effectiveWorkspace])`（同文件 `157` 行） |
| 主装配组件 | `apps/desktop/src/components/GroupChatView.tsx`（2680 行） | 持有 `activeThreadId`(314)、`lastThreadByGroupRef`(315)、`mode`(318)、`groupView`(327)、`membersOpen`(346)、草稿键 `group:${groupId}:${threadId}`(406)、`changeView`(1640)、常驻 rail 装配(1664-1673)、`GroupNavigation` 装配(1675-1692)、顶栏 `gc-header`(1703-1978)、`GroupTabs`(1825)、新对话按钮(1827-1837)、`GroupHistorySearch`(1838)、成员按钮(1921)、更多菜单(1925-1975)、`GroupTeamOverview`(1986) |
| 侧栏/群列表 | `apps/desktop/src/components/group/GroupNavigation.tsx`（372 行） | 群行含展开箭头、`.gc-threads` 嵌套对话、行内「新开对话」「置顶」、对话行「重命名」「删除」；群头像为 `icons` 数组按 `group.id` 字符和取模（`icons` 声明 16 行，行内取模在渲染处）；侧栏搜索、折叠、`chat/runs` 模式切换同在组件内；导出 `GroupNavigation`、`GroupTabs` 与 `GroupView` 类型 |
| 常驻团队栏 | `apps/desktop/src/components/group/GroupActivityRail.tsx`（101 行） | 三块：团队进度(含决策入口)、群成员完整列表、产物与变更；props 含 `onBoard/onMembers/onInspect/onChanges/onDecision` |
| 常驻状态条 | `apps/desktop/src/components/group/GroupTeamOverview.tsx`（142 行） | 「团队状态」条，可展开成员头像网格，运行/待处理/失败计数 |
| 历史搜索 | `apps/desktop/src/components/group/GroupHistorySearch.tsx`（56 行） | placeholder「搜索本群已加载的消息」，点击结果仅 `onReply` 引用，不定位 |
| 会话封装 | `apps/desktop/src/hooks/useCollab.ts`（1372 行） | `refreshGroupThreads`(265)、`refreshGroupMessages`(311)、`openGroup`(330)、`openGroupThread`(352)、`createGroupThread`(1051)、`renameGroupThread`(1069)、`deleteGroupThread`(1082)；导出 `CollabApi`(1372) |
| 样式 | `apps/desktop/src/styles/group-chat.css`（427 行） | `.gc-header` 为 grid 多行（157-163）；断点 `@container conversation (max-width: 914/820/792/630/490/300px)` 下 `.gc-tabs` 换到第 2/3 行（318-361） |

### 2.2 问题清单（ID 与源码定位）

沿用 PRD §13 的 CI-01～CI-15。核心问题的代码定位已逐条复核：

| 问题ID | 描述 | 代码位置（已核对） | 本轮处置 |
| --- | --- | --- | --- |
| CI-01 | 顶栏多行堆叠 | `GroupChatView.tsx:1703-1978`；`group-chat.css:157-163`、`318-361` | F3 单行顶部 |
| CI-02 | 成员列表常驻 + 顶部成员按钮重复 | `GroupChatView.tsx:1664-1673`、`1921`、`1986`；`GroupActivityRail.tsx:65-83`；`GroupTeamOverview.tsx:27+` | F1/F2/F3 |
| CI-03 | 团队进度/团队状态常驻 | `GroupActivityRail.tsx:37-100`；`GroupTeamOverview.tsx:36-139`；`GroupChatView.tsx:1981-1988` | F3 收纳进 ⋯ / 群信息 |
| CI-04 | 群列表树状嵌套 | `GroupNavigation.tsx:187-347` 区段（`expandedGroups` / `.gc-threads`） | F2 扁平化 |
| CI-05 | 新建对话入口重复 | `GroupChatView.tsx:1827-1837`；`GroupNavigation.tsx` 行内 `MessageSquarePlus` 按钮 | F2/F5 收敛 |
| CI-06 | 最近对话不持久 | `GroupChatView.tsx:314-315`、`391-403`、`872-897` | F4 本地持久化 |
| CI-07 | 无按对话未读 | `GroupNavigation.tsx` 仅 `isLive`；群级 `collab.statuses` | F6 本地未读推导 |
| CI-08 | 重命名/删除入口分散、无前端校验 | `GroupChatView.tsx:1793-1821`、`928-955`；`GroupNavigation.tsx:279-341`；`db/groups/threads.ts:109-112`（`trim().slice(0,60)` 静默截断） | F5/F8 |
| CI-09 | 搜索只搜已加载消息、不定位 | `GroupHistorySearch.tsx:15-55` | F7 窗口内搜索 + 定位高亮 |
| CI-10 | 顶部搜索与侧栏搜索并存 | `GroupChatView.tsx:1838`；`GroupNavigation.tsx` 侧栏搜索 | F7 统一入口 |
| CI-11 | 空态文案不统一 | `GroupChatView.tsx:2147-2164`；`GroupNavigation.tsx:352`；`GroupHistorySearch.tsx:51` | F8 |
| CI-12 | 群级设置与对话操作同层 | `GroupChatView.tsx:1703-1789`、`1925-1975` | F3 群信息面板 |
| CI-13 | 群头像为哈希图标非成员拼图 | `GroupNavigation.tsx:16-24` 及群行 `gc-mark` | F1 |
| CI-14 | 执行状态入口分散 | `GroupNavigation.tsx:187-191/274/308`；`GroupTeamOverview.tsx:19-24`；`lib/group-team-progress.ts:58-64` | F3/F6 状态点 |
| CI-15 | 多对话隔离未完整回归 | `db/groups/messages.ts`、`transport/context/group-context.ts:32`、`db/groups/plans.ts`、`lib/group-work.ts:137/158/169` | 复用 + 补回归（AC-12），待验证 |

### 2.3 截图证据（区分类型，不冒充现状）

| 类型 | 路径 | 说明 |
| --- | --- | --- |
| **设计原型截图**（非产品现状） | `design/group-chat/validation/{1440,1280,1024,900,760,620,480}.png` | 已核验存在（7 张，Chrome Headless DPR2，见 `report.md` §1 登记表）；属于 `design/group-chat/index.html` 原型渲染，**不能作为现状截图** |
| **历史产品截图** | `docs/screenshots/desktop-group-chat.png` | 已存在；README 引用的演示截图，`references.md` §5 注明非本轮现状 |
| **本轮真实产品现状截图** | 待补 | 未发现本轮抓取的当前界面截图；现状判断来自源码核对 |
| **竞品截图** | 待补 | `docs/group-chat-simplification-references.md` §4.2 的 S1–S7 均未抓取；不得以原型图代替 |
| 原型线框稿 | `design/group-chat/screens/{01-desktop,02-info,03-compact}.svg` | 存在，作为设计参考，不是产品实现 |

## 3. 目标态与方案选择

### 3.1 目标态（对应 PRD 需求 ID）

1. **拼图群头像**（N1）：群列表行与顶栏复用同一 `GroupAvatar`，按 1/2/3–4/5–9/>9 分档；>9 格第 9 格 `+N`；无头像成员用首字；0 成员用群名首字；`aria-label` 含群名与总人数。
2. **单行顶部**（N2）：`[拼图头像][群名] [当前对话 ▾] [＋新对话] [⋯]`，7 档宽度单行不换行。
3. **去常驻**（N3）：移除侧栏常驻 `GroupActivityRail` 与消息页常驻 `GroupTeamOverview`，能力收进 ⋯ / 群信息 / 任务板。
4. **扁平群列表**（N4）：一行一群，无展开箭头、无对话子项、无级联缩进；单击进该群最近停留对话；置顶进群行 ⋯。
5. **顶部对话下拉**（N5）：搜索框 + 按 `lastMessageAt ?? updatedAt` 倒序列表 + 固定底部「＋ 新对话」；每项状态标签与未读点。
6. **最近对话恢复**（N6）、**入口收敛**（N7）、**重命名/删除统一**（N8）、**对话级未读**（N9）、**群内搜索定位**（N10）、**入口收纳**（N11）、**文案统一**（N12）、**状态轻量外显**（N13）、**可访问性**（N14）。
7. 验收以 PRD §8 AC-01～AC-18 为准，叠加本 RFC 第 6 节 GC-V01～GC-V08。

### 3.2 方案选择

**总体方案由上游（总控 + 产品 + 架构 + 设计）指定，不再做 A/B/C 对比**：复用 `group_threads` 与 `group.thread.*`、纯前端重组 UI、最近对话与未读落 `localStorage`（按 `accountKey` 作用域）、群内搜索一期只覆盖「对话标题全量 + 已加载消息窗口」。采用理由：

- `group_threads` 已有默认对话、隔离、级联删除、自动命名与 `group.thread.updated` 事件（`db/groups/threads.ts:87-148`），新建 `group_sessions` 会形成双轨。
- 零后端改动可满足 AC-01～AC-14 与 AC-16～AC-18 的主要口径；RFC-1～RFC-4 不阻塞本轮。

**仍有未决项的采纳决定（RFC 直接定，前端照做，不再等待）**：

| 上游问题 | 采纳决定 | 理由 / 影响 |
| --- | --- | --- |
| Q1 头像刷新时机 | 实时按当前成员合成，不缓存拼图 | 无持久化，成员变化即重算；0 成员用群名首字 |
| Q2 下拉排序 | 全部按 `lastMessageAt ?? updatedAt` 倒序，默认对话不置顶 | 与最近恢复一致；`listGroupThreads` 服务端排序为 `updated_at DESC, is_default DESC`，前端需重排 |
| Q3 存储位置 | `localStorage`，key 带 `accountKey`（`groupViewScope`）；未读只显示点不显示数字 | 范围 `apps/desktop/src/lib/group-last-thread.ts`、`group-unread.ts`；不新增 RPC |
| Q4 搜索范围 | 一期：对话标题全量 + 各对话已加载窗口（当前对话 `messages` 与其他对话 `streams.messages[threadId]`）；结果上明示「仅搜索对话标题和已加载消息」；未加载历史命中不在本期验收 | 降级方案写进 UI 文案；RFC-1 另立 |
| Q5 幂等/删除保护 | 前端防重复提交；删除前用 `filterThreadBoardTasks`/`groupWorkers` 做提示性拦截；服务端保护列为 RFC-2，不在本轮 | `db/groups/threads.ts:132-135` 仅校验 `is_default` → 已核对，前端不得声称有服务端保护 |
| Q7 连续点击新建 | 当前已处于「未发消息的新对话」时只聚焦输入框，不重复调用 `group.thread.create` | `groups.ts:160-168` 每次生成新 `gth_<8位uuid>`，无幂等 → 已核对 |
| Q8 视图页签 | 收进 ⋯ 菜单（任务板/协作/变更/执行记录），不保留页签行 | `changeView`（`GroupChatView.tsx:1640`）逻辑复用，入口变更 |
| Q9 群置顶 | 保留，收进群行 ⋯ 菜单 | 现有 `pinKey = "ocira.groupChat.pinned"`（`GroupNavigation.tsx:18`）沿用 |
| Q10 群信息面板 | 侧边抽屉，成员管理继续打开现有 `GroupMembersDialog` | `GroupDialogs.tsx:428` 已导出，不重写 |

## 4. 业务代码修改清单（FRONTEND）

### 4.1 前端 · 修改文件

| 路径 | 改动类型 | 改动说明 | 关联需求/设计 | 回归范围 |
| --- | --- | --- | --- | --- |
| `apps/desktop/src/components/GroupChatView.tsx` | 修改 | ① `gc-header`(1703-1978) 改为单行：拼图头像+群名（点击开群信息）、当前对话 ▾、＋新对话、⋯；② 移除 `activityRail`(1664-1673) 注入 `GroupNavigation`，移除 `GroupTeamOverview`(1986) 常驻条；③ 接入 `GroupAvatar`、`GroupThreadSwitcher`、`GroupInfoPanel`；④ `GroupTimeline` 滚动键 `group-chat:${groupId}` → `group-chat:${groupId}:${threadId}`（`235` 行，D-6）；⑤ `activeThread` 回退改为「持久化记录 → 最近更新 → 默认对话」（314-315、391-403、872-897）；⑥ 删除/重命名/新建错误处理与 1–60 校验提示（928-955）；⑦ 移除顶部独立搜索按钮（1838）收进下拉；⑧ 群信息入口替代群名直接改名/项目链接/执行位置/成员按钮/更多菜单项迁移 | N1–N14；AC-01～AC-18；GC-V02/03/04 | 全部群聊视图（messages/board/visual/changes）、runs 模式、草稿与发送、审批与任务派发 |
| `apps/desktop/src/components/group/GroupNavigation.tsx` | 修改 | 群行扁平化：移除展开箭头 `gc-group-chevron`、`.gc-threads` 子项、行内 `MessageSquarePlus` 与 `Pin` 常驻按钮（Pin 移入群行 ⋯）；`gc-mark` 换为 `GroupAvatar`；保留侧栏搜索（只找群）、折叠 `onToggle`、`chat/runs` 模式 `onMode`、`onCreate`；props 移除 `onSelectThread/onRenameThread/onDeleteThread`；`GroupTabs` 导出保留或随 F3 迁移 | N4、N7、N9、N13；AC-05/06 | `GroupNavigation.test.tsx`；侧栏折叠与窄屏覆盖；运行模式 |
| `apps/desktop/src/components/group/GroupHistorySearch.tsx` | 修改（或由 F7 的新搜索面板替换） | 改为对话下拉内搜索面板：标题全量 + 已加载消息；结果点击切对话并定位高亮；文案「仅搜索对话标题和已加载消息」 | N10；AC-15；GC-V07 | 搜索引用 `onReply` 的现有能力不丢失（保留引用入口或明确迁移） |
| `apps/desktop/src/components/group/GroupNavigation.test.tsx` | 修改 | 按新结构更新断言（无展开箭头/无子项/头像为拼图/⋯ 内置顶） | AC-05/06；GC-V01 | 同上 |
| `apps/desktop/src/components/group/GroupTeamOverview.test.tsx` | 修改/保留 | 若组件不再常驻，测试保留组件自身断言或改为测状态标签；不得删能力断言 | AC-04、AC-17 | 组件自身 |
| `apps/desktop/src/styles/group-chat.css` | 修改 | `.gc-header` 单行 grid + 7 档断点（157-163、318-361）；`.gc-nav-row`/`.gc-mark`/`.gc-threads` 扁平样式（79-150）；新增下拉/抽屉/状态点样式；移除 `.gc-rail` 相关常驻规则前先检索复用面（`GroupBoardPanel`/`GroupChangesPanel` 等可能复用 `.gc-*`） | N2/N4；GC-V01/02 | 其他复用 `.gc-*` 的面板视觉回归；深色主题 |
| `apps/desktop/src/lib/group-work.ts` | 修改（仅补用例） | 不改语义；仅补 `filterThreadBoardTasks/filterThreadWorkers/filterThreadStatuses`（137/158/169）隔离回归用例 | AC-12 | `group-work.test.ts` |

### 4.2 前端 · 新增文件（均标注「新增」）

| 路径（新增） | 说明 | 关联 |
| --- | --- | --- |
| `apps/desktop/src/components/group/GroupAvatar.tsx` | 成员拼图群头像，复用 `BotAvatar` 占位能力；分档 1/2/3–4/5–9/>9（10+ 前八格 +「+N」）；0 成员用群名首字；`aria-hidden` 格 + 父按钮读「{群名}，{人数} 名成员，群信息」 | N1；AC-01/02；GC-V08 |
| `apps/desktop/src/components/group/GroupAvatar.test.tsx` | 覆盖 0/1/2/3/4/5/6/9/10 成员分档、无头像占位、头图失败降级 | AC-01/02 |
| `apps/desktop/src/components/group/GroupThreadSwitcher.tsx` | 顶部当前对话 ▾ + 下拉（搜索、列表、状态标签、未读点、行内 ⋯、固定底部新建）；行内重命名/删除；键盘 ↑↓/Enter/Esc/Tab；外点关闭 | N5/N7/N8/N9/N13/N14；AC-07/09/10/11/13/15；GC-V01/03/04/07 |
| `apps/desktop/src/components/group/GroupThreadSwitcher.test.tsx` | 下拉渲染、排序、切换、删除回退、键盘与焦点 | 同上 |
| `apps/desktop/src/components/group/GroupInfoPanel.tsx` | 群信息右抽屉：成员管理（开现有 `GroupMembersDialog`）、群名称、群规范（`GroupSoulDialog`）、群交接（`GroupHandoffDialog`）、关联项目（`GroupProjectsDialog`）、执行位置（复用 `handleSwitchIsolation`）；按 `#app`/群聊容器右缘定位，宽 `min(360px, 容器宽)` | N11；AC-16/17；GC-V02 |
| `apps/desktop/src/lib/group-last-thread.ts`（+ `.test.ts`） | 最近对话持久化：key `ocira.groupChat.lastThread.v1:${accountKey}`，按 `groupId → {threadId, updatedAt}`；读写异常静默降级内存 | N6；AC-08 |
| `apps/desktop/src/lib/group-unread.ts`（+ `.test.ts`） | 已读游标：key `ocira.groupChat.read.v1:${accountKey}`；`isUnread` 规则；当前对话恒为 false；无游标不误报 | N9；AC-13；GC-V03 |
| `apps/desktop/src/lib/group-search.ts`（+ `.test.ts`） | 群内搜索：标题全量 + 已加载消息窗口；结果类型 `GroupSearchHit`（thread/message）；空结果与失败区分 | N10；AC-15 |
| `apps/desktop/src/components/group/GroupInfoPanel.test.tsx` | 抽屉焦点、关闭回触发点、入口可达 | AC-16；GC-V02 |

> 所有「新增」路径为建议路径，实现时可在 `apps/desktop/src/components/group/` 与 `apps/desktop/src/lib/` 内调整命名，但不得改变职责边界；调整后须回写本 RFC 附录或交付说明。

### 4.3 后端 / 协议

- **不改**：`packages/agent-daemon/**`、`packages/protocol-sdk/**`、`apps/web/**`、`apps/ios/**`、`apps/android/**`、`apps/harmony/**`、`packages/mobile-shared/**`。
- **接口复用**：`group.thread.list/create/rename/delete`、`group.messages`、`group.list`、`group.members`、`group.board.list`、`group.gate.list`、`worker.list`、`group.create/rename/delete/updateProjects/updateIsolation`、`group.soul.get/save`、`group.handoff.read/edit`。
- **契约 diff**：无（请求/响应字段不变，无新方法）。`rpc.ts:519-522` 不变。
- **数据库/Schema**：无迁移（`group_threads`、`group_messages.thread_id`、索引均不动）。
- **缓存/消息/权限**：无变更；事件 `group.thread.updated`（`useCollab.ts:692`）、`group.chat_stream`、`group.messagesChanged`、`group.updated` 继续由前端订阅。
- **已知后端缺口（不阻塞，另立 RFC）**：`deleteGroupThread` 无运行中任务保护（`db/groups/threads.ts:131-146`）；`group.thread.create` 无幂等（`transport/rpc/groups.ts:160-168`）；无服务端搜索与跨设备未读。

## 5. 地基复用依据

| 能力 | 路径（已核对存在） | 复用方式 / 新增必要性 |
| --- | --- | --- |
| 对话 RPC | `packages/protocol-sdk/src/rpc.ts:519-522`；`packages/agent-daemon/src/transport/rpc/groups.ts:153-190`；`db/groups/threads.ts` | 直接调用，无改动 |
| 消息按对话隔离 | `db/groups/messages.ts`；`transport/rpc/groups.ts:238-267` | 直接调用 |
| 会话 Hook | `apps/desktop/src/hooks/useCollab.ts`（`refreshGroupThreads` 265、`refreshGroupMessages` 311、`openGroup` 330、`openGroupThread` 352、`createGroupThread` 1051、`renameGroupThread` 1069、`deleteGroupThread` 1082） | 直接复用，不新增 Hook |
| 流式消息存储 | `apps/desktop/src/lib/group-stream-store.ts`（`messages: Record<threadId, GroupMessageView[]>`） | 供未读与搜索读取已加载消息 |
| 草稿隔离 | `GroupChatView.tsx:406-428`；`lib/draft-store.ts` | 键 `group:{groupId}:{threadId}` 不变 |
| 滚动锚点 | `hooks/useGroupScroll.ts`；`lib/scroll-anchor.ts` | 只改键加入 threadId（D-6） |
| 头像占位 | `components/BotAvatar.tsx:51`（`BotAvatar`） | 拼图单元格复用；`GroupAvatar` 新增是因为 BotAvatar 无拼图分档语义 |
| 既有弹窗/视图 | `components/GroupDialogs.tsx:42/428`（`GroupCreateDialog`/`GroupMembersDialog`）、`components/GroupProjectsDialog.tsx:69`、`components/group/GroupSoulDialog.tsx:22`、`components/group/GroupHandoffDialog.tsx:18`、`components/GroupBoardPanel.tsx:34`、`components/visual/GroupVisualBoard.tsx:32` | 原样复用，仅换入口 |
| 视图切换 | `GroupChatView.tsx:1640 changeView`；`GroupNavigation.tsx` 的 `GroupView` | 保留逻辑 |
| 本地存储范本 | `lib/group-selection-memory.ts`（`scopedStorageKey` 按账号隔离）；`lib/group-view-prefs.ts`；`GroupNavigation.tsx:18 pinKey` | 最近对话/未读沿用同一账号作用域模式；新增 `group-last-thread.ts`/`group-unread.ts` 因现有模块只管上次选群与布局偏好 |
| 状态推导 | `lib/group-team-progress.ts`、`lib/group-work.ts:137/158/169` | 复用，不重算团队状态 |
| 确认与弹窗焦点 | `components/ConfirmAction.tsx`（`useConfirmAction`）、`lib/dialog-focus.ts` | 删除确认默认聚焦取消需要核对 `ConfirmAction` 是否已支持，未支持则在其上补齐（待实现核对） |

## 6. GC-V01～GC-V08 业务实现验收（以 `design-review.md`/`report.md` 原文为准）

| 编号 / 优先级 | 业务代码落点 | 实现要求 | 可测判据 | 验证方式 |
| --- | --- | --- | --- | --- |
| **GC-V01** · P1 触控热区 | `group-chat.css`（顶栏 `gc-tools`/`gc-icon`、下拉行管理按钮）；`GroupThreadSwitcher.tsx` | 顶栏「更多」与下拉行内 ⋯ 固定最小 44×44，禁止压缩；空间不足时优先压缩群名/标题省略，不缩热区 | 七档（1440/1280/1024/900/760/620/480）逐个量实际按钮宽高均 ≥44；点按钮边缘不误选对话；长标题/滚动条/2px 焦点环不遮箭头、状态和新建 | Chrome Headless DOM 量测 + 真实产品端目测复测（`report.md` 原为原型量测；业务实现重新量产品端） |
| **GC-V02** · P1 抽屉定位 | `GroupInfoPanel.tsx`；`group-chat.css`（抽屉层） | 群信息抽屉按群聊容器 `#app`/`gc-root` 实际边界定位，宽 `min(360px, 容器宽)`，上/下/右对齐容器；滚动、缩放、切档时更新；模态锁焦 | 七档及宽视口切窄（如 1440×820→480）从头像与「更多 → 群信息」分别打开，抽屉贴靠容器而非视口；Tab 不逃逸，关闭或 Esc 回触发点 | DOM 边界量测 + 键盘走查 |
| **GC-V03** · P2 删除确认焦点 | `GroupThreadSwitcher.tsx` 删除确认；复用/补齐 `ConfirmAction.tsx` | 确认层挂载标题、说明与按钮后显式聚焦「取消」；读屏关联标题与影响范围；提交中禁重复 | 删除对话进入确认后 `document.activeElement` 为「取消」；直接 Enter 应取消，Esc 同效并回原行 ⋯；仅显式激活「确认删除」才执行 | 组件测试 + 产品端键盘走查 |
| **GC-V04** · P2 外点关闭 | `GroupThreadSwitcher.tsx`（下拉/菜单关闭逻辑） | 外部点击关闭下拉，排除面板内部、触发器与上层弹窗；点输入框收起时保留输入焦点；内部滚动不收起；Esc 逐层退出 | 打开下拉焦点在搜索；点消息区空白收起并回标题；展开值同步 `aria-expanded=false`；点标题只切换一次 | 组件测试 + 手动走查 |
| **GC-V05** · P2 检视壳溢出（**原型专属，业务端等价验收**） | 不适用业务源码；等价落点：桌面窗口/群聊容器无横向滚动 | 原型 `#stage` 的 32px 溢出由外层 `body { padding:16px }` 检视壳造成，真实产品无此壳，故不修产品代码 | 业务端等价验收：七档窗口宽下群聊容器、顶栏、消息区 `scrollWidth === clientWidth`，无横向滚动条；窗口宽变化时顶栏不溢出 | Chrome/真实桌面端 DOM 测量；若发现产品端溢出，按 P1 处理 |
| **GC-V06** · P2 窄屏群列表入口 | `GroupNavigation.tsx` + `GroupChatView.tsx`；`group-chat.css`（`@container group (max-width:700px)` 已有覆盖式侧栏，150-151 行） | 窄容器下侧栏收起时必须有明确「打开群聊列表」入口，打开后聚焦「搜索群聊」，取消回入口；不恢复常驻成员 | 760/620/480 下可打开群列表、搜群、清空、选群、取消；取消回入口且草稿不变；选群后收起并聚焦新对话标题；480 下双长文本与 899/900 切档无重复入口 | 产品端七档 DOM + 手动走查；实现前需核对现有 `onToggle` 在折叠态是否有可见入口（待实现核对） |
| **GC-V07** · P3 键盘与输入法 | `GroupThreadSwitcher.tsx`（行内重命名）；`GroupChatView.tsx` 输入框键盘处理 | 重命名行内编辑：Enter/失焦共用保存、Esc 取消优先；输入法组字期间 Enter 不提交；消息发送快捷键遵循宿主设置（现有发送行为核对后保持一致，不擅自改发送语义） | 中文组字 Enter 不提交；空白/纯空格不发；重命名去空白后测 0/1/60/61 字，非法保留输入并播报「对话标题不能为空」/「标题不能超过 60 个字符」；成功同步列表与当前标题 | 组件测试 + 产品端中文输入法走查 |
| **GC-V08** · P3 头像可读性与空态 | `GroupAvatar.tsx`；`GroupChatView.tsx` 群信息触发按钮 `aria-label` | 拼图格 `aria-hidden`，父按钮读「研发项目组，4 名成员，群信息」；0 成员用群名首字；10+ 前八格 +「+N」且读总数；图片失败降级首字稳定色；成员增删后群列表与顶栏同步 | 测 0/1/2/3/4/5/6/9/10 及大数，36 圆形 1px 间隙；10 人读总数 10 而非 2；读屏不逐格重复；增删成员两处同步 | 组件测试 + 读屏（VoiceOver）走查 |

> 说明：原型 HTML 未落实上述修订本身**不构成阻塞**；验收在产品业务代码上按「可测判据」逐项关闭并留证据（七档新截图、DOM 测量、焦点顺序与读屏记录）。GC-V05 属原型检视壳问题，业务端按等价验收执行、不修改产品代码。

## 7. 非功能与安全

| 维度 | 要求 | 验证方式 |
| --- | --- | --- |
| 性能 | 顶栏单行 7 档不换行；切换对话只调 `group.messages`（`openGroupThread` 只刷目标对话）；群头像纯 DOM/CSS，无图床请求；下拉列表 11 条时内部滚动（约 300px 高） | DOM 行数/宽高量测；Network 面板确认增量请求 |
| 可用性/降级 | `localStorage` 不可用退化为内存；未读游标缺失不误报；搜索失败显示「搜索暂时不可用，请重试」而非空结果；切换目标消息加载失败保留标题与重试 | 断网/禁 storage 模拟 |
| 扩展性 | 新组件只消费 `CollabApi` 已有字段；不新增全局状态；`GroupSearchHit` 预留后端搜索替换点 | 代码审查 |
| 安全/隐私 | 群头像只读成员头像渲染、不落盘、不逐格朗读成员名；搜索不跨群；本地 key 带 `accountKey`（`Workspace.tsx:157/1496`）避免串账号；删除群/对话清理本地键 | 代码审查 + AC-01/AC-15 |
| 权限 | 无权限删除禁用并说明「需要群管理权限」（待核对现有权限来源）；默认对话无删除入口（`threads.ts:133` 已强制「默认主对话不能删除」） | AC-11 + 走查 |
| 审计 | 不新增后端审计事件；群/对话操作沿用现有 RPC 与 `sendError` 提示 | 代码审查 |
| 可观测性 | 不埋点（PRD Q6）；不出新日志事件 | 代码审查 |
| 降级/回滚 | 本地存储键可删；新增组件可独立回退；无 Schema 变更故回滚无需数据迁移 | 见第 8 节 |

## 8. 测试策略、回归范围、风险与回滚

### 8.1 可运行命令（实现阶段执行，本步不运行）

```bash
pnpm --filter @myagent/desktop typecheck                 # tsc --noEmit
pnpm --filter @myagent/desktop test                      # vitest run（apps/desktop 全部单测）
pnpm --filter @myagent/desktop test -- src/components/group/GroupNavigation.test.tsx src/components/group/GroupTeamOverview.test.tsx
pnpm --filter @myagent/desktop build                     # tsc && vite build
pnpm --filter @myagent/desktop dev                       # vite --port 1420（本地起前端验证）
```

（`apps/desktop/package.json` 脚本核对：`typecheck`=`tsc --noEmit`、`test`=`vitest run`、`build`=`tsc && vite build`、`dev`=`vite --port 1420`。）

### 8.2 回归范围

- 组件单测：`GroupNavigation.test.tsx`、`GroupTeamOverview.test.tsx`、`BotAvatar.test.tsx`、`group-work.test.ts`、`draft-store.test.ts`、`scroll-anchor.test.ts`、`useJumpToLatest` 相关、`group-stream-store.test.ts`；新增 `GroupAvatar.test.tsx`、`GroupThreadSwitcher.test.tsx`、`GroupInfoPanel.test.tsx`、`group-last-thread.test.ts`、`group-unread.test.ts`、`group-search.test.ts`。
- 多宽度与主题：1440/1280/1024/900/760/620/480 × 浅/深主题；重点 900/620/480。
- 手动验收：PRD AC-01～AC-18 逐条；GC-V01～GC-V08 逐项。
- 既有功能不丢失：`chat/runs` 模式切换、侧栏折叠、侧栏找群搜索、任务板/协作/变更/执行记录/群交接/群规范/关联项目/执行位置/跟随桌面布局/显示进度消息/重命名群聊/删除群聊、消息发送与派发、审批、草稿与附件。
- 不预期受影响（仅定向冒烟，非本 RFC 必跑）：daemon 侧群对话与计划相关（`group-coordinator`、`group-review-assignments` 等）；注意工作树当前有他人未提交的 `packages/agent-daemon/**` 与 `packages/protocol-sdk/**` 改动，前端回归不得依赖这些未提交改动。

### 8.3 风险与回滚

| 风险 | 触发 | 缓解 | 回滚 |
| --- | --- | --- | --- |
| `GroupChatView` 大改回归 | 头部与状态多处耦合 | 分任务包小步提交（F1→F8），每步跑定向单测与 typecheck | 按提交粒度恢复；无 Schema 变更 |
| 移除常驻栏丢能力 | 入口未迁移完 | 实施前核对 `GroupActivityRail` props（`onBoard/onMembers/onInspect/onChanges/onDecision`）与 `GroupTeamOverview` 全部有新入口；GC/AC-16 覆盖 | 保留旧组件文件，必要时临时恢复入口 |
| 本地存储键串账号 | 未用 `accountKey` | 键一律带 `accountKey`；删群/删对话清键；异常 try/catch | 删除本地 key |
| 未读误报/漏报 | 游标缺失或事件丢失 | 无游标不报；当前对话强制已读；`group.thread.updated` 刷新重算 | 关闭未读显示回到现状 |
| 滚动位置错乱 | 旧键缺 threadId | D-6 改为 `group-chat:${groupId}:${threadId}`（`GroupChatView.tsx:235`） | 改回旧键仅影响本地记忆 |
| 搜索命中定位失败 | 目标消息不在已加载窗口 / 无 `data-message-id` | 一期明示「仅搜索对话标题和已加载消息」，结果标注范围；时间线补 `data-message-id` 后按 messageId 滚动与 2 秒高亮（减少动态用静态底色） | 只切对话不定位 |
| 样式移除误伤 | `.gc-*` 被 `GroupBoardPanel`/`GroupChangesPanel` 等复用 | 移除 `.gc-rail` 等规则前检索引用面；保留共享类 | 恢复旧 CSS 段 |
| 与当前未提交改动冲突 | 工作树已有 `packages/agent-daemon/**`、`packages/protocol-sdk/**` 未提交改动；`apps/desktop/**` 工作树干净 | 本 RFC 修改清单仅限 `apps/desktop/src/**`，与这些改动**无文件重叠**；实现时不要顺带提交他人改动 | 按文件回退 |

## 9. FRONTEND 范围

**做**（`apps/desktop/src/**` 内）：
- 新组件：`GroupAvatar`、`GroupThreadSwitcher`、`GroupInfoPanel`（+ 测试）。
- 新工具模块：`group-last-thread.ts`、`group-unread.ts`、`group-search.ts`（+ 测试）。
- 改造：`GroupChatView.tsx`、`GroupNavigation.tsx`、`GroupHistorySearch.tsx`、`group-chat.css`、相关测试。
- 修复 D-6 滚动锚点键；前端补 1–60 校验与提示；补齐 GC-V01～GC-V08 验收。

**不做**：
- 不改 `packages/agent-daemon/**`、`packages/protocol-sdk/**`、`apps/web/**`、移动端、远控、云只读历史、群内 Bot 私聊。
- 不改数据库/迁移、不新增 RPC、不建 `group_sessions`。
- 不修改原型 `design/group-chat/index.html`、SVG、设计稿；不重做原型验证。
- 不改消息发送/派发/审批/工作树隔离/群交接语义；不做自定义群头像上传、fork/合并/跨群移动对话、跨设备未读同步、全历史搜索。

**实施顺序**（按依赖）：
1. F1 `GroupAvatar` + 测试；F4 `group-last-thread.ts`；F6 `group-unread.ts`；F7 `group-search.ts`（模块化可并行）。
2. F2 `GroupNavigation` 扁平化接入 `GroupAvatar`；F3 顶栏单行 + 移除常驻 + `GroupInfoPanel` + ⋯ 菜单迁移 + D-6。
3. F5 `GroupThreadSwitcher`（切换/新建/重命名/删除/状态/未读/GC-V01/03/04/07）。
4. F8 文案统一、键盘焦点、窄屏入口（GC-V06）、空态、滚动锚点与收尾测试；跑 typecheck/test/build 与七档实测。

**完成定义（DoD）**：
- `pnpm --filter @myagent/desktop typecheck` 与 `pnpm --filter @myagent/desktop test` 通过；新增/修改测试覆盖第 6 节判据。
- PRD AC-01～AC-18 逐条通过（AC-12 完整模型请求级隔离与 AC-15 未加载历史按降级口径记录为「待验证/不在本期」）；GC-V01～GC-V08 逐项关闭并留证据。
- 七档宽度真实渲染截图 + DOM 量测（顶栏行数/按钮 ≥44 宽高/无横向溢出/抽屉贴容器）与键盘/读屏记录已提交。
- `git diff` 仅包含 `apps/desktop/src/**`（Rfc 文档除外）与对应测试，无越界改动。

## 10. 评审记录与结论

- 评审依据：PRD、架构、API 契约、实施计划、`handoff.md`、`report.md`、`design-review.md`，以及本步对源码与工作树的只读核对。
- 评审范围：`FRONTEND`（桌面端群聊 UI 重组 + 测试）。后端零改动已核对成立。
- **结论：通过（PASS）**。无阻碍前端开工的阻塞项；8 项原型问题（GC-V01～GC-V08）全部纳入业务实现验收并在第 6 节给出可测判据，其中 GC-V05 为原型检视壳专属问题，业务端按等价验收关闭，不要求修改原型。
- 阻塞项：无。
- 非阻塞待办与门禁（责任人 / 截止方式，因无排期依据以阶段门禁表示，具体日期待总控确认）：
  - 前端实现 D-6 滚动锚点键（`GroupChatView.tsx:235`）→ 门禁：阶段 2 完成前 / 责任人：前端。
  - 前端核对 `ConfirmAction`/`dialog-focus` 是否支持删除确认默认聚焦取消（GC-V03）→ 门禁：F5 完成前 / 责任人：前端。
  - 前端核对折叠态窄屏是否有可见群列表入口（GC-V06）→ 门禁：F2 完成前 / 责任人：前端。
  - 测试在业务代码上复测 GC-V01～GC-V08 并留存七档截图与读屏记录 → 门禁：验收前 / 责任人：测试。
  - 真实产品现状截图与竞品截图仍为「待补」，不作为开工阻塞，验收时按需要补充。
- 待验证（不阻塞开工）：AC-12 完整模型请求级隔离、AC-14 后台事件与未读汇总、AC-15 未加载历史搜索边界、删除保护服务端校验、群级入口真实业务接通；`report.md` §6 已列项均需在产品独立核验，不能用原型内存样例替代。
- **ADR 沉淀要求**：通过后须沉淀以下 ADR 到 `docs/group-chat-simplification-architecture.md`（或新 ADR 文件）：ADR-01 复用 `group_threads`、ADR-02 本地存储最近对话与未读（带 `accountKey`）、ADR-03 未读游标推导规则、ADR-04 搜索分两级（一期窗口内，未加载历史走 RFC）、ADR-05 滚动锚点键含 threadId；并记录本次采纳的 Q1/Q2/Q3/Q4/Q5/Q7/Q8/Q9/Q10 决定。

## 11. 未提交改动重叠核对

- 当前工作树 `git status` 未提交改动：`packages/agent-daemon/src/group-plan/review.ts`、`state.test.ts`、`step-scope.ts`、`orchestrator/delivery-contract.ts`、`orchestrator/workflow/node-context.ts`、`orchestrator/workflow/settlement.ts`、`system/group-plan.ts`、`transport/group-coordinator.test.ts`、`transport/runtime/group-coordinator.ts`、`group-plan-runner.ts`、`group-planning.ts`、`group-review-assignments.test.ts`、`group-review-assignments.ts`；`packages/protocol-sdk/src/group-plan.test.ts`、`group-plan.ts`；以及未跟踪的 `design/group-chat/` 与 `docs/group-chat-simplification-*.md`。
- 与本 RFC 待改文件（全部在 `apps/desktop/src/**`）**无重叠**；`apps/desktop/**` 工作树干净。
- 本步仅新增 `rfc/RFC-group-chat-simplification.md`，不改其他任何文件。

RFC_STATUS: PASS
