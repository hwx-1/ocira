# 桌面端：允许无目录发送 + 原生文件夹选择器 + 多根工作区

## Context（为什么做）

用户在桌面端实测时遇到三个问题：

1. **只发文字发不出去**：新建任务时发送键始终禁用。根因是 `Composer.tsx` 的 `canSend` 强制要求已选项目目录（L184-191），且 `Workspace.tsx` 提交处还有第二道拦截 `if (!effectiveWorkspace) return;`（L300）——即使放开 Composer 也会被吞掉。而引擎侧其实早已允许空目录（`ws-server.ts` L1357 兜底 `os.homedir()`），桌面端设置页也已有「项目外任务目录」（`general.defaultWorkspace`），属于壳层过度约束。
2. **选目录要手输绝对路径**：`Composer.tsx` 的工作区 Picker（L322-362）和 `Sidebar.tsx` 的「添加项目文件夹」（L224-263）都是纯文本输入；而原生选择器 `lib/folder-picker.ts` 的 `pickFolder()` 早已写好却没被用上，且只支持单选。参考 Trae CN（VS Code 衍生品）：点按钮直接弹系统对话框 + 多根工作区。
3. **无法同时访问多个文件夹**：任务层是单根假设——协议 `TaskSummary.workspacePath`（`rpc.ts` L392）、DB `tasks.workspace_path`（`sqlite.ts` L128）、`fs-safe.ts` 的 `resolveSafePath` 单根校验、`seatbelt.ts` 单根放行、`git-worktree.ts` 单目录建工作树、`dag-engine.ts` 系统提示写死单个 `workspaceRoot`。

已确认的决策：
- 未选目录时**允许发送**，任务落到设置页「项目外任务目录」（留空则引擎兜底），输入框附近明确提示将使用哪个目录。
- 多根语义：**每个目录都是独立项目**（各自 Git 仓库与状态，工具可按根操作）；**「工作树隔离」只作用于主目录（第一个根）**，附加根直接访问原目录、不建 worktree，界面提示该风险。
- 附加根与主根同等可写（用户显式选择的项目），安全边界仍由 `resolveSafePath` 逐根校验 + `fs.writeFile` 审批 + 文件锁 + 冲突检测承担。

## 阶段 1：放开无目录发送 + 原生目录选择器（最小闭环，可独立发版）

- `apps/desktop/src/components/Composer.tsx`
  - `canSend`（L184-191）去掉 `mode === "followUp" || workspace.trim().length > 0` 这一条。
  - 工作区 Picker（L322-362）改为：`canPickFolder` 为真时顶部放「浏览…」按钮直接调原生选择器；手动路径输入框仅在 `!canPickFolder`（浏览器预览）时显示。交互范式照抄 `components/editor/EditorSidebar.tsx` L167-217。
  - 工具条下方加一行状态提示：已选目录 → `任务将在 <baseName> 执行`；未选 → `未选项目：将使用项目外任务目录 <baseName>` / `未选项目：将使用系统主目录`。需要新 prop `fallbackWorkspace`（来自 `Workspace.tsx` 的 `defaultWorkspace`）。
- `apps/desktop/src/lib/folder-picker.ts`：新增 `pickFolders(title): Promise<string[] | null>`（`open({ directory: true, multiple: true })`），`pickFolder` 保留为单选包装，避免动 `FilesView` / `EditorSidebar` 现有调用点。
- `apps/desktop/src/components/Workspace.tsx`：删除 L300 的 `if (!effectiveWorkspace) return;`；`localStorage.setItem(WORKSPACE_STORAGE_KEY, …)` 仅在非空时写；把 `defaultWorkspace` 作为 `fallbackWorkspace` 传给 Composer。
- `apps/desktop/src/components/Sidebar.tsx`（L224-263）：「添加项目文件夹」先走 `pickFolders`（多选后逐个 `onAddProject`），路径输入框仅在 `!canPickFolder` 时保留。
- `apps/desktop/src/locales/zh.ts` + `en.ts`（`general.defaultWorkspace` L116 附近）：补 `composer.pickFolder` / `composer.pickFolderFallback` / `composer.workspaceHint.*`。
- 引擎无需改动。

## 阶段 2：协议与引擎多根

- `packages/protocol-sdk/src/rpc.ts`
  - 新增 `TaskStartParamsSchema`（zod，含 `prompt` / `workspace?` / `extraRoots?: string[]` 等，`passthrough()`），引擎侧用 `safeParse` 取值——**不要**用顶层 `parse` 拒绝未知字段（现有 `RpcRequestSchema.params` 是 `z.record(z.unknown())`，L124）。
  - `TaskSummary` 增 `extraRoots?: string[]`（缺省 = 单根；`workspacePath` 恒为主根，旧客户端零改动）。
  - 同步 `apps/desktop/src/lib/workspace-types.ts`、`apps/mobile/src/lib/types.ts` 的对应类型。
- `packages/agent-daemon/src/db/sqlite.ts`
  - 按既有 `PRAGMA table_info` + `ALTER TABLE` 范式（L361-427）新增 `tasks.extra_roots TEXT`（JSON 数组，NULL = 无，不回填）。
  - `createTask`（L598）参数增 `extraRoots?: string[]`（空数组存 NULL）；`TASK_SELECT`（L1243）与 `TaskRow`（L1246）增 `extraRootsJson`；`getTask`（L650）读回供续跑复用。
- `packages/agent-daemon/src/transport/ws-server.ts`
  - `task.start`（L1353+）：`safeParse` 取 `extraRoots` → `path.resolve` → 去重 → 剔除等于主根的项 → 校验存在且为目录（不满足则整体报错，不静默丢弃）→ 每个附加根同样 `daemonDb.addProject` + 广播 `project.added` → `createTask` 落库。
  - `task.list` / 续跑路径（`task.followUp` L1437 附近、`launchTask` L1760 附近）从 DB 读回 `extraRoots` 并透传，保证同任务多轮一致；`task.list` 映射时显式输出 `extraRoots` 数组（不要把 `extraRootsJson` 原始串泄漏出去）。
  - `getAllSystemTools`（L251-272）签名改为接收 `{ primary, extra }`；`countToolCalls` / `createQueueTools` / `createComputerUseTools` / `jobManager.createTools` 继续只传主根（终端与命令 cwd 语义不变）。
- `packages/agent-daemon/src/sandbox/fs-safe.ts`
  - 新增 `resolveSafePathInRoots(roots, rootSelector, targetPath)`：`root` 显式给出 → 在该根内按原 `resolveSafePath` 逻辑解析；`root` 缺省且为绝对路径 → 取 realpath 前缀匹配最长的根；`root` 缺省且为相对路径 → 主根。**任一根之外继续抛 `[Security] 拒绝访问工作区之外的路径`**，逐根保留 realpath + 最深已存在祖先 + symlink 逃逸防护，不做「任一命中即放行」的宽松合并。
  - `fs.readFile` / `fs.writeFile` / `git.status` / `git.diff` / `fs.searchCode` 增可选 `root` 参数（根名或绝对路径，缺省 = 主目录），各自以解析后的根为 `cwd` —— 天然满足「每根独立 Git 仓库与状态」。
  - 新增只读工具 `fs.listRoots`，返回根清单与角色（primary / extra），让模型能发现多根。
  - `fs.searchCode`（L64）顺手把 `execSync(\`git grep …\`)` 改为 `execFileSync("git", ["grep", "-n", "-I", query], { cwd: root })` + JS 侧截断，符合「Git 调用用参数数组」的约定。
  - `fs.writeFile` 的审批 payload 增 `rootPath` / `rootName`，`summary` 前缀根名；`filePath` 仍相对该根，文件锁与冲突检测按解析后的绝对路径，逻辑不变。
- `packages/agent-daemon/src/sandbox/seatbelt.ts`（L38-95）：`buildSeatbeltProfile` 增 `extraRoots?: string[]`，`workspace-write` 档位下主根与附加根同等放行写权限（用户显式选择的项目），tmp 规则不变。
- `packages/agent-daemon/src/orchestrator/dag-engine.ts`：`DagEngineHooks.getAllSystemTools`（L25）与 `planDag` / `executeTask` / `runSingleExpertNode`（L43 / L109 / L262）增 `extraRoots`；系统提示（L103、L311）改为「当前项目工作目录（cwd、终端与命令执行位置）: <primary>」+「附加根（各自独立 Git 仓库，直接访问原目录、无工作树隔离）: name → path」清单。
- `packages/agent-daemon/src/sandbox/git-worktree.ts`：`createWorktree` 仍只对主根调用（存在性 / 非 Git 报错语义不变）；附加根永远指向原目录。

## 阶段 3：桌面端多根 UI 与持久化

- `Composer.tsx`：工作区 Picker 内改为「已选根列表（主根可切换 / 移除，附加根仅移除）+ 添加文件夹…（原生多选）」；`isolation === "worktree"` 且存在附加根时显示风险提示（附加根直接访问原目录，改动不在变更面板内）。
- `Workspace.tsx`：新增 `extraRoots` state（`localStorage["myagent.desktop.extraRoots"]`，JSON 数组）；`handleSubmit`（L302）把 `extraRoots` 传给 `ws.startTask`；`fileProposals`（L102-120）优先用 `a.payload.rootPath ?? task?.workspacePath` 还原绝对路径，否则多根下编辑器 diff 会打开错文件；`recentWorkspaces` 仍只收主根。
- `hooks/useWorkspace.ts` `startTask`（L252-294）：params 增 `extraRoots?: string[]` 并透传，返回的 summary 填 `extraRoots`。
- `Sidebar.tsx`（L139-151）：任务分组仍按 `t.workspacePath`（主根），附加根以 `+N` 徽标提示。

## 阶段 4：测试与验证

- 引擎侧目前**没有测试基建**（`packages/agent-daemon/package.json` 无 `test` 脚本、无 vitest）：先加 `vitest` devDep + `"test": "vitest run"`，再新增 `src/sandbox/fs-safe.test.ts`（`os.tmpdir()` 造临时根），覆盖：相对路径落主根、绝对路径落附加根、越界拒绝、symlink 逃逸拒绝、未知 `root` 报错、附加根写入仍触发审批回调。
- 桌面端新增 `apps/desktop/src/lib/folder-picker.test.ts`（mock `@tauri-apps/plugin-dialog`）：多选返回数组、非 Tauri 返回 `null`。

## 关键文件

- `apps/desktop/src/components/Composer.tsx`、`apps/desktop/src/components/Workspace.tsx`、`apps/desktop/src/lib/folder-picker.ts`、`apps/desktop/src/hooks/useWorkspace.ts`、`apps/desktop/src/components/Sidebar.tsx`、`apps/desktop/src/locales/{zh,en}.ts`
- `packages/protocol-sdk/src/rpc.ts`
- `packages/agent-daemon/src/sandbox/fs-safe.ts`、`packages/agent-daemon/src/sandbox/seatbelt.ts`、`packages/agent-daemon/src/sandbox/git-worktree.ts`、`packages/agent-daemon/src/orchestrator/dag-engine.ts`、`packages/agent-daemon/src/transport/ws-server.ts`、`packages/agent-daemon/src/db/sqlite.ts`

可复用的既有实现：`lib/folder-picker.ts` 的 `pickFolder` / `canPickFolder`；`FilesView.tsx` 的多根模式（`roots = projects + defaultRoot + extraRoots`，L113 / L226-236，`addRootPath` L317-339）；`EditorSidebar.tsx` L167-217 的「原生选择器 + 输入框兜底」交互；`fs-safe.ts` 的 `resolveSafePath` 与 `withFileLock`；`sqlite.ts` 的增量 `ALTER TABLE` 范式。

## 风险与边界

- **写面放大**：附加根可写 = 一次审批通过即可改多个仓库。缓解：审批 summary 必须带根名；UI 在 worktree 模式下明示附加根无隔离；后续可迭代「附加根只读」开关（本次预留但不实现）。
- **兼容性**：`extraRoots` 全链路可选；旧任务 `extra_roots` 为 NULL 映射为 `[]`；不要把附加根塞进 `workspacePath`（会破坏 cli / web / mobile 与侧栏分组）。
- **语义混淆**：worktree 模式下执行根是工作树而非主根，附加根必须走独立参数通道，不能从 `executionRoot` 推导。
- **安全不降级**：逐根 realpath 校验、审批、文件锁、冲突检测四道防线保持不变；Git / 命令调用继续用参数数组。

## 验证

- 静态：`pnpm typecheck`（turbo 全量）。
- 单测：`pnpm --filter @myagent/desktop test`；新增后 `pnpm --filter @myagent/daemon test`；根级 `pnpm test`。
- 引擎隔离实例实测：`DAEMON_PORT=9631 MYAGENT_HOME=$(mktemp -d) pnpm --filter @myagent/daemon dev`（避开 9527 上已有的隔离实例），用 `apps/cli` 或 wscat 发 `task.start`。
- 端到端手测：① 不选目录直接发文字 → 任务落在「项目外任务目录」/ 主目录，提示正确；② Tauri 下点「选择项目目录」直接弹系统对话框；③ 浏览器预览（`?daemon=ws://…`）仍可粘贴路径；④ 主根 + 2 个附加根 → `git.status` 带 `root` 返回各自仓库状态、`fs.readFile` 绝对路径落附加根、越界路径被拒；⑤ worktree 模式主根建工作树、附加根仍为原目录且有风险提示；⑥ `fs.writeFile` 落附加根 → 审批卡片带根名、编辑器 diff 打开的是附加根内文件；⑦ 重启引擎后 `task.list` 的 `extraRoots` 仍在；⑧ 旧任务（无 `extra_roots`）列表与续跑正常。
