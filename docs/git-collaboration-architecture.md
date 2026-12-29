# 跨编辑器 Git 协同管理 · 架构设计

状态：草案 v1（待评审）。对应需求：`docs/git-collaboration-prd.md`（下称 PRD）。
范围：本机共享 Git 仓库与工作树统一发现、状态聚合、统一提交、受控合并、受控推送、审批绑定与异常恢复的技术方案；不改变现有任务隔离/应用到工作区的既有语义，不引入新基础设施（无新进程、无消息队列、无云端依赖）。

---

## 1. 现状盘点（已核对的源码事实）

| 能力 | 现有实现位置 | 关键事实 / 约束 |
| --- | --- | --- |
| Git 基础读取/写操作 | `packages/agent-daemon/src/git/integration.ts` | `gitStatus / gitChanges / gitFileDiff / gitDiffText / gitStage / gitUnstage / gitDiscard / gitCommit / gitPush / prDraft / prStatus / prCreate`。全部 `execFileSync` 参数数组；`requireRepo(cwd)` 用 `rev-parse --show-toplevel` 定位仓库根；`normalizeRepoPath` 拒绝绝对路径/`..`/NUL/反斜杠；`gitCommit` 默认 `add -A` 且带 `--no-verify`；`gitPush` 固定 `push [-u] <remote> <branch>`，无 `--force`；`gitStatus` 已返回 `repoRoot/branch/dirty/files/remoteUrl/upstream/ahead/behind/headSha/unborn`。 |
| Git RPC 路由 | `packages/agent-daemon/src/transport/rpc/git.ts` | `GitRpc.routes`：`git.status / changes / fileDiff / diff / stage / unstage / discard / commitMessage / commit / push / prDraft / prStatus / prCreate`；stage/unstage/discard/commit 后广播 `git.changed{cwd,kind}`。**尚无 `git.merge` / `git.worktreeList` / 协同视图方法**。 |
| 工作树创建与登记 | `packages/agent-daemon/src/sandbox/git-worktree.ts` | `createWorktree`：一次 `rev-parse --is-inside-work-tree --show-toplevel --git-common-dir --revs-only HEAD` 拿元数据；分支名来自 `engineSettings.git.branchTemplate`（默认 `myagent/{taskId}`，`sanitizeBranch` 净化）；目录为 `engineSettings.worktrees.root` 或 `<git-common-dir>/myagent-worktrees/<taskId>`；`git worktree add -b`；检测悬挂元数据时先 `worktree prune`；`linkIgnoredNodeModules` 软链被忽略的 `node_modules`。 |
| 工作树枚举 | 同上 `listWorktrees(repoRoot)` | 解析 `git worktree list --porcelain`，仅返回 `{worktreePath, branch}`，**无 bare/locked/prunable/来源信息**。 |
| 任务分支原子提交 | `packages/agent-daemon/src/sandbox/worktree-transaction.ts` | 三阶段事务：隔离临时索引（`GIT_INDEX_FILE`）快照 → 真实索引对齐后暂存提交 → 复核 `HEAD` 树与 `Ocira-Operation` 尾注。`WorktreeCommitError` 错误码 `WORKTREE_MISSING / BRANCH_MISMATCH / CONTENT_DRIFT / GIT_LOCKED / GIT_COMMIT_FAILED / VERIFICATION_FAILED`；暂存走 `status --porcelain=v1 -z` + `--pathspec-from-file=- --pathspec-file-nul`，剔除 `node_modules`；锁冲突仅重试 1 次（150ms）；提交带 `-c commit.gpgsign=false -c gc.auto=0`、缺省身份时填 `Ocira <ocira@local>`、`--no-verify`。 |
| 应用到本地工作区 | `packages/agent-daemon/src/sandbox/git-worktree.ts` `applyWorktreeToWorkspace` + `packages/agent-daemon/src/system/worktree-delivery.ts` | 仅针对**任务分支→主工作区**；支持 `squash`（`merge --squash`，停在暂存态）/`merge`（`--no-commit --no-ff`）/`rebase`（工作树内 rebase 后 `merge --ff-only`）；主工作区脏则拒绝；分叉时先 `merge-tree --write-tree` 预检；`applicationTarget` 记录 `branch/head/index sha256/mergeHead/dirty` 指纹；`worktree_applications` 表一任务一行 + `operation_id=sha256(request)` + `receipt_seq` 幂等；重启时 `prepareApplicationRecovery` 只补记回执、绝不重放。 |
| 工作树 RPC | `packages/agent-daemon/src/transport/tasks/task-worktrees.ts` | `worktree.diff / fileDiff / apply / commit / list / prune / discard`。`worktree.list` 已合并 `git worktree list` 与 `listTaskWorktrees()` 并按 `realpath` 关联任务；`pruneWorktrees` 只清理 `worktreeRootOf` 之下、任务已终态且 `applied/discarded` 的目录，保留分支；`worktree.apply/commit/discard` 均拒绝运行中/排队中任务。 |
| 任务工作区规则 | `packages/agent-daemon/src/system/task-workspace.ts` | `resolveTaskWorkspace`：`worktree` 隔离要求选择仓库根；`extraRoots` 不可与主项目重叠且需显式允许；统一 `realpathSync.native`；无项目时用 `<homeDir>/workspaces/<taskId>`。 |
| 持久化 | `packages/agent-daemon/src/db/schema/tasks.ts` | `tasks` 已含 `isolation / worktree_path / branch_name / base_ref / worktree_state / round / worker_id / group_id`；`worktree_applications(task_id PK, operation_id UNIQUE, request, result, receipt_seq)`；`task_attempts`、`task_events`、`task_checkpoints`。 |
| 远端访问策略 | `packages/agent-daemon/src/system/remote-policy.ts` | `git.status/changes/fileDiff/diff` 与 `worktree.list/diff/fileDiff` 属只读白名单；`worktree.apply/discard` 属「允许下发任务」；`git.stage/unstage/discard/commit/push/prCreate` 不在任何白名单 → 远端当前一律拒绝「远程操作未开放该能力」；`git.*` 与 `worktree.list` 走 `repository(cwd)` 校验（含 `repoRootOf` 二次校验）。 |
| 并发互斥 | `packages/agent-daemon/src/sandbox/file-locks.ts` | 仅进程内按 key 的 Promise 串行锁，注释明确只覆盖 daemon 文件工具写入，**不覆盖 git 进程**。 |
| 契约类型 | `packages/protocol-sdk/src/git.ts`、`packages/protocol-sdk/src/settings.ts` | `GitStatusResult` 已含 upstream/ahead/behind/headSha/unborn；`settings.git = { branchTemplate, mergeStrategy }`，`worktrees = { root, keep, autoCleanup }`。 |

**现状结论**：基础零件齐全（发现、状态、暂存、提交、推送、工作树事务、指纹校验、幂等回执、远端策略），缺的是「跨工作树统一视图 / 仓库身份 / 合并动作 / 审批绑定 / 跨工具来源标注 / 持久化操作记录」。方案以**组合与扩展**为主，不重写现有事务。

---

## 2. 目标、非目标与设计约束

目标（对应 PRD 核心规则 G1–G4）：
1. 统一仓库标识 + 工作树注册发现，覆盖 Orica 任务工作树、外部编辑器工作树、手动工作树、以及已删目录但分支仍在的「无工作树分支」。
2. 五类事实（已提交 / 未提交 / 未跟踪 / 未推送 / 冲突）与已合并、可访问性、隔离态分别计算、分别展示。
3. 提交、合并、推送是三个独立动作、三次独立审批，审批绑定对象指纹；任何自然语言指令只落到确认卡列出的对象。
4. 所有写操作逐对象回执，结果不确定时不重放，可核对后恢复。

约束：
- 所有 Git 调用继续走 `execFileSync` 参数数组，禁止 shell 拼接；禁止 `--force`、`reset --hard`、`clean`。
- 不改动 `createWorktree` / `applyWorktreeToWorkspace` / `worktree.apply` 的既有语义与幂等表；新能力以新模块 + 新 RPC 叠加。
- 远端策略默认拒绝新增写方法，新增能力必须显式加白名单并挂独立开关。
- 不改动 `project.add/remove`、`extraRoots` 规则与隔离沙箱写入边界。

---

## 3. 总体架构

```
┌────────────────────────── 前端（apps/desktop / 移动端只读与审批）──────────────────────────┐
│  协同面板（状态视图）  确认卡（提交/合并/推送）  审批页  异常提示                            │
└───────────────────────────────▲────────────────────────────────────────────────────────────┘
                                │ RPC: collab.*（新增）
┌───────────────────────────────┴────────────────────────────────────────────────────────────┐
│ transport/rpc/git-collab.ts（新）  ← 参数校验 / 远端策略 / 审批门禁 / 广播 collab.changed   │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ system/git-collaboration/（新领域层，全部同步或可取消）                                     │
│  ├── repository-registry.ts   仓库身份（repoId）与登记                                      │
│  ├── worktree-discovery.ts    工作树发现 + 来源标注 + 可访问性                              │
│  ├── branch-inventory.ts      分支清单、上游、领先/落后、已合并判定、受保护分支              │
│  ├── status-aggregator.ts     每工作树五类事实聚合 + 局部失败隔离                           │
│  ├── intent-plan.ts           意图→操作计划（对象清单+指纹），即确认卡数据模型              │
│  ├── operation-journal.ts     git_operations 持久化 + 状态机 + 幂等键                       │
│  ├── commit-executor.ts       逐工作树调用现有 gitCommit/commitWorktreeChanges               │
│  ├── merge-executor.ts        本地受控合并（merge-tree 预检 → merge --no-ff 或 --no-commit） │
│  ├── push-executor.ts         推送（复用 gitPush，禁 force，结果待核实）                     │
│  ├── approval-binding.ts      审批对象指纹绑定与失效                                          │
│  └── lock.ts                  仓库级/工作树级互斥（复用 withFileLock + 跨进程 git 锁判定）   │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│ 复用现有：git/integration.ts  sandbox/git-worktree.ts  sandbox/worktree-transaction.ts      │
│           system/worktree-delivery.ts  system/remote-policy.ts  db/sqlite（新表迁移）        │
└────────────────────────────────────────────────────────────────────────────────────────────┘
```

部署形态不变：单 daemon 进程内新增模块；所有状态落在 daemon SQLite 与 Git 自身元数据；无跨设备写能力（跨设备仅只读状态汇总，P2）。

---

## 4. 关键设计

### 4.1 仓库身份识别（`repository-registry.ts`）

- **repoId 计算**：`git rev-parse --path-format=absolute --git-common-dir` 得到公共 Git 目录（主工作树与所有链接工作树共享同一 `--git-common-dir`），再 `fs.realpathSync.native` 规范化，`repoId = "repo_" + sha256(realCommonDir).slice(0,16)`。理由：`--show-toplevel` 对链接工作树返回的是该工作树自己的根，无法作为共享身份；`--git-common-dir` 是 Git 官方用于关联 worktree 的稳定锚点，现有 `createWorktree` 已在用。
- **登记表 `git_repositories`**（新表）：`repo_id PK, common_dir UNIQUE, primary_worktree, created_at, last_seen_at`。首次发现时惰性登记；`common_dir` 不存在（仓库被移动/删除）时保留记录并标 `unavailable`。
- **边界**：`fs.realpathSync.native` 后做 `path.relative` 包含判定，拒绝符号链接逃逸出仓库父目录的目录（PRD 边界表）；`requireRepo` 仍以 `--show-toplevel` 校验目标路径在仓库内，防止把仓库外目录当工作树写入。
- **不同克隆 = 不同仓库**：`--git-common-dir` 不同即不同 repoId，不做合并（符合 PRD「同一仓库被三个工具分别克隆」规则）。
- 复用现有 `isGitRepo / repoRootOf`，不新增 git 调用方式。

### 4.2 Worktree 注册发现（`worktree-discovery.ts`）

数据来源三路合并，以 `realpath` 为键：
1. `git worktree list --porcelain`（扩展现有 `listWorktrees` 为解析完整字段：`HEAD`、`branch`、`detached`、`bare`、`locked`、`prunable`；现有调用点不变，新增 `listWorktreesDetailed`）。
2. `daemonDb.listTaskWorktrees()`（任务归属、`worktreeState`、`status`）。
3. `git_repositories` 中登记但当前 `git worktree list` 未出现的路径 → 标 `missing`（外部工具删了目录）保留为历史记录。

来源判定（`source` 字段）：
- 路径位于 `worktreeRootOf(repoRoot)` 下且命中任务记录 → `orica_task`；
- 路径位于 `worktreeRootOf` 下但无任务记录（任务已归档/清理）→ `orica_orphan`；
- 其余路径（含 `.git/worktrees/*/gitdir` 指向的任意目录，如 `../repo-codex`）→ `external`；
- 无工作树但本地分支存在 → 分支清单里的 `worktrees: []`（PRD「无工作树分支」）。

可访问性：对每个路径 `fs.statSync` + `fs.accessSync(R_OK)` + `realpath` 校验是否为同一 `commonDir`；失败记 `accessible:false` 与原因（`missing` / `permission` / `not_a_worktree`），不抛错，不阻塞其他工作树。

隔离仓库判定：`git_common_dir` 不在本机任何已登记项目路径之下、或位于临时目录（`os.tmpdir()`）/容器挂载点（可配置前缀列表）→ `isolated: true`，只读展示，写操作直接拒绝。判定规则配置化，默认只识别 `os.tmpdir()` 前缀与「未被 `project.add` 登记且不在其子树下」两种情况（保守，宁可标不可写也不误写）。

### 4.3 任务与分支映射（`branch-inventory.ts`）

- 分支清单：`git for-each-ref --format='%(refname:short)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)' refs/heads`（单次调用）；对每个分支：
  - `ahead/behind`：`rev-list --left-right --count <upstream>...<branch>`；无 upstream 时 `upstream: null, ahead: null`（对应 AC-03「未设上游」，不显示为 0）；
  - 工作树占用：来自 4.2；
  - 关联任务：`tasks.branch_name` 精确匹配（`tasks` 已有 `branch_name` 列），或分支名匹配 `settings.git.branchTemplate` 渲染结果；
  - 受保护：默认 `main` / `master` + 新设置 `git.protectedBranches: string[]`（PRD Q4，默认空数组）。
- **已合并判定**：对目标分支 `T` 与源分支 `S`：`git merge-base --is-ancestor S T` → `merged: true`（无新改动可合并）；或 `git rev-list --count T..S === 0`。仅在合并预检时计算，不在列表刷新时对 N×M 分支全算（性能取舍，见 §7）。
- 任务分支映射只读，不新增表；`tasks.branch_name/worktree_path/base_ref` 为权威。

### 4.4 五类事实聚合（`status-aggregator.ts`）

对每个可访问工作树调用现有 `gitStatus(path)`（单次 `status --porcelain=v1 -z` + `rev-list`）并派生：
- `committed`: 有 `baseRef`（任务）时 `git rev-list --count baseRef..HEAD`；外部工作树无基准 → `committed: null`（不猜）。
- `unstaged/staged/untracked/conflict`：直接由 `files[].staged/unstaged/untracked/conflict` 计数，未跟踪不计入未提交（AC-02）。
- `unpushed`: `ahead`（无 upstream 时为 `null`，前端显示「未设上游」）。
- `merged` 不在此处算。

性能与局部失败隔离：逐工作树 `try/catch`，单个失败写 `{accessible:false, reason}` 并保留上一次成功快照（`git_worktree_snapshots` 表或内存 LRU + `checkedAt`），整体返回 `checkedAt` 与 `stale: true` 标记；超过 20 个工作树时分批（每批 5 个，批间 `setImmediate`），刷新接口带 `refreshToken` 可取消（PRD 风险项）。

### 4.5 意图→操作计划与确认卡（`intent-plan.ts`）

- 自然语言解析（由现有模型/路由层完成）只输出结构化意图 `{action: "status"|"commit"|"merge"|"push"|"discard"|"sync", targets?, message?, includeUntracked?, alsoPush?, sourceBranch?, targetBranch?, remote?}`；**解析结果不直接执行**。
- `planOperation(intent)` 生成 `GitOperationPlan`：
  - `targets[]`：每个对象 `{repoId, worktreePath, branch, kind, headSha, baseRef?, files: [{path, group: modified|untracked|conflict, selected}], fingerprint}`；
  - `fingerprint = sha256(JSON.stringify({repoId, worktreePath, branch, headSha, indexDigest, files}))`（复用 `applicationTarget` 的 `ls-files --stage` 摘要思路）；
  - `excludes[]`：明确列出「不会处理」的其他工作树/分支（PRD 6.3）；
  - `conflicts` 预检结论（仅合并）；`effects`（是否离机/是否产生提交/是否可撤销）。
- 默认选择：已跟踪改动默认勾选，未跟踪默认不选，推送/合并默认不勾选（PRD Q1）；歧义（未指定仓库、分支不存在/重名/不可访问）返回 `needsClarification` + 候选项，不执行。
- 计划不落库持久化内容（含路径与 diff 摘要），仅在审批记录里存 `fingerprint` 与对象标识；执行前重算指纹比对（见 4.8）。

### 4.6 统一提交（`commit-executor.ts`）

- 每个选中工作树独立执行、独立结果（G4，AC 批量部分失败互不影响）：
  - **任务工作树（`source=orica_task` 且 `worktreeState=active`、非运行中）**：复用 `commitWorktreeChanges(info, message)`（含隔离快照与 `Ocira-Operation` 复核）；但注意：PRD 要求「未跟踪默认不勾选」「用户可逐项选文件」，而 `commitWorktreeChanges` 固定暂存全部非忽略改动 → 当用户取消勾选某些文件时，走 `gitStage(worktreePath, {paths})` + `gitCommit(worktreePath, message, {all:false})`，并**不**走任务事务（任务事务仅用于任务结算自动提交）；需在回执里标明 `via: "manual"` 与任务自动提交区分。
  - **外部工作树 / 主工作树**：`gitStage(worktreePath, {paths})` → 校验 `git diff --cached --name-only` 与计划一致 → `gitCommit(worktreePath, message, {all:false})`。`gitCommit` 当前固定带 `--no-verify`；PRD 边界表要求「提交钩子失败要保留暂存区并报失败」→ 手动提交路径需新增 `gitCommit(cwd, message, {all, noVerify})` 参数，手动提交传 `noVerify:false`（保留钩子），任务自动提交维持 `--no-verify`。**这是对现有函数的最小签名扩展，默认值不变以保兼容。**
  - 身份缺失：先 `git config --get user.name/user.email`，缺失则该项直接失败并返回 `IDENTITY_MISSING`，不代填（`commitWorktreeChanges` 的 `Ocira` 兜底只保留在任务自动提交路径）。
  - 冲突态工作树：计划阶段即排除，不可提交。
- 结果：`{taskId?, worktreePath, branch, status: "committed"|"failed"|"skipped"|"uncertain", sha?, error?}`；提交成功广播 `git.changed`（复用现有事件），不推送。

### 4.7 受控本地合并（`merge-executor.ts`）

- **仅同仓库、同 repoId 的本地分支**；跨克隆/跨仓库直接拒绝（PRD 8.3-5）。
- 前置预检（只读，不改任何状态）：
  1. 源分支存在且非当前目标分支；`merge-base --is-ancestor S T` 为真 → 返回 `noop: "已合并"`（AC-04，不产生空合并）；
  2. 目标工作树（或目标分支已检出的工作树）必须存在且 `gitStatus` 干净且无 `MERGE_HEAD`；否则 `BLOCKED_DIRTY`（PRD Q5：不自动暂存）；
  3. 预检冲突：`git merge-tree --write-tree T S`（现有 `applyWorktreeToWorkspace` 已用同一命令），非零退出即列冲突文件（解析 `CONFLICT (content): Merge conflict in <path>` 或 `merge-tree --name-only` 输出）→ 返回 `wouldConflict`，不执行。
- 执行（用户在确认卡二次确认后）：
  - 在目标工作树内 `git merge --no-ff --no-commit <sourceSha>`？—— 不：PRD 8.3-3 要求「成功后展示新合并提交」。采用：目标工作树干净且预检无冲突 → `git merge --no-ff -m "<message>" <sourceSha>`（`--no-edit` 不需要）；若执行中仍出现冲突（预检与执行间源/目标变化），立刻 `git merge --abort` 恢复原状并返回 `CONFLICT_ABORTED` + 冲突文件清单，不留冲突态（PRD 要求「有冲突则停止并报告，不自动解决」，且风险项要求提供放弃恢复路径——由执行器内 `--abort` 保证）。
  - **受保护目标分支**（`protectedBranches` 命中）→ 计划标 `requiresSecondConfirm: true`，需额外 `confirmToken`。
  - **不推送**，不自动创建 PR。
- 目标分支无工作树（如只存在于 refs 的 `release`）：不支持直接对分支合并（需要 checkout），返回 `NO_TARGET_WORKTREE`，提示先在工作树检出。这是相对 PRD Q2（推送可无工作树）的刻意差异：合并必须落在一个干净工作树里，否则要引入临时工作树，成本高且易残留。

### 4.8 远程推送（`push-executor.ts`）

- 复用 `gitPush(repoRoot, {remote, branch, setUpstream})`；新增前置校验：分支存在、`remote` 存在（`git remote` 校验，不默认盲推 `origin` 若不存在）、受保护分支/新建远端分支标 `requiresSecondConfirm`；永远不传 force。
- 推送前记录 `beforeRemoteSha`（`git ls-remote <remote> refs/heads/<branch>`，可失败）与 `localSha`；推送结果分三类：成功（回执 `pushed`）、明确失败（远端 stderr 首行脱敏后入回执，`NOT_FAST_FORWARD` / `NO_PERMISSION` / `NETWORK` 归类）、**不确定**（超时/进程被杀/网络断）→ 标 `uncertain`，不重试；恢复时（daemon 重启或用户点「核对」）重跑 `ls-remote` 比对 `localSha`：相等则补记成功，否则保持 `uncertain` 等用户决定（PRD 7.3 结果不确定）。

### 4.9 审批绑定与权限边界（`approval-binding.ts` + `remote-policy.ts`）

- 新 RPC 写方法全部**默认不在远端白名单**：`git.commitPlan / git.mergePlan / git.pushPlan`（只读、生成计划）与 `git.commitExecute / git.mergeExecute / git.pushExecute`（写）。只读的 `collab.status / collab.worktrees / collab.branches` 加入 `READ_ONLY_METHODS` 并走 `repository(cwd)` 校验；写方法新增开关 `remote.allowGitWrite`（默认 false），仅当开启且 `allowDispatch` 也开启时远端才可调用，且每次执行仍要求 `approvalId`（PRD 第 9 节）。
- 审批对象指纹：`execute` 请求必须携带 `planFingerprint` 与 `approvalId`；`approval-binding` 重新计算当前目标指纹，若与计划不一致 → 审批失效返回 `PLAN_STALE`，不执行任何操作（PRD 8.6）。
- 本机用户：现有本机连接视为本机登录用户；`discard` 仅本机可用（PRD Q3），远端 `git.discard` 继续被拒（现状已拒绝，保持不变）。
- 群内 Bot 发起：沿用现有 `approvals` 表与 `approval.resolve` 机制（`db/approvals.ts`、`remote-policy.ts` 的 `APPROVAL_METHODS`）；`git.*Execute` 若 `params.botId` 存在则强制要求已解析的 `approvalId`（无审批直接拒绝）。**待核对**：现有 `approvals` 记录结构是否支持绑定任意 payload 指纹，若只支持命令审批，需在 `git_operations` 表存审批关联而非改 `approvals` 表结构（见 §5）。

### 4.10 并发互斥（`lock.ts`）

- 复用 `withFileLock(key, fn)`（进程内 Promise 串行锁），键：`git:<repoId>`（仓库级，覆盖 merge/push 与 git 元数据变更）、`git-wt:<realWorktreePath>`（工作树级，覆盖 stage/commit/discard）。
- 锁粒度取舍：不把整仓库 commit 串行化（不同工作树索引独立，可并行）；但 `merge`（改 refs 与目标工作树）、`push`（改 refs/remotes）、`worktree add/remove/prune` 必须持有仓库级锁。
- 跨进程互斥（外部编辑器同时操作）：依赖 Git 自身 `index.lock` / `refs/...lock`；`worktree-transaction.ts` 的 `isGitLockError` 重试仅 1 次，协同层遇到锁错误返回 `GIT_LOCKED` 并提示稍后重试，**不**做长时间等待（避免占用 daemon 主循环）。
- 现状风险记录：`withFileLock` 仅进程内有效，多 daemon 实例或外部 git 进程不互斥；本方案不引入文件系统锁，接受该限制并在回执中明确报错来源（PRD 非目标：不接管其他工具）。

### 4.11 状态持久化（新表，`db/schema/git-collab.ts`）

```
git_repositories(repo_id PK, common_dir UNIQUE, primary_worktree, created_at, last_seen_at)
git_worktree_registry(repo_id, worktree_path, source, first_seen_at, last_seen_at,
                      last_known_branch, last_known_state_json, PRIMARY KEY(repo_id, worktree_path))
git_operations(id PK, repo_id, action CHECK IN ('commit','merge','push','discard'),
               plan_fingerprint, request_json, state CHECK IN
               ('planned','approved','executing','done','failed','uncertain','aborted'),
               approval_id, result_json, created_at, updated_at, finished_at)
git_operation_targets(operation_id, target_key, worktree_path, branch, before_sha,
                      after_sha, status, error_code, error_message, PRIMARY KEY(operation_id, target_key))
```

- 迁移方式：与现有 `migrateTask*` 同模式，在 `db/sqlite.ts` 启动迁移序列追加 `migrateGitCollab(db)`，全部 `CREATE TABLE IF NOT EXISTS`，幂等、可回滚（表新增，不删改旧表）。
- `git_operations` 状态机：`planned → approved → executing → done|failed|uncertain|aborted`；`uncertain` 只由超时/中断进入，只能由「核对」动作转 `done` 或人工转 `failed`，不自动重试（与 `worktree_applications` 的 `prepareApplicationRecovery` 原则一致）。
- 幂等键：`operation_id` 由 `sha256(plan_fingerprint + action + target_keys)` 派生；重复 `execute` 同一 operation 直接返回已有回执。

### 4.12 异常恢复

| 失败模式 | 检测 | 恢复路径 |
| --- | --- | --- |
| 合并中进程崩溃/daemon 重启 | 启动时扫描 `git_operations.state='executing'` 或工作树存在 `MERGE_HEAD` | 标 `uncertain`；仅当 `MERGE_HEAD` 存在且 `git_operations` 无已提交回执 → 提示用户在编辑器处理，不自动 `--abort`（避免破坏用户手工解决的冲突）；提供显式「放弃本次合并」动作执行 `git merge --abort`（PRD 风险项）。 |
| 推送中断 | `push-executor` 超时或进程异常 | `uncertain`，核对 `ls-remote` 与 `localSha`，不重放（同 4.8）。 |
| 工作树被外部删除 | `git worktree list` 不再列出 / `stat` 失败 | 标 `missing`，写操作拒绝，提供 `worktree prune` 显式入口（复用现有 `worktree.prune` 只清任务工作树；协同层只登记不删除外部目录）。 |
| 目录存在但 `commonDir` 不符（符号链接/被替换） | realpath 比对失败 | 标 `not_a_worktree`，不纳入写目标。 |
| 审批后对象变化 | 执行前重算指纹不一致 | `PLAN_STALE`，审批作废，需重新生成计划。 |
| 提交钩子失败 | `gitCommit(noVerify:false)` 抛错 | 该项 `failed`，暂存区保留（不回滚已 stage 文件），其他目标继续；回执附 stderr 首行。 |
| 状态刷新超时/不可读 | 单工作树 `gitStatus` 抛错 | 保留上次快照 + `stale/checkedAt`，不影响其他工作树。 |

### 4.13 外部编辑器兼容

- 不要求外部编辑器做任何事：工作树由 `git worktree add` 或编辑器自身创建，均出现在 `git worktree list` 中，按 4.2 自动发现并标 `external`。
- 外部工作树的提交走 4.6 手动路径（`noVerify:false`，保留外部仓库钩子与配置，不注入 `Ocira` 身份）。
- 不写入外部工作树的 `.gitignore`、不改其配置、不自动 `fetch/pull`（PRD 非目标）。
- 对 `worktreeRootOf` 之外的工作树，`pruneWorktrees` 现有逻辑天然不会触碰（只过滤 `realRoot + path.sep` 前缀）；协同层「移除登记」只删 `git_worktree_registry` 记录，不执行 `worktree remove`/`branch -D`。

---

## 5. RPC 契约增量（`protocol-sdk/src/git-collab.ts` 新 + `rpc.ts` 方法清单）

| 方法 | 类型 | 说明 |
| --- | --- | --- |
| `collab.status {cwd, refreshToken?}` | 读 | 返回 `{repo, worktrees[], branches[], checkedAt, truncated}`；`worktrees[]` 含 `source/accessible/isolated/taskId/branch/counts:{staged,unstaged,untracked,conflict,committed,unpushed}/upstream/ahead/behind/merged?` |
| `collab.worktrees {cwd}` | 读 | 仅工作树注册发现（轻量，面板首屏） |
| `collab.branches {cwd}` | 读 | 分支清单、上游、占用、受保护 |
| `collab.plan {action, ...}` | 读 | 生成 `GitOperationPlan`（确认卡数据）；歧义返回 `needsClarification` |
| `git.commitExecute {planFingerprint, targets[], message, approvalId?}` | 写 | 逐项提交，返回逐项回执 |
| `git.mergePlan {cwd, sourceBranch, targetBranch}` / `git.mergeExecute {planFingerprint, approvalId?, confirmToken?}` | 读/写 | 预检 + 执行 |
| `git.pushPlan {cwd, branch, remote?, setUpstream?}` / `git.pushExecute {planFingerprint, approvalId?, confirmToken?}` | 读/写 | 预检 + 执行 |
| `collab.operation {operationId}` | 读 | 查询操作与逐项回执 |
| `collab.reconcile {operationId}` | 写（仅核对，不改 git） | `uncertain` 操作的结果核对与状态落定 |

命名取舍：读/计划用 `collab.*` 新命名空间；执行沿用 `git.*` 前缀（与现有 `git.commit/push` 一致，便于前端权限判定按 `git.` 分组）。旧 `git.commit/push/stage/...` 保留不动（现有桌面端调用），在迁移阶段逐步由新流程替代（见 §6）。

---

## 6. 模块职责与源码接入位置

| 新文件 | 职责 | 接入点 |
| --- | --- | --- |
| `packages/protocol-sdk/src/git-collab.ts` | 契约类型与 zod schema（`GitOperationPlan`、`CollabStatusResult`、回执类型） | `protocol-sdk/src/index.ts` 导出；`rpc.ts` 方法清单加入 `collab.*`、`git.commitExecute/mergePlan/mergeExecute/pushPlan/pushExecute` |
| `packages/agent-daemon/src/db/schema/git-collab.ts` | 建表 DDL + `migrateGitCollab(db)` | `db/sqlite.ts` 迁移序列调用（与 `migrateTaskExecution` 等并列） |
| `packages/agent-daemon/src/system/git-collaboration/repository-registry.ts` | repoId 计算、登记、隔离判定 | 调用 `sandbox/git-worktree.ts` 的 `repoRootOf/isGitRepo` |
| `.../worktree-discovery.ts` | 详细工作树发现与来源/可访问性 | `sandbox/git-worktree.ts` 新增 `listWorktreesDetailed`（保留 `listWorktrees` 签名委托给它）；`db/sqlite.ts` 的 `listTaskWorktrees` 复用 |
| `.../branch-inventory.ts` | 分支/上游/已合并/受保护 | 新设置 `git.protectedBranches`（`protocol-sdk/src/settings.ts`） |
| `.../status-aggregator.ts` | 五类事实聚合、快照、局部失败 | `git/integration.ts` 的 `gitStatus` |
| `.../intent-plan.ts` | 计划生成、指纹、歧义 | `git-collab.ts` schema |
| `.../commit-executor.ts` | 逐项提交 | `git/integration.ts` 的 `gitStage/gitCommit`（`gitCommit` 增可选 `noVerify`）；任务工作树可复用 `commitWorktreeChanges` |
| `.../merge-executor.ts` | 本地受控合并 | `sandbox/git-worktree.ts` 的 `applicationTarget` 思路；`git merge-tree` |
| `.../push-executor.ts` | 推送与不确定判定 | `git/integration.ts` 的 `gitPush` |
| `.../approval-binding.ts` | 指纹比对、审批门禁 | `system/remote-policy.ts`、`db/approvals.ts`（待核对字段） |
| `.../lock.ts` | 仓库/工作树锁 | `sandbox/file-locks.ts` 的 `withFileLock` |
| `.../operation-journal.ts` | 操作状态机与回执 | 新表 |
| `packages/agent-daemon/src/transport/rpc/git-collab.ts` | RPC 路由 | 在 daemon 路由注册处加入（与 `GitRpc` 并列）；广播 `git.changed` / 新 `collab.changed` |
| `packages/agent-daemon/src/system/remote-policy.ts` | 只读白名单 + `allowGitWrite` 开关 + `repository(cwd)` 校验 | 修改 `READ_ONLY_METHODS`、新增开关判断分支 |

前端接入点（供设计与前端对接，本方案不改代码）：`apps/desktop/src/components/changes/`（已有变更面板）、`apps/desktop/src/components/settings/sections/GitSection.tsx`（新增受保护分支配置）、`WorktreesSection.tsx`（复用 `worktree.list`）。

---

## 7. 权衡与备选方案

| 决策 | 推荐 | 备选 | 理由 / 代价 |
| --- | --- | --- | --- |
| 仓库身份 | `--git-common-dir` realpath 哈希 | 主工作树路径 / origin URL | common-dir 对所有 worktree 共享且本机唯一；origin URL 可能缺失或相同（fork）；主工作树路径会因移动失效。代价：需一次 `rev-parse`。 |
| 合并执行位置 | 目标分支所在工作树内 `git merge --no-ff`，预检 `merge-tree`，冲突即 `--abort` | 临时工作树合并后快进（类似 `rebase` 策略） | 不新增临时工作树、不残留目录；代价：要求目标分支已有干净工作树（无则拒绝）。 |
| 手动提交与任务事务 | 手动提交走 `gitStage + gitCommit(noVerify:false)`，任务自动提交保持 `commitWorktreeChanges` | 全部走三阶段事务 | 三阶段事务固定暂存全部改动，无法满足「逐文件勾选」；保留任务事务不破坏现有结算与 `Ocira-Operation` 凭据。 |
| 并发锁 | 进程内 `withFileLock` + 依赖 git 原生锁 | 文件系统锁 / 跨进程锁文件 | 不引入新基础设施；代价：多 daemon 实例不互斥，靠 git 自身报错兜底。 |
| 状态刷新 | 全量刷新 + 逐工作树容错 + 分片 | 文件监听（fs.watch）增量 | 无新依赖、行为确定；代价：大仓库刷新慢，靠 `truncated`/`checkedAt` 与分片缓解。 |
| 审批实现 | 新 `git_operations.approval_id` 关联，复用现有 `approvals` 解析 | 新建独立审批表 | 复用现有 `approval.resolve` 与远端策略；待核对 `approvals` 是否可承载指纹字段。 |
| 推送远端校验 | 推送前 `git remote` + `ls-remote` | 直接推 | 可判定「不确定」与「远端已有」；代价：多一次网络调用，可超时降级为不校验。 |

---

## 8. 分阶段实施与验收

**阶段 0（地基，可独立合入）**
- 新增 `git-collab.ts` 契约、`db/schema/git-collab.ts` 迁移、`listWorktreesDetailed`、`gitCommit` 可选 `noVerify`。
- 验收：现有 `worktree.*`、`git.*` 行为不变（现有测试 `git-worktree-settlement.test.ts`、`worktree-cleanup.test.ts`、`settlement.test.ts`、`remote-scope.test.ts` 通过）；新表可重复迁移。

**阶段 1（P0 只读 + 统一提交）**
- `repository-registry / worktree-discovery / branch-inventory / status-aggregator / intent-plan / commit-executor / operation-journal / lock` + `collab.status/worktrees/branches/plan` + `git.commitExecute`。
- 验收：PRD AC-01～AC-04（发现、计数、未设上游、已合并不出现合并按钮的数据基础）；AC 统一提交部分（逐项回执、未跟踪默认不选、钩子失败保留暂存区、不自动推送）；远端策略测试新增：`collab.status` 只读放行、`git.commitExecute` 远端拒绝。

**阶段 2（P0 合并 + 推送 + 审批）**
- `merge-executor / push-executor / approval-binding` + `git.mergePlan/mergeExecute/pushPlan/pushExecute` + `remote.allowGitWrite`。
- 验收：PRD 8.3 / 8.4 流程与 AC 合并/推送/审批组；冲突预检阻断、执行期冲突 `--abort` 恢复；`PLAN_STALE`；`uncertain` 不重放；受保护分支二次确认；永不 force。

**阶段 3（P1）**
- 远端设备 Git 写开关、丢弃强确认（仅本机）、外部工作树来源标注与任务关联细化、批量部分失败恢复 UI 数据、同步远端（fetch/pull）作为独立动作。
- 验收：PRD P1 条目与 AC 权限隔离组。

**阶段 4（P2）**
- 忽略规则写入、PR 草稿建议、跨设备只读状态汇总、操作历史视图。
- 验收：PRD P2 条目。

---

## 9. 风险与回滚

| 风险 | 缓解 | 回滚路径 |
| --- | --- | --- |
| 新表迁移失败 | `CREATE TABLE IF NOT EXISTS` 幂等；迁移在事务中执行 | 删除新表定义即回到现状，旧表未改动 |
| 手动提交 `noVerify:false` 触发外部钩子副作用（如 pre-commit 自动格式化） | 确认卡展示钩子存在（读取 `.git/hooks` 非样本文件），失败只影响该项 | 将该路径改回 `noVerify:true` 即恢复旧行为 |
| 合并 `--abort` 误伤用户手工冲突 | 仅对 `git_operations` 记录为本次执行创建的 `MERGE_HEAD` 才提供「放弃本次合并」，且需显式确认 | 去掉该动作入口，保留人工在编辑器处理 |
| 状态刷新拖慢 daemon（同步 `execFileSync`） | 分片 + 上限 5000 文件（现有 `MAX_STATUS_FILES`）+ `truncated` | 关闭协同面板刷新入口即可 |
| 远端写开关被误开 | 默认 false；开启需本机设置；每次执行仍需 `approvalId` + 指纹 | 关闭 `allowGitWrite` 即回到现状（远端仅只读） |
| `approvals` 无法承载指纹 | 不改 `approvals` 表，指纹与审批关联存在 `git_operations` | 独立审批表（备选方案） |

---

## 10. 待核对 / 开放问题（对应 PRD Q1–Q7）

- **待核对**：`packages/agent-daemon/src/db/approvals.ts` 的记录结构是否能关联任意操作指纹（本方案假设以 `git_operations.approval_id` 外键式关联即可，不修改 `approvals` 表）。
- **待核对**：daemon 路由注册处（`transport/rpc/registry.ts` / runtime）新增 `GitCollabRpc` 的具体挂载点。
- **待核对**：`worktrees.root` 配置下外部编辑器把工作树建在仓库外任意路径时的隔离判定前缀配置（本方案默认 `os.tmpdir()` + 未登记项目子树）。
- Q1 默认选择、Q2 推送允许无工作树、Q3 远端禁丢弃、Q4 受保护分支默认 `main/master` + 配置项、Q5 目标脏即阻断、Q6 外部工作树可代提交需强确认：均按 PRD 建议默认落入本方案（Q2 在合并路径上刻意收紧：合并要求目标分支有工作树）。
- Q7 操作历史保留范围：一期保留 `git_operations` 与逐项回执及时间，不设自动清理；导出留 P2。

ARCH_STATUS: READY
