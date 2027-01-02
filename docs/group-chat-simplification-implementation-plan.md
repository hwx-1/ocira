# 群聊极简化 · 实施计划、边界与验收

状态：待评审（与 PRD、架构、API 契约配套）  
范围：桌面端群聊 UI 重组；不改数据库、不改后端 RPC（除非 RFC 获批）  
配套：`docs/group-chat-simplification-prd.md`、`docs/group-chat-simplification-architecture.md`、`docs/group-chat-simplification-api-contract.md`

> 本步为架构规划文档，未修改业务代码、未运行测试或浏览器验证。下列「路径」均已核对存在；标注「待代码库检索确认」者为未定位到的具体实现点。

## 1. 地基复用依据（可直接用，不重写）

| 能力 | 路径 | 复用方式 |
| --- | --- | --- |
| 对话数据与增删改 | `packages/agent-daemon/src/transport/rpc/groups.ts:153-190`；`db/groups/threads.ts` | 直接调用现有 `group.thread.*` |
| 消息按对话隔离读取 | `transport/rpc/groups.ts:238-267`；`db/groups/messages.ts:133-141` | 直接调用 `group.messages` |
| 前端会话封装 | `apps/desktop/src/hooks/useCollab.ts`（threads/messages/openGroup/openGroupThread/事件） | 直接复用，必要时补本地未读推导 |
| 草稿按对话隔离 | `apps/desktop/src/components/GroupChatView.tsx:406-428`；`lib/draft-store.ts` | 保持 `group:{groupId}:{threadId}` 键不变 |
| 消息时间线与滚动 | `apps/desktop/src/components/GroupChatView.tsx:228-245`；`hooks/useGroupScroll.ts` | 改滚动键含 threadId |
| 头像渲染 | `apps/desktop/src/components/BotAvatar.tsx` | 拼图单元格复用 |
| 既有弹窗/视图 | `GroupDialogs.tsx`（成员/项目/群创建）、`GroupSoulDialog`、`GroupHandoffDialog`、`GroupBoardPanel`、`GroupVisualBoard` | 原样复用，仅换入口 |
| 视图切换逻辑 | `GroupChatView.tsx:1640-1647 changeView` | 保留，入口从页签改为菜单 |
| 布局偏好本地存储 | `GroupChatView.tsx:319-325`（`GROUP_LAYOUT_KEY`）、`GroupNavigation.tsx` 置顶 key | 沿用同类 localStorage 模式 |
| 真实业务入口 | `apps/desktop/src/components/Workspace.tsx:1491-1518` | 保持 props 契约；`accountKey=groupViewScope` 作为本地存储作用域 |

## 2. 前后端职责边界

| 层 | 负责 | 不负责 |
| --- | --- | --- |
| 前端（本轮主要） | 拼图群头像、单行顶部、扁平群列表、对话下拉（切换/新建/重命名/删除）、群信息面板、入口收纳、最近对话持久化、未读推导与展示、窗口内搜索与定位、滚动锚点、空态文案、可访问性、测试更新 | 不改对话/消息数据模型，不新增后端 RPC |
| 后端（本轮默认不动） | 维持现有 `group.thread.*`、`group.messages`、事件与隔离语义 | 不实现搜索/未读游标/删除保护/幂等，除非对应 RFC 获批 |
| 测试 | 组件与单测随入口调整同步更新；按 AC 补用例 | 不跑整仓构建/平台打包（见 §6） |
| 设计 | 拼图分档与间距、顶部单行收敛、下拉/群信息/状态点样式、宽度断点 | 不改 PRD 行为规则 |

## 3. 拟修改文件清单（前端）

### 3.1 修改

| 文件 | 修改点 | 风险 |
| --- | --- | --- |
| `apps/desktop/src/components/GroupChatView.tsx` | 顶部 `gc-header` 重构为单行；移除 `GroupActivityRail` 常驻注入与 `GroupTeamOverview` 常驻条；接入 `GroupAvatar`、`GroupThreadSwitcher`、`GroupInfoPanel`；`GroupTimeline` 滚动键加 threadId；删除/重命名/新建错误提示；移除顶部独立搜索按钮或收进下拉；`activeThread` 回退逻辑改为持久化恢复 | 高（2681 行、耦合多） |
| `apps/desktop/src/components/group/GroupNavigation.tsx` | 群行扁平化：移除展开状态/对话子项/悬停新建置顶重命名删除；改用 `GroupAvatar`；保留侧栏搜索（聚焦找群）、折叠、群聊/运行模式；入口改由 `onSelect(groupId)` 进入最近对话 | 高（多回调，勿丢 `onMode`、`onCreate`、折叠） |
| `apps/desktop/src/components/group/GroupHistorySearch.tsx` | 改造为对话下拉内的搜索面板或由新搜索组件替换 | 中 |
| `apps/desktop/src/styles/group-chat.css` | 顶部单行布局与 7 宽度断点；群列表扁平样式；下拉/群信息面板样式；移除常驻 rail/team 相关规则（谨慎：`GroupBoardPanel` 等可能复用 `.gc-*`） | 中 |
| `apps/desktop/src/components/group/GroupNavigation.test.tsx` | 按新结构更新断言 | 中 |
| `apps/desktop/src/components/group/GroupTeamOverview.test.tsx` | 若组件不再常驻，改为测状态标签或保留组件测试并调整引用 | 低 |
| `apps/desktop/src/lib/group-work.ts` / `group-work.test.ts` | 仅当需补 `filterThread*` 隔离回归时新增用例，不改语义 | 低 |

### 3.2 新增（建议）

| 文件 | 说明 |
| --- | --- |
| `apps/desktop/src/components/group/GroupAvatar.tsx` | 成员拼图群头像（+ 对应 `.test.tsx`） |
| `apps/desktop/src/components/group/GroupThreadSwitcher.tsx` | 顶部对话下拉（列表/搜索/新建/重命名/删除/状态/未读） |
| `apps/desktop/src/components/group/GroupInfoPanel.tsx` | 群信息面板（成员/群名/规范/交接/项目/执行位置） |
| `apps/desktop/src/lib/group-last-thread.ts` | 最近对话本地持久化 |
| `apps/desktop/src/lib/group-unread.ts` | 未读游标与推导 |
| `apps/desktop/src/lib/group-search.ts` | 群内搜索匹配与结果类型 |
| 对应 `*.test.ts(x)` | 覆盖拼图分档、扁平列表、下拉切换、最近恢复、未读、搜索定位 |

### 3.3 不改（明确）

`packages/agent-daemon/**`、`packages/protocol-sdk/**`、`apps/web/**`、`apps/ios/**`、`apps/android/**`、`apps/harmony/**`、`packages/mobile-shared/**`、`apps/desktop/src/dev/mock-daemon.ts`（除 `group.thread.*` 行为未变，无需改）。

### 3.4 待代码库检索确认

- 消息节点是否已有稳定标识（`data-message-id` 等）：本轮未检索到，搜索定位需确认渲染处（`GroupTextMessage.tsx` / `GroupChatView.tsx` 时间线子项）。
- `useCollab` 中按 threadId 读取已加载消息的稳定接口（`collab.streams` 结构）：实现前核对导出类型。
- `.gc-*` 样式被 `GroupBoardPanel`/其他群组件复用的范围：移除常驻 rail 规则前检索确认。

## 4. 分阶段实施与验收

### 阶段 0：设计确认（并行）
- 产出：拼图分档、顶部单行各宽度、下拉/群信息/状态点视觉稿；确认 PRD Q1/Q2/Q8/Q10。
- 退出：设计稿覆盖 7 宽度与空态/未读/搜索无结果。

### 阶段 1：结构重构（前端）
- 任务包 F1 拼图群头像：新组件 + 单测（1/2/3-4/5-9/>9 分档，无头像占位，`aria-label`=群名）。
- 任务包 F2 扁平群列表：改 `GroupNavigation`，移除展开/子项/行内操作，保留搜索/折叠/模式；群头像替换。
- 任务包 F3 单行顶部 + 入口收纳：重构 `gc-header`，移除常驻 rail/TeamOverview，新增群信息面板与 ⋯ 菜单，迁移所有现有入口。
- 验收：AC-01、AC-02、AC-03、AC-04、AC-05、AC-06（部分）、AC-16、AC-17。

### 阶段 2：对话体验（前端）
- 任务包 F4 最近对话恢复：`group-last-thread.ts` + 回退顺序 + 删除回退。
- 任务包 F5 对话下拉：列表/切换/新建/重命名/删除/状态标签/未读展示。
- 任务包 F6 未读推导：`group-unread.ts` + 事件接线 + 群级未读点。
- 任务包 F7 搜索与定位：标题全量 + 已加载消息窗口 + 定位高亮（含 `data-message-id`）。
- 任务包 F8 滚动锚点与细节：滚动键含 threadId；文案统一；键盘与 Esc/方向键。
- 验收：AC-07、AC-08、AC-09、AC-10、AC-11（前端保护与提示）、AC-12（界面与任务归属；完整模型请求级回归另计）、AC-13、AC-14、AC-15（若 Q4 仅要求已加载窗口）、AC-18 中 UI 部分。

### 阶段 3：可选后端补齐（仅 RFC 获批后）
- RFC-1 搜索 RPC、RFC-2 删除保护、RFC-3 创建幂等、RFC-4 服务端游标——仅在产品确认为阻塞项后实施，另立任务与验收。

## 5. 回归范围

| 范围 | 内容 |
| --- | --- |
| 组件单测（桌面） | `GroupNavigation.test.tsx`、`GroupTeamOverview.test.tsx`、`BotAvatar.test.tsx`、`group-work.test.ts`、`draft-store.test.ts`、`scroll-anchor.test.ts`、`useJumpToLatest.test.ts`、`group-stream-store` 相关 |
| 新增单测 | 拼图头像分档、扁平列表、下拉切换、最近恢复回退顺序、未读推导、搜索匹配与定位 |
| 引擎回归（不预期受影响，仅跑定向） | 群对话相关：`group-coordinator`、`group-discussion`、`group-recovery`、`group-task-open`（存在性以 `packages/agent-daemon` 目录实际文件为准，执行前核对） |
| 多宽度与主题 | 1440/1280/1024/900/760/620/480 × desktop/chat 主题；重点 900/620 |
| 手动验收 | PRD AC-01～AC-18 逐条；真机/浏览器由前端与测试配合 |

> 说明：以上为实施后的回归建议范围，本轮（纯文档）不执行。

## 6. 本轮文档验收与仓库要求

- 本轮实际变更为 3 个新增 `docs/group-chat-simplification-*.md`，无业务代码改动。
- 已核对：仓库根 `package.json` 无 `repo:check`、`docs-only` 脚本；`.github/workflows/verify-desktop.yml` 仅在 `paths` 命中 `apps/desktop/**`、`packages/agent-daemon/**`、`packages/protocol-sdk/**` 等时触发，纯 `docs/**` 变更不触发桌面构建/测试。
- 因此本轮无需、也不应运行整仓测试、类型检查或构建；文档交付以文件存在与内容自检为准（无仓库专用文档检查脚本可运行）。

## 7. 关键权衡

| 权衡 | 选择 | 理由 | 代价 |
| --- | --- | --- | --- |
| 未读存本地 vs 服务端 | 本地（ADR-02/03） | 一期零后端改动、可满足 AC-13 | 多端不同步、非权威计数 |
| 搜索窗口内 vs 服务端全量 | 一期窗口内，后端走 RFC | 避免为 UI 重组引入新 RPC/索引 | 未加载历史不可搜（需 UI 明示） |
| 复用 `group_threads` vs 新建 | 复用 | 现有模型完整、避免双轨 | 受现有字段限制（无未读字段） |
| 移除常驻 rail/TeamOverview | 移除入口、保留功能 | 满足 AC-04 且不丢能力 | 需逐一确认入口等价，否则有回归风险 |

## 8. 风险与回滚路径

| 风险 | 触发 | 回滚 |
| --- | --- | --- |
| `GroupChatView` 大改引入回归 | 头部/状态多处耦合 | 分任务包小步提交；每阶段跑定向单测；必要时恢复旧 `gc-header` 片段 |
| 移除常驻栏丢失能力 | 入口未迁移完整 | 进入阶段 1 前逐项核对 `GroupActivityRail`/`GroupTeamOverview` 的 props 回调（`onBoard/onMembers/onInspect/onChanges/onDecision`）确保均有新入口 |
| 本地存储键污染 | 账号切换/群删除 | 键带 `accountKey`；删除群/对话清理本地键；异常 catch 降级 |
| 未读误报/漏报 | 游标缺失或事件丢失 | 无游标不报未读；当前对话强制已读；`group.thread.updated` 刷新时重算 |
| 滚动位置错乱 | 共用键 | ADR-05 修复 + 单测 |
| 后端误解范围 | 顺手改 daemon | 明确 §3.3 不改清单；需改必须 RFC |

## 9. RFC 变更清单（汇总）

| 编号 | 变更 | 是否需要 RFC | 阻塞本轮？ |
| --- | --- | --- | --- |
| RFC-1 | `group.messages.search` 只读搜索 RPC | 是 | 否（仅当 Q4 要求未加载历史） |
| RFC-2 | `group.thread.delete` 运行中任务保护 | 是 | 否（前端先提示） |
| RFC-3 | `group.thread.create` 幂等 requestId | 是 | 否（前端防重复） |
| RFC-4 | 服务端最近对话/未读游标（跨设备） | 是 | 否（一期本地） |
| RFC-5 | 前端 UI 结构与组件调整 | 否 | — |

## 10. 交接

- 给 设计师：按 PRD 5.3/5.4/6 与阶段 0 出稿，确认 Q1/Q2/Q8/Q10。
- 给 前端：按阶段 1/2 任务包 F1–F8 实施，遵循 §3 文件清单与 §4 验收。
- 给 RFC：仅 RFC-1～RFC-4 需评审，默认不实施。
- 给 测试：按 AC 与 §5 回归范围补用例。

## ARCH_STATUS: READY
