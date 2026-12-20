# 群任务板展示与角标回归验收记录

范围：桌面端 `apps/desktop`（任务板数据源、角标计数、面板渲染）。基线 `430f307`。

## 验收项与结论

| 验收项 | 结论 | 依据 |
| --- | --- | --- |
| 任务板事件到达后条目可见、重复推送去重、顺序稳定 | 通过 | `src/lib/group-board-state.test.ts`（`upsertBoardTask`） |
| 刷新 / 重连拿到全量快照后任务不丢，后续事件只做增改 | 通过 | 同上（快照 + 事件混合用例）；重连由 `useCollab` 的 `openGroup` 重拉 `group.board.list` |
| 进入任务板时对齐一次快照 | 通过 | `GroupChatView` 任务板标签 `onClick` 调 `collab.refreshBoard(active.id)` |
| 快照未到就收到事件时去抖补拉（避免事件被丢弃） | 通过 | `useCollab` `scheduleBoardResync` + `needsBoardResync`，去抖 300ms |
| worker 终态后待认领角标递减，任务仍留在板上 | 通过 | `group-board-state.test.ts` 与 `GroupBoardPanel.test.tsx`（`让 Bot 认领并开工（N 条待认领）`） |
| 「新建任务」手动入口保留为兜底 | 通过 | `GroupBoardPanel.test.tsx`：空态单按钮、有任务时仍存在 `aria-label="新建任务"` |
| 标题与执行指令按纯文本渲染 | 通过 | `GroupBoardPanel.test.tsx`：`<script>` / `<img onerror>` 被转义，仅用文本节点渲染 |
| 自动派发 / 手动 @bot 派发的任务落在任务板 | **前端就绪，端到端未通过** | 见下方阻塞 |

## 验证命令

```bash
pnpm --filter @myagent/desktop typecheck   # 通过
pnpm --filter @myagent/desktop test        # 98 文件 / 528 用例全绿
```

## 阻塞（不在前端范围）

基线 `430f307` 上，写入 `group_board_tasks` 的入口只有两处：RPC `group.board.create`（`ws-server.ts:4665`）与 Bot 工具发布。
`maybeAutoDispatchFromDiscussion`（`ws-server.ts:7748`）与 `group.send`（`mode=task`）仍只创建 task + worker，不写任务板行、不发 `group.board.updated`。
因此「打开群后任务板可见自动派发的任务」在当前基线上无法端到端通过；前端侧只要有 `group.board.list` / `group.board.updated` 数据即可正确展示，待 daemon 侧补上落板写入后即可复验。
