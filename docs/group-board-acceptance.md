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
| 自动派发 / 手动 @bot 派发的任务落在任务板 | 已落地并通过单测（端到端点击未做） | daemon 侧 `publishBoardTaskForDispatch`，见下方 |

## 验证命令

```bash
pnpm --filter @myagent/desktop typecheck   # 通过
pnpm --filter @myagent/desktop test        # 98 文件 / 528 用例全绿
```

## 阻塞项（已由 daemon 侧补上）

基线 `430f307` 上，写入 `group_board_tasks` 的入口只有两处：RPC `group.board.create`（`ws-server.ts:4665`）与 Bot 工具发布，
`maybeAutoDispatchFromDiscussion` 与 `group.send`（`mode=task`）只创建 task + worker。本轮已在 daemon 侧补齐：

- `db/sqlite.ts`：`createDispatchedBoardTask()` 直接写入 `claimed` + `claimed_by_bot_id` + `task_id` 的任务板行，同 `taskId` 幂等。
- `system/group-board.ts`：`publishBoardTaskForDispatch()`（校验成员归属与启用状态、标题 120 / 指令 8000 截断、返回 `created`）。
- `transport/ws-server.ts`：自动派活（`publisher` = 目标 botId）与手动 `@bot` 派活（`publisher` = `user`）两处落板并广播 `group.board.updated`，均包 try/catch，写板失败不影响派发与冷却状态。
- 终态回写复用 `task-outcomes.ts` 的 `boardFor()`：落板形态正是 `claimed` + 命中 `task_id`，worker 结束即回写 `completed` / `failed` 并广播。

验证：`pnpm --filter @myagent/daemon typecheck` 通过；`pnpm exec vitest run --dir src` 1068 通过 / 10 失败，10 条失败在基线 `40b588d` 上同样失败（`rpc-contract`、`editor-migration`、`bot-store`、`delegated-steer-stdio`、`discussion-auto-dispatch`），非本轮回归；新增用例 `system/group-board.test.ts` 4 例与 `transport/group-completion.test.ts` 2 例全绿。
