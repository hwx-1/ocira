# 侧边栏「项目 / 其他对话」架构方案

状态：待评审（对应 `docs/sidebar-conversation-prd.md` 的 Q1/Q2/Q4 给出架构结论）
范围：桌面端侧边栏展示层、任务项目归属字段、项目登记契约、历史兼容与回滚
不在范围：视觉规范（设计师）、组件实现细节（前端）、服务端历史迁移（后端）

## 1. 结论先行

问题同时存在于两层，但主因是**展示层**：

1. **展示层（主因，P0 可独立修复）**：`Sidebar.tsx` 用同一张 `Map<path, TaskSummary[]>` 混合了「已注册项目」与「未注册路径分组」，再用同一个 `SidebarProject` 渲染，导致未注册路径分组也具备文件夹图标、折叠箭头、`···` 项目菜单、新建按钮和空态。P0 的 R1–R4、R7–R11 全部可以在前端完成，不改库、不改 RPC。
2. **数据层（P0 的 R5/R6 与 P1 的 R12 依赖）**：`tasks` 表**没有项目归属字段**，只有执行目录 `workspace_path`；且 `task.start` / `task.enqueue` 会通过 `registerTaskProjects` 把任务的主工作目录**自动登记成项目**（`packages/agent-daemon/src/transport/tasks/task-projects.ts`）。因此「全局新建对话不自动创建项目」不能只靠改侧栏文案实现，必须切断 `task.start` 的自动登记，或新增独立的归属字段。

架构决策（对应 PRD 待确认项）：

| 项 | 决策 | 理由 |
| --- | --- | --- |
| Q4 路径唯一性 | 无需新增约束：`projects.path` 是 `TEXT PRIMARY KEY`，`project.add` 先 `path.resolve` 再 upsert | 已天然唯一；前端按 `path` 精确匹配即可，不会出现重复注册歧义 |
| Q2 归属字段 | **P0 不新增字段**，归属判定 = `tasks.workspacePath` 命中 `projects.path` 注册表；**P1 才新增 `tasks.project_path`（可空）作为显式归属**，读取时 `COALESCE(project_path, workspace_path)` 回退 | P0 零迁移、零兼容风险；P1 的「移动/移出」不能改写执行目录，必须与 `workspace_path` 解耦 |
| Q1 移动语义 | 「移动到项目 / 移出项目」**只改归属字段，不改 `workspace_path`、不改 `worktree_path`、不迁移工作树** | `workspace_path` 是执行 cwd、沙箱放行根、git worktree 基线和 `useTaskFiles` 的文件根，改动会连带影响权限边界与历史工作树，风险与收益不成比例 |
| Q6 其他对话范围 | 仅无有效项目归属的普通任务/对话；群聊、群内私聊（`group_id` 非空）、导入只读快照不进入 | 与 `Sidebar` 现有数据源一致（侧栏只消费 `ws.tasks`），不扩大数据面 |

**硬约束：不得把 `workspacePath` 直接等同于项目。** 二者语义不同：`workspacePath` 是任务执行目录，项目是用户登记的工作范围。P0 允许用「执行目录是否已登记」作为**过渡期归属推断**，但该推断必须封装在单一函数内，P1 引入 `project_path` 后由显式归属接管。

## 2. 现状与真实边界

### 2.1 前端（展示层）

| 文件 | 现状 | 本次角色 |
| --- | --- | --- |
| `apps/desktop/src/components/Sidebar.tsx` | `groups` useMemo（约 181–192 行）先为每个已注册项目建空分组，再按 `t.workspacePath` 追加任务；`firstHistory` 定位第一个未注册路径插入「其他会话」标题；`selectedPath` 触发 `expandProject`；所有分组统一渲染 `SidebarProject` | **P0 主改点**：拆出「项目分组」与「独立对话列表」两个渲染分支；独立对话不再走 `SidebarProject`、不参与 `collapsed`、不触发 `expandProject` |
| `apps/desktop/src/components/SidebarProject.tsx` | 项目头（文件夹图标 + 折叠箭头 + `···` 项目菜单 + 行内新建）、项目空态、最近 5 条 + 「显示更多」、归档按钮 | **保持项目语义不变**；仅作为项目区渲染组件，不再接收未注册路径 |
| `apps/desktop/src/components/Workspace.tsx` | `startNewThread(workspacePath?)`：有参时绑定该路径，无参时使用当前 `effectiveWorkspace`；任务列表 / 搜索跳转 / 选中态来源 | P0 需核对全局新建是否传入了默认工作目录（若是，会触发后端自动登记项目）；不改执行目录语义 |
| `apps/desktop/src/hooks/useWorkspace.ts` | 拉取 `tasks`、`projects`，发起 `task.start`（`workspace` 参数） | P0 不改；P1 透传归属字段与移动 RPC |
| `apps/desktop/src/lib/workspace-types.ts` | `TaskSummary` 无项目归属字段；`ProjectInfo` 来自 RPC | P1 追加可选 `projectPath?: string \| null` |
| `apps/desktop/src/locales/zh.ts` / `en.ts` | `projectSidebar.history` 为「其他会话 / Other threads」 | P0 统一为「其他对话 / Other conversations」，仅改侧栏 key |
| `apps/desktop/src/components/Sidebar.test.tsx` | 现有断言包含「其他会话」文案、未注册路径分组不出现在项目操作中 | P0 同步更新用例并补 AC1–AC11 |

### 2.2 后端与持久化（数据层）

| 位置 | 事实 | 影响 |
| --- | --- | --- |
| `packages/agent-daemon/src/db/schema/projects.ts`、`db/projects.ts` | `projects(path PK, name, created_at)`；`addProject` 为 upsert；`removeProject` 只删注册行 | 移除项目不动任务数据，R9 的「移除后自动落入其他对话」在当前数据模型下天然成立 |
| `packages/agent-daemon/src/db/schema/tasks.ts` | `tasks` 只有 `workspace_path`，无项目归属列；已有 `archived_at`、`group_id`、`worktree_path` 等列 | P0 无需迁移；P1 新增列需走现有 `migrateTask*` 幂等 ALTER 模式 |
| `packages/agent-daemon/src/transport/tasks/task-projects.ts` | `task.start` / `task.enqueue` 会把主工作目录与附加根自动登记为项目并广播 `project.added` | **R5「全局新建不自动创建项目」的唯一真实阻塞点**；不处理则每次新建独立对话都会把默认目录变成项目 |
| `packages/agent-daemon/src/transport/rpc/projects.ts` | `project.add`（校验目录存在、`path.resolve`、upsert、广播）、`project.remove`（删注册、广播、`memory.updated`）、`project.list`（远端按 `RemotePolicy` 过滤目录）；`project.activity` 要求 `clientOwner`；`project.conversations.*` 仅允许本地 stdio 且非 remote | 项目区权限边界清晰；P0 不改这些路由 |
| `packages/agent-daemon/src/db/chat/sessions.ts` | `chat_sessions.project_path` 只在 `projects.getProject(path.resolve(...))` 命中时写入，否则存 NULL | 这是「显式归属 + 读取时校验」的**现成范式**，P1 的 `tasks.project_path` 沿用同一语义；但桌面侧栏当前不消费 chat 会话，不要把它和任务归属混用 |

### 2.3 归属判定函数（唯一入口）

前端新增一个纯函数（建议置于 `apps/desktop/src/lib/sidebar-groups.ts`，便于单测）：

```ts
type SidebarGroups = {
  projects: { project: ProjectInfo; tasks: TaskSummary[] }[]; // 顺序 = projects 注册顺序
  others: TaskSummary[];                                      // 按最近活跃倒序
};
function partitionSidebarTasks(tasks: TaskSummary[], projects: ProjectInfo[]): SidebarGroups
```

判定规则（P0，单一规则）：
- `projectKey = task.projectPath ?? task.workspacePath`（P0 时 `projectPath` 恒缺省）。
- `registered.has(projectKey)` → 归入该项目；否则 → `others`。
- 未注册路径**不再生成任何分组标题或分组对象**；`others` 为空时仍渲染区标题与一行空态说明。
- `others` 不做「最近 5 条 + 显示更多」折叠（PRD 边界：不分页折叠，仅滚动）。
- 群聊/群内私聊/导入快照若进入 `tasks`，按 `groupId` / `untrustedEvent` 过滤，不进入 `others`（与现有 `TaskThread` 的 `!task.groupId && !task.untrustedEvent` 判据一致）。

## 3. 接口契约

### 3.1 P0（零 RPC / 零 schema 变更）

仅前端消费现有 `project.list`、任务列表（`task.list` 及事件推送）的既有字段，不新增方法、不改参数。前端唯一约定：`ProjectInfo.path` 与 `TaskSummary.workspacePath` 都是 daemon 侧 `path.resolve` 后的绝对路径（`project.add` 已 resolve，`task.start` 以 `params.workspace` 落库），前端只做字符串全等比较，**不做路径归一化/大小写折叠**，避免与后端判定分歧。

### 3.2 P1（需评审后再实现，不阻塞 P0）

新增可选字段与两个 RPC，全部向后兼容（旧客户端不传、不调则行为不变）：

```text
TaskSummary.projectPath?: string | null     // 显式归属；null/缺省 = 回退到 workspacePath 推断

task.setProject { taskId: string, projectPath: string | null }
  → 校验 taskId 存在；projectPath 非空时必须命中 projects.path（否则 "目标项目未登记或已移除"）
  → 仅更新 tasks.project_path；不改 workspace_path / worktree_path / status / 历史事件
  → 返回 { taskId, projectPath }
  → 广播 task.updated（现有事件通道），前端刷新侧栏归属

task.start 新增可选参数 bindProject?: boolean（默认 true）
  → false 时跳过 registerTaskProjects，不广播 project.added
  → 桌面端「顶部新建对话」传 false；项目行内新建传 true（并带项目路径）
```

`task.enqueue` 同步透传 `bindProject`；CLI / Web / 移动端不传，保持默认 `true`，行为与今天一致。这是 R5 的最小契约改动：**只关掉桌面全局新建的自动登记，不动其他入口**。

## 4. 分阶段实施

### 阶段 0（P0，前端为主，1 个改动面）
1. 新增 `partitionSidebarTasks` 纯函数并单测（注册/未注册/空/路径失效/群聊过滤）。
2. `Sidebar.tsx` 改为两区渲染：项目区（`projects` 顺序 → `SidebarProject`）、其他对话区（新组件 `SidebarConversationList`，平铺行：状态标记 + 标题 + 相对时间 + `···` 菜单 + 归档，无文件夹图标、无箭头、无缩进、无新建按钮、无项目菜单）。
3. `selectedPath` 的 `expandProject` 只对已注册项目生效；`others` 选中项用 `scrollIntoView({ block: "nearest" })`，不改变任何项目折叠状态。
4. 文案：`projectSidebar.history` → 其他对话 / Other conversations；新增 `projectSidebar.otherEmpty`（如「还没有独立对话」）。
5. 更新 `Sidebar.test.tsx`：替换「其他会话」断言，新增 AC1/AC3/AC4/AC7/AC8/AC10/AC11 的静态渲染断言。
6. **R5 的落地**：核对 `Workspace.tsx` 全局新建链路；若当前把默认工作目录传给 `task.start`，先在后端加 `bindProject` 开关并在桌面端传 `false`（同批合入，否则 AC5 不通过）。这是 P0 中唯一的后端改动，其余 RPC 不动。

### 阶段 1（P1，按 PRD Q3 决定是否本期做）
1. 迁移 `tasks` 新增 `project_path TEXT`（幂等 ALTER，`migrateTaskOptions` 风格），旧行保持 NULL。
2. `task.list` / `TaskSummary` 暴露 `projectPath`；`partitionSidebarTasks` 的 `projectKey` 自动切到 `task.projectPath ?? task.workspacePath`，**前端判定逻辑不变**。
3. 新增 `task.setProject`，前端菜单接「移动到项目… / 移出项目」；确认弹窗提示「只改变归类，不改变执行目录」。
4. 可选 R11 时间分组（纯前端，用 `taskActivityTime` 分桶）、R13 搜索定位（复用选中滚动逻辑）。

## 5. 历史兼容

- **旧任务（无 `project_path`）**：P0/P1 都按 `workspacePath` 命中注册表推断归属；不写库、不迁移。
- **移除项目后重新添加同一路径**：`projects.path` 主键唯一，重加后 `workspacePath` 再次命中，对话自动回到该项目；`project_path`（P1）若指向该路径也自动恢复，无需数据修复。
- **移除项目后不重加**：任务仍在，落入其他对话；`worktree_path`、历史事件、归档状态不受影响。
- **旧客户端 / 旧 daemon**：`projectPath` 与 `bindProject` 均为可选；新前端连旧 daemon 时字段缺失，自动退化为 P0 的 `workspacePath` 推断，不会崩溃也不会误分类。
- **其他端（Web 远控、移动端、CLI）**：不消费侧栏分组，`task.setProject` 不改变其读取的 `workspacePath` 语义，零影响。

## 6. 权限与隔离

- 项目列表经 `project.list`，远端已被 `RemotePolicy` 过滤；`project.add/remove` 与 `project.activity`、项目对话备份的权限边界维持现状，本次不放开任何远端入口。
- `task.setProject`（P1）必须校验目标项目已在 `projects` 中登记；不校验磁盘存在性（与 `project.add` 不同，允许目录暂时不可达但已注册的项目，与 `chat_sessions.project_path` 的校验口径一致）。
- 「移动/移出」不触碰沙箱放行根、`worktree_path`、`extra_roots`，因此不改变任何执行权限或文件访问范围。
- 前端不新增持久化（折叠状态仍为组件内 state，刷新重置），不写 localStorage。

## 7. 失败模式与回滚

| 失败模式 | 表现 | 处置 |
| --- | --- | --- |
| 前端误用路径字符串比较（尾斜杠 / 符号链接） | 对话被错分到其他对话 | 判定只比 `projects.path` 原值；`project.add` 已 `path.resolve`；补单测覆盖尾斜杠输入来自 `task.start` 的情况，必要时在 `task.start` 落库前 resolve |
| 旧 daemon 不认 `bindProject` | 参数被忽略，新建对话仍自动登记项目 | 前端降级为「项目区多出空项目」，不影响对话可用性；提示升级引擎 |
| P1 迁移失败 / 老库未迁移 | `project_path` 列缺失 | 迁移走现有幂等 `PRAGMA table_info` 检查；读取层 `COALESCE` 回退；启动即校验，失败不启动写入 |
| 移动 RPC 写错列（误改 `workspace_path`） | 执行目录变化、worktree 失效 | 契约与测试双重锁定：单测断言 `task.setProject` 前后 `workspace_path` / `worktree_path` 字节不变 |
| 其他对话条目过多 | 长列表滚动卡顿 | 不做折叠与分页；沿用现有 `overflow-y-auto`，必要时再评估虚拟化，不预先引入 |

回滚路径：
- 阶段 0 全部是前端渲染与文案改动，`git revert` 单次提交即可恢复原侧栏；若同批合入了 `bindProject` 开关，回滚时保留后端可选参数（默认 `true`），行为回到现状，无数据影响。
- 阶段 1 的 `project_path` 列只增不改，回滚代码后该列被忽略，无需 down migration；`task.setProject` 写入的归属在回滚后不生效（前端退回 `workspacePath` 推断），聊天记录与执行目录完整保留。

## 8. 验收标准

P0 以 PRD 的 AC1–AC11 为准，架构补充两条必须通过的检查：
1. `Sidebar.test.tsx` 断言：`others` 区渲染结果中不含 `data-project-path`、不含 `aria-expanded`、不含「更多项目操作」「移除项目」。
2. 手动验证：在无已注册项目、仅有一条任务的情况下，侧栏只出现「其他对话」标题 + 一行对话，不出现任何项目头或折叠箭头。

P1 验收（若实施）：AC12–AC15，外加「移动后 `task.workspacePath` 与 `worktreePath` 不变」的接口级断言。

## 9. 风险与未决

- **R5 依赖后端同批改动**：`registerTaskProjects` 的自动登记是既有设计（CLI / 移动端依赖它把工作目录变成项目），关掉桌面全局新建的登记需要产品确认「桌面端新建对话不再产生项目」不会影响项目自动发现预期；PRD C6 已确认该方向，架构按此执行。
- **Q6 未获产品单独确认**：本方案按「只含无项目归属的普通任务/对话」落地；若产品要求把 Bot 私聊也并入其他对话，需要接入 `chat_sessions` 数据源，属于新范围，不在本次契约内。
- **P1 字段命名**：`tasks.project_path` 与 `chat_sessions.project_path` 同名同义，便于后续统一；若后端更倾向 `project_binding` 等名称，仅影响列名，不影响判定与回滚策略。

ARCH_STATUS: READY
