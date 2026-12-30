# RFC-001 跨编辑器 Git 协同管理 · 技术契约与实施规范

- 状态：可执行（待总控派发实现）
- 输入：`docs/git-collaboration-prd.md`（PRD）、`docs/git-collaboration-architecture.md`（ARCH）、`design/git-collaboration-ux.md`（UX）
- 范围：把 PRD 的 G1–G4 与 UX 的确认卡/状态矩阵落成**可实现的协议契约、状态机、存储、文件归属和并行开发边界**。不引入新进程、消息队列、云端依赖。
- 命名统一：`settings.git.protectedBranches: string[]`（默认 `["main","master"]`）；`settings.remote.allowGitWrite: boolean`（默认 `false`，对应 UX 文案「允许远程 Git 写操作」）。两字段均为新增、带默认值，旧配置无需迁移。
- 依据的现有源码事实：`transport/rpc/git.ts`（`GitRpc.routes`）、`transport/runtime/daemon-runtime.ts:151`（路由挂载点，紧随 `new GitRpc(this).routes`）、`system/remote-policy.ts`（`READ_ONLY_METHODS / DISPATCH_METHODS / APPROVAL_METHODS`，`git.*` 走 `repository(cwd)`）、`db/approvals.ts` 与 `db/schema/execution.ts`（`approvals.payload` 为 JSON，可承载指纹）、`git/integration.ts`（`gitStatus / gitStage / gitDiscard / gitCommit(cwd,msg,{all}) / gitPush(cwd,{remote,branch,setUpstream})`，`gitCommit` 固定 `--no-verify`，`gitPush` 无 force）、`sandbox/worktree-transaction.ts`（任务事务与 `isGitLockError`）、`system/worktree-delivery.ts`（`applicationTarget` 指纹与 `merge-tree --write-tree` 先例）、`sandbox/file-locks.ts`（进程内 `withFileLock`）、`protocol-sdk/src/git.ts` 与 `settings.ts`。

---

## 1. 结论摘要

1. **仓库身份**：`repoId = "repo_" + sha256(realpath(git rev-parse --path-format=absolute --git-common-dir)).slice(0,16)`。所有工作树共享同一 `common_dir` 即同一仓库；不同克隆即不同仓库，不互相合并。
2. **三个动作、三套 RPC、三次独立审批**：`commit / merge / push` 各自 `Plan`（只读）→ `Execute`（写）；执行请求必须带 `planFingerprint`，可选带 `approvalId` / `confirmToken`。执行前重算指纹，不一致返回 `PLAN_STALE`，审批作废。
3. **计划即契约**：`collab.plan` 产出 `GitOperationPlan`（UX 确认卡 8 项的数据源）；`Execute` 只执行计划内逐项列出的对象，不接收「新目标」。
4. **幂等与不重放**：`git_operations` 记录 `planned → approved → executing → done|failed|uncertain|aborted`；`uncertain` 只能经 `collab.reconcile` 核对落定，不自动重试；相同 `operationId` 重复执行返回已有回执。
5. **禁止项写成硬约束**（代码层拒绝，非仅 UI）：永不 `--force`/`-f`/`+refspec`；永不静默 `reset --hard`/`checkout --`/`clean`；永不未经确认 `worktree remove`、`branch -D`；永不自动解决/覆盖冲突；目标工作树脏则合并直接阻断。
6. **远端默认全拒**：新增写方法不在任何白名单；只有 `allowGitWrite && allowDispatch` 同时开启且每次携带有效 `approvalId` 才放行；`discard` 永不对远端开放。

---

## 2. 协议类型（`packages/protocol-sdk/src/git-collab.ts` 新增）

所有 schema 用 zod（与 `settings.ts` 同风格），从 `protocol-sdk/src/index.ts` 导出；RPC 方法清单同步登记到 `protocol-sdk/src/rpc.ts`（若该处有集中方法表，与现有 `git.*` 同列）。

```ts
export type GitAction = "commit" | "merge" | "push" | "discard" | "integrate";
export type WorktreeSource = "primary" | "orica_task" | "orica_orphan" | "external" | "manual";
export type AccessState = "ok" | "missing" | "permission" | "not_a_worktree";
export type OpState = "planned" | "approved" | "executing" | "done" | "failed" | "uncertain" | "aborted";
export type TargetStatus = "done" | "failed" | "skipped" | "uncertain" | "not_run";

export interface GitRepoIdentity {
  repoId: string;            // repo_<16hex>
  commonDir: string;         // realpath 后的 git-common-dir
  primaryWorktree: string;   // realpath 后的主工作树根
  name: string;              // 项目名或目录名（仅展示）
  isolated: boolean;         // true = 只读，写操作一律拒绝
  isolatedReason?: "tmpdir" | "unregistered_root" | "container_prefix";
  protectedBranches: string[];
}

export interface GitWorktreeCounts {
  staged: number;
  unstaged: number;          // 已跟踪、未暂存的改动数
  untracked: number;         // 未跟踪且未被 .gitignore 覆盖（不计入 unstaged）
  conflict: number;          // 未合并路径（UU/AA/DD 等）
  committed: number | null;  // 相对 baseRef 的新提交数；无基准为 null（不猜）
  unpushed: number | null;   // ahead；无 upstream 必须为 null，前端显示「未设上游」
  behind: number | null;
}

export interface GitWorktreeView {
  worktreePath: string;      // realpath
  branch: string | null;     // detached 时 null
  headSha: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  source: WorktreeSource;
  taskId?: string;
  taskTitle?: string;
  baseRef?: string;
  access: AccessState;
  accessReason?: string;
  isolated: boolean;
  upstream: string | null;
  counts: GitWorktreeCounts;
  mergeInProgress: boolean;  // MERGE_HEAD 存在
  busy: boolean;             // 存在本进程执行中的 git_operations 目标
  checkedAt: number;
  stale: boolean;            // 本次刷新失败，沿用上次快照
}

export interface GitBranchView {
  name: string;
  sha: string;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
  worktrees: string[];       // 占用该分支的工作树路径；空 = 无工作树分支
  protected: boolean;
  taskId?: string;
  mergedInto?: Record<string, boolean>; // 仅合并预检时按目标分支填充
}

export interface CollabStatusResult {
  repo: GitRepoIdentity;
  worktrees: GitWorktreeView[];
  branches: GitBranchView[];
  summary: { worktrees: number; branches: number; pendingTracked: number; unpushedBranches: number; conflicts: number; inaccessible: number };
  checkedAt: number;
  truncated: boolean;
}

export interface CollabBranchesResult {
  repoId: string;
  branches: GitBranchView[];
  crossCloneHint?: string;   // 检测到同名独立克隆时的提示（不列其分支为可合并对象）
  checkedAt: number;
}
```

### 2.1 计划模型（确认卡数据源）

```ts
export interface GitPlanFile {
  path: string;                       // 仓库相对路径，必须经 normalizeRepoPath
  group: "modified" | "staged" | "untracked" | "conflict";
  selected: boolean;                  // 默认：modified/staged=true，untracked=false
  additions?: number; deletions?: number; binary?: boolean;
}

export interface GitCommitTargetPlan {
  targetKey: string;                  // sha256(worktreePath + "\0" + branch).slice(0,16)
  worktreePath: string;
  branch: string;
  source: WorktreeSource;
  headSha: string;
  indexDigest: string;                // sha256(git ls-files --stage 输出)
  files: GitPlanFile[];
  fingerprint: string;                // 见 §4.3
  requiresSecondConfirm: boolean;     // source=external 时为 true（PRD Q6）
  blockReason?: GitPlanError;         // 非空则该项不可执行
}

export interface GitMergePlan {
  targetKey: string;
  repoId: string;
  sourceBranch: string; sourceSha: string;
  targetBranch: string; targetSha: string;
  targetWorktreePath: string | null;  // 目标分支无工作树时按 §7.3 处理
  strategy: "merge-no-ff" | "temp-integration-branch";
  commits: Array<{ sha: string; subject: string }>;
  changedFiles: number;
  alreadyMerged: boolean;             // true → blockReason=ALREADY_MERGED
  conflicts: string[];                // merge-tree --write-tree 预检结果
  wouldConflict: boolean;
  targetProtected: boolean;
  targetDirty: boolean;
  requiresSecondConfirm: boolean;     // targetProtected || wouldConflict
  fingerprint: string;
  blockReason?: GitPlanError;
}

export interface GitPushPlan {
  targetKey: string;
  repoId: string;
  remote: string;                     // 显式解析后的远端名，不接受空值默认盲推
  localBranch: string; localSha: string;
  remoteBranch: string;
  remoteExists: boolean;
  createsRemoteBranch: boolean;
  setUpstream: boolean;
  beforeRemoteSha: string | null;     // ls-remote 快照
  commits: Array<{ sha: string; subject: string }>;
  targetProtected: boolean;
  requiresSecondConfirm: boolean;     // targetProtected || createsRemoteBranch
  fingerprint: string;
  blockReason?: GitPlanError;
}

export interface GitDiscardPlan {
  targetKey: string; repoId: string; worktreePath: string; branch: string;
  trackedRestore: string[];           // 已跟踪将被恢复的文件
  untrackedDelete: string[];          // 未跟踪将被永久删除的文件（不递归目录）
  indexDigest: string;
  irreversible: true;
  fingerprint: string;
  blockReason?: GitPlanError;
}

export interface GitOperationPlan {
  planId: string;                     // sha256(action + fingerprint + targets + message/options)
  action: GitAction;
  repo: GitRepoIdentity;
  createdAt: number;
  expiresAt: number;                  // createdAt + 10min；过期执行返回 APPROVAL_EXPIRED
  targets: Array<GitCommitTargetPlan | GitMergePlan | GitPushPlan | GitDiscardPlan>;
  excludes: Array<{ kind: "worktree" | "branch" | "untracked" | "remote"; label: string; reason: string }>;
  message?: string;                   // 提交用
  effects: { touchesWorktree: boolean; createsCommit: boolean; leavesMachine: boolean; reversible: boolean };
  requiresSecondConfirm: boolean;
  needsClarification?: { reason: "multiple_repos" | "ambiguous_scope" | "target_missing" | "target_inaccessible";
                         candidates: Array<{ repoId: string; label: string }> };
}
```

`GitPlanFile` 不得包含 `.gitignore` 覆盖的文件（由 `git status --porcelain=v1 -z` 保证）。

### 2.2 回执模型

```ts
export interface GitOperationError {
  code: GitCollabErrorCode;           // §3
  message: string;                    // 脱敏后的首行；不返回远端凭据/URL 中的用户信息
  detail?: { paths?: string[]; remoteOutput?: string };
}
export interface GitOperationTargetReceipt {
  targetKey: string; worktreePath?: string; branch?: string;
  status: TargetStatus;
  beforeSha?: string; afterSha?: string;
  files?: number; pushedCommits?: number;
  via?: "manual" | "task_transaction" | "temp_integration";
  error?: GitOperationError;
  retryable: boolean;
}
export interface GitOperationReceipt {
  operationId: string | null;         // 计划阶段为 null；execute 产生
  planId: string;
  action: GitAction;
  state: OpState;
  targets: GitOperationTargetReceipt[];
  startedAt: number; finishedAt?: number;
  replayed?: boolean;                 // 幂等命中已有回执时为 true
}
```

---

## 3. RPC 契约（新增 `collab.*` 与 `git.*Plan/Execute`）

### 3.1 方法总表

| 方法 | 类别 | 权限层 | 说明 |
| --- | --- | --- | --- |
| `collab.status` | 读 | 远端只读白名单 + `repository(cwd)` | 统一状态聚合（首屏 + 刷新） |
| `collab.worktrees` | 读 | 同上 | 轻量工作树发现（不含逐树 full status） |
| `collab.branches` | 读 | 同上 | 分支清单、上游、占用、受保护 |
| `collab.plan` | 只读（生成计划） | 同上（不写任何 Git 状态，不落库） | 自然语言意图/UI 入口 → `GitOperationPlan` |
| `collab.operation` | 读 | 同上 | 查询 `git_operations` 与逐项回执 |
| `collab.reconcile` | 写账本、不改 Git | 本机，或远端 `allowGitWrite && allowApprovals` | 仅对 `uncertain` 操作核对并落定 |
| `collab.events`（广播） | 事件 | 仅在线订阅方 | `collab.changed` / `git.operation` |
| `git.commitExecute` | 写 | 本机；远端需 `allowGitWrite && allowDispatch` + `approvalId` | 逐项提交 |
| `git.mergePlan` / `git.mergeExecute` | 读/写 | 同上 | 本地合并 |
| `git.pushPlan` / `git.pushExecute` | 读/写 | 同上 | 推送 |
| `git.discardPlan` / `git.discardExecute` | 读/写 | **仅本机**（远端白名单不含，与现状一致） | 丢弃改动（强确认） |
| `git.approvalCancel` | 写（仅作废） | 本机/远端审批者 | 取消审批并作废关联 operation（`aborted`），无 Git 副作用 |

旧 `git.status / changes / diff / stage / unstage / discard / commit / push / prCreate` **保留不动**（现有桌面端仍调用）；前端新流程不得再直连 `git.commit / git.push / git.discard`。PR 创建沿用 `git.prCreate`（独立确认，不自动触发）。

### 3.2 请求 / 响应

```text
collab.status        req { cwd: string, refreshToken?: string, includeBranches?: boolean (默认 true) }
                     res { ok: true, result: CollabStatusResult } | { ok: false, error: GitOperationError }
collab.worktrees     req { cwd: string }
                     res { ok: true, result: { repo: GitRepoIdentity, worktrees: GitWorktreeView[], checkedAt, truncated } }
collab.branches      req { cwd: string }
                     res { ok: true, result: CollabBranchesResult }
collab.plan          req { cwd?: string, projectPath?: string,
                           intent: { action: "status"|"commit"|"merge"|"push"|"discard",
                                     targets?: Array<{ worktreePath?: string, branch?: string }>,
                                     targetBranches?: string[], includeUntracked?: boolean,
                                     message?: string, sourceBranch?: string, targetBranch?: string,
                                     remote?: string, setUpstream?: boolean,
                                     allowTempIntegration?: boolean } }
                     res { ok: true, result: GitOperationPlan } | { ok: false, error }
git.mergePlan        req { cwd: string, sourceBranch: string, targetBranch: string,
                           allowTempIntegration?: boolean (默认 false) }
                     res { ok: true, result: GitOperationPlan } | { ok: false, error }
git.pushPlan         req { cwd: string, branch?: string, remote?: string, setUpstream?: boolean (默认 true) }
                     res { ok: true, result: GitOperationPlan } | { ok: false, error }
git.discardPlan      req { cwd: string, worktreePath: string, paths?: string[], all?: boolean }
                     res { ok: true, result: GitOperationPlan } | { ok: false, error }
git.commitExecute    req { planId: string, planFingerprint: string, targets: Array<{ targetKey: string, paths?: string[] }>,
                           message?: string, approvalId?: string, confirmToken?: string,
                           origin: "desktop" | "remote" | "bot" | "nlq", taskId?: string, botId?: string }
                     res GitOperationReceipt
git.mergeExecute     req { planId, planFingerprint, targetKey, approvalId?, confirmToken?,
                           origin, taskId?, botId? }
                     res GitOperationReceipt
git.pushExecute      req { planId, planFingerprint, targetKey, approvalId?, confirmToken?, origin, taskId?, botId? }
                     res GitOperationReceipt
git.discardExecute   req { planId, planFingerprint, targetKey, approvalId?, confirmToken?, origin }
                     res GitOperationReceipt
collab.operation     req { operationId: string }
                     res { operation: { id, action, state, planFingerprint, request, createdAt, updatedAt, finishedAt },
                           targets: GitOperationTargetReceipt[] }
collab.reconcile     req { operationId: string, expectedPlanFingerprint?: string }
                     res GitOperationReceipt（state 落定为 done 或保持 uncertain；绝不重放写操作）
git.approvalCancel   req { approvalId: string } | { operationId: string }
                     res { cancelled: boolean }
```

约束（服务端校验，失败即拒，不执行任何 Git 命令）：

- `planId` 只在 `collab.plan` 的返回里出现；服务端**不持久化完整计划内容**，而由 `git_operations` 保存 `plan_fingerprint` 与规范化的 `request_json`（targets、paths、message、options），执行时依据 `request_json` + 当前状态**重算指纹**并比对 `planFingerprint`，不采信客户端回传的文件列表。
- `includeUntracked` 仅在计划中体现为 `files[].selected=true`（group=`untracked`）；`git.commitExecute.targets[].paths` 若含计划外路径 → `PATH_NOT_IN_PLAN`。
- `message` 为空 → `COMMIT_MESSAGE_EMPTY`（如果是计划阶段已带 message，执行请求的 `message` 可省略，以 `request_json` 为准）。
- `confirmToken`：仅 `requiresSecondConfirm=true` 的目标需要；由 `git.mergePlan / git.pushPlan / git.discardPlan / collab.plan` 在计划内返回（放在 `targets[].fingerprint` 的派生字段 `secondConfirmToken = sha256("confirm2:" + fingerprint)`，服务端重算比对，不单独存库）。缺失或不等 → `SECOND_CONFIRM_REQUIRED`。

### 3.3 错误码（`GitCollabErrorCode`）

| 错误码 | 触发 | HTTP 类比 | 前端处置 |
| --- | --- | --- | --- |
| `INVALID_PARAMS` | 参数缺失/类型错/路径非法（含 `..`、绝对路径、NUL、符号链接越界） | 400 | 标注字段，不重试 |
| `NOT_A_REPO` | `cwd` 不是 Git 仓库/目录不存在 | 400 | 空态提示 |
| `REPO_NOT_REGISTERED` | 仓库 `commonDir` 不在已登记项目及其子树，且非本机显式打开 | 403 | 提示先添加项目 |
| `PROJECT_OUT_OF_SCOPE` | 远端白名单 `allowedProjects` 外（`workspaceDenial`） | 403 | 拒绝展示/操作 |
| `REMOTE_WRITE_DISABLED` | 远端调用写方法但 `allowGitWrite` 未开 | 403 | 只读态提示条 |
| `ISOLATED_REPO` | `repo.isolated=true` 的写/合并/推送/丢弃 | 403 | 隐藏写入口 |
| `WORKTREE_INACCESSIBLE` | `access != ok` 的目标进入写计划 | 409 | 禁用行内写按钮 |
| `NOT_A_WORKTREE` | 路径 realpath 后 `commonDir` 不一致或被替换 | 409 | 标不可访问 |
| `PLAN_EXPIRED` | 当前时间 > `plan.expiresAt` | 409 | 重新生成计划 |
| `PLAN_STALE` | 重算指纹 != 请求 `planFingerprint`（HEAD/索引/文件/上游/远端 SHA 变化） | 409 | 旧卡作废，提示重新核对 |
| `PATH_NOT_IN_PLAN` | 执行请求携带计划外路径 | 400 | 拒绝 |
| `APPROVAL_REQUIRED` | `origin=bot` 或远端写、且缺 `approvalId` | 403 | 转入人工审批 |
| `APPROVAL_EXPIRED` | 审批记录 `status != 'approved'`（pending/rejected/expired）或已过期或被作废 | 409 | 提示重新发起 |
| `APPROVAL_SCOPE_MISMATCH` | `approvals.payload.planFingerprint` 与执行请求不一致 | 409 | 审批作废 |
| `SECOND_CONFIRM_REQUIRED` | 受保护分支/外部工作树/丢弃/新建远端分支缺有效 `confirmToken` | 409 | 弹强确认框 |
| `CONFLICT_PRESENT` | 目标工作树存在冲突路径时提交 | 409 | 阻断并指向冲突文件 |
| `IDENTITY_MISSING` | 提交时 `git config user.name` 或 `user.email` 缺失 | 409 | 指引配置，不代填 |
| `COMMIT_MESSAGE_EMPTY` | 提交信息为空 | 400 | 表单校验 |
| `NOTHING_TO_COMMIT` | 勾选文件暂存后无差异 | 409 | 提示无变更 |
| `HOOK_FAILED` | 手动提交钩子非零退出（保留暂存区） | 422 | 展示钩子输出摘要 |
| `GIT_LOCKED` | Git 原生锁（`index.lock`、`refs/...lock`）或本地工作树/仓库锁被占 | 409 | 稍后重试 |
| `TARGET_BUSY` | 同一工作树/分支有 `executing` 的操作或运行中任务 | 409 | 禁用并显示执行中 |
| `BLOCKED_DIRTY` | 合并/丢弃前置要求干净但不满足，或目标工作树脏 | 409 | 阻断，提示先提交/放弃 |
| `NO_TARGET_WORKTREE` | 目标分支无工作树且未开启 `allowTempIntegration` | 409 | 提示检出或显式开启临时集成分支 |
| `ALREADY_MERGED` | 源分支是目标祖先（无新改动） | 409 | 禁用合并按钮 |
| `CROSS_REPO_REF` | 源/目标不属于同一 `repoId`（含跨克隆同名分支） | 409 | 提示先经远端同步 |
| `MERGE_CONFLICT_ABORTED` | 执行期出现冲突，已 `merge --abort` 恢复 | 409 | 四段式冲突提示 |
| `MERGE_ABORT_FAILED` | 冲突后 `--abort` 失败（残留 `MERGE_HEAD`） | 500 | 提示手工处理，不自动清理 |
| `MERGE_IN_PROGRESS` | 目标工作树已有 `MERGE_HEAD`（非本操作） | 409 | 提示先解决或放弃 |
| `REMOTE_NOT_FOUND` | 指定远端不存在 | 400 | 提示配置远端 |
| `BRANCH_NOT_FOUND` | 本地/远端分支不存在 | 404 | 刷新 |
| `PUSH_NOT_FAST_FORWARD` | 远端拒绝非快进（stderr 命中） | 409 | 提示先同步或改推新分支，永不 force |
| `PUSH_NO_PERMISSION` | 远端鉴权/权限失败 | 403 | 提示检查凭据 |
| `PUSH_REJECTED_OTHER` | 远端其他拒绝（hooks、protected branch、需 PR） | 422 | 展示脱敏原文 |
| `PUSH_UNCERTAIN` | 超时/网络中断/进程被杀，结果不可判定 | 504 | 标「待核实」，走 `collab.reconcile` |
| `OPERATION_NOT_FOUND` | `operationId` 不存在 | 404 | — |
| `OPERATION_STATE_INVALID` | 对非 `approved/planned` 状态发起执行，或对非 `uncertain` 发起 reconcile | 409 | 刷新状态 |
| `REMOTE_FORCE_FORBIDDEN` | 任何 force/`+refspec` 请求（由服务端硬编码拒绝） | 403 | 不应到达 UI |
| `UNSUPPORTED_BY_SOURCE` | 无工作树分支发起提交/丢弃（Q2） | 409 | 禁用按钮 |
| `INTERNAL` | 未归类的 Git/IO 错误（附脱敏首行） | 500 | 可重试 |

错误统一以 RPC 现有抛错或 `{ok:false,error}` 形态返回；不改变现有传输层错误包装方式，`GitCollabRpc` 内用 `toGitCollabError(err)` 归一。

### 3.4 事件

| 事件 | 载荷 | 触发 | 订阅/过滤 |
| --- | --- | --- | --- |
| `git.changed`（复用） | `{ cwd, kind }` | 提交/暂存/取消暂存/丢弃成功后 | 保持现状；`kind` 增加 `merge`、`discard` |
| `collab.changed`（新） | `{ repoId, cwd, reason: "refresh"|"worktree_added"|"worktree_removed"|"operation", operationId?, at }` | 写操作落定、工作树登记变化、显式刷新 | 远端经 `RemotePolicy.event` 按 `workspaceDenial(cwd)` 过滤后转发 |
| `git.operation`（新） | `{ operationId, repoId, action, state, targetKey?, status?, errorCode?, at }` | 每次状态迁移（`executing/done/failed/uncertain/aborted`）与逐项回执 | 同上；不含路径全文以外的新信息，不带远端 stderr 原文 |

客户端防抖：收到 `git.changed` / `collab.changed` 后 300ms 合并为一次 `collab.status`；`git.operation` 直接驱动进度条/回执替换。

---

## 4. 核心机制契约

### 4.1 共享 Git common-dir 识别

- 取 `git rev-parse --path-format=absolute --git-common-dir`；对结果 `fs.realpathSync.native`；`repoId = "repo_" + sha256(real).slice(0,16)`。
- `primaryWorktree`：`git worktree list --porcelain` 中第一项（bare 仓库取 `git-common-dir` 本身）；`--show-toplevel` 仅用于 `requireRepo` 边界校验，**不用于身份**。
- 符号链接逃逸：目标 `realpath` 必须落在 `primaryWorktree` 或 `git worktree list` 列出的路径集合内；否则 `NOT_A_WORKTREE` / `INVALID_PARAMS`。
- 隔离判定（保守，默认只读）：`commonDir` 位于 `os.tmpdir()` 前缀，或位于 `settings.git.isolatedPrefixes`（新增可选 `string[]`，默认空）下，或 `commonDir` 不在任何已登记项目路径子树下 → `isolated=true`；`isolated` 仓库的 `Plan/Execute` 一律 `ISOLATED_REPO`，只读状态仍可返回。
- 不同克隆 `commonDir` 不同 → 不同 `repoId`，分支清单互不可见，合并路径 `CROSS_REPO_REF`。

### 4.2 分支命名与工作树生命周期

**分支命名**
- 任务分支沿用 `settings.git.branchTemplate`（默认 `myagent/{taskId}`），由 `createWorktree` 生成；协同层只读映射 `tasks.branch_name`，不重命名既有分支。
- 临时集成分支（仅合并执行器内部，见 §7.3）：`orica/integ/{operationId前12位}`；临时工作树目录 `<commonDir>/myagent-integ/{operationId前12位}`。
- 外部/手动分支不做命名约束；只要求名字通过 `git check-ref-format --branch`（只读校验）。

**工作树生命周期（协同层只登记与只读发现，不创建/不删除任务工作树）**

| 阶段 | 触发 | 协同层动作 | 禁止 |
| --- | --- | --- | --- |
| 发现 | `collab.status/worktrees`、事件触发 | 读 `git worktree list --porcelain`（扩展现有 `listWorktrees` 为 `listWorktreesDetailed`）+ `daemonDb.listTaskWorktrees()` + `git_worktree_registry`，按 realpath 合并登记 `upsert` | 不 `worktree add/remove/prune` |
| 外部新建 | 外部编辑器 `git worktree add` | 下次刷新自动出现，`source=external`，`requiresSecondConfirm` 提交 | 不写其 config/.gitignore |
| 任务工作树 | 现有创建流程 | 标 `source=orica_task` + `taskId`；运行中/排队中任务禁止提交/合并/丢弃（沿用 `task-worktrees.ts` 规则） | 不改 `createWorktree` 语义 |
| 目录缺失 | `stat` 失败或从 `worktree list` 消失 | `access=missing`，保留登记行，写入口全部禁用 | 不自动 `worktree prune` |
| 仅移出登记 | `collab.worktreeForget {repoId, worktreePath}`（新增只删记录） | 仅删 `git_worktree_registry` 行 | 不删分支、不删目录 |
| 清理 | 仍由现有 `worktree.prune`（只清 `worktreeRootOf` 下任务终态工作树） | 协同层不新增清理入口 | 不触碰外部工作树 |

### 4.3 集成快照与指纹（防并发）

指纹计算（服务端，执行前重算并与请求比对）：

```text
commit target.fingerprint = sha256(JSON.stringify({
  v: 1, repoId, worktreePath, branch, headSha,
  indexDigest,                      // sha256(git ls-files --stage 输出，含 mode/sha/stage/path)
  statusDigest,                     // sha256(git status --porcelain=v1 -z 输出)
  upstream, ahead, behind,
  paths: selectedPaths.sort(),      // 计划中选中的路径集合
  message                         // 提交信息（改文案即视为新计划）
}))
merge fingerprint  = sha256({ v:1, repoId, sourceBranch, sourceSha, targetBranch, targetSha,
                              targetWorktreePath, indexDigest, statusDigest, strategy })
push fingerprint   = sha256({ v:1, repoId, remote, localBranch, localSha, remoteBranch,
                              beforeRemoteSha, createsRemoteBranch, setUpstream })
discard fingerprint = sha256({ v:1, repoId, worktreePath, branch, indexDigest, statusDigest,
                               paths: affectedPaths.sort() })
```

- 快照时机：`Plan` 返回时携带 `fingerprint` 与 `expiresAt`（+10 分钟）；`Execute` 进入 `executing` 前在锁内重算，不一致 → `PLAN_STALE`（不写、不改账本，只把 operation 标 `aborted` 若无有效审批）。
- `statusDigest/indexDigest` 复用 `worktree-delivery.ts` `applicationTarget` 已有做法，不引入新 Git 命令族。
- 计划不持久化全文；`git_operations.request_json` 只存规范化请求 + 目标键 + 选中路径 + 消息，用于重算。

### 4.4 仓库锁与并发互斥

| 锁键（`withFileLock`） | 覆盖范围 | 说明 |
| --- | --- | --- |
| `git:repo:<repoId>` | 合并、推送、临时集成分支创建/删除/快进 ref、`collab.reconcile` | 跨工作树串行化 ref 变更 |
| `git:wt:<realWorktreePath>` | 手动提交、丢弃、合并到该工作树 | 单工作树索引/工作区串行化 |

- 不同工作树的 `commit` 仅持各自工作树锁，可并行（索引独立）。
- 锁获取失败（已有本进程执行）→ `TARGET_BUSY`；Git 原生锁错误（`isGitLockError`）→ `GIT_LOCKED`，**不长时间重试**（保持现有「重试 1 次 / 150ms」以内）。
- 运行中任务占用工作树：`worktreeState`/`status` 判断 → `TARGET_BUSY`。
- 明确限制：`withFileLock` 仅进程内；多 daemon 实例或外部编辑器靠 Git 原生锁报错兜底，不做跨进程文件锁（记录为已知风险）。

### 4.5 操作幂等

- `planId = sha256(action + "\0" + fingerprint + "\0" + canonicalRequest)`；用于 UI 防重与 `git_operations` 预登记。
- `Execute` 在锁内：若同 `planId` 已存在 `state=done/failed/uncertain/executing/aborted` 且未过期 → 直接返回已有回执（`replayed:true`），不再次执行 Git（AC-29 / 断线重连不重放）。
- 若同 `planId` 为 `planned/approved` → 正常执行，分配 `operationId`（`op_<uuid>`），写 `git_operations(state='executing')`，逐目标执行并更新 `git_operation_targets`。
- 批量提交：先整体进入 `executing`，再逐目标执行；一个目标失败不回滚其他目标；整体终态为 `failed`（有任一失败）或 `done`（全部成功/跳过）；部分失败时 `retryable=true` 的目标可被前端以**新计划**（重新预检）重试，服务端不提供「原地重试同一 operation」。
- 进程重启：启动时把 `executing` 扫出 → 提交/合并目标核对 HEAD/`MERGE_HEAD` 后落 `uncertain` 或 `done`；推送目标不重放，走 `collab.reconcile`。

### 4.6 审批绑定与失效

- **审批记录**：复用现有 `approvals` 表（`payload` 为 JSON 列，`db/schema/execution.ts`）。Bot/远端发起 Git 操作时 `createApproval({ actionType: "git.commit"|"git.merge"|"git.push"|"git.discard", taskId, payload: { planId, planFingerprint, action, repoId, targets, expiresAt } })`。`git_operations.approval_id` 关联。不改 `approvals` 表结构、不新增审批表。
- **审批有效期**：`min(approval resolved_at + 5 分钟, plan.expiresAt)`；过期 → `PLAN_EXPIRED` / `APPROVAL_EXPIRED`。
- **失效条件（任一命中即 `PLAN_STALE` 或 `APPROVAL_SCOPE_MISMATCH`，不执行）**：指纹任何分量变化、`payload.planFingerprint !== 请求 planFingerprint`、`approval.status !== 'approved'`、`approval.resolved_by === 'daemon-restart'`（进程重启已 `expire` 的挂起审批）、计划与审批的动作/目标集合不同。
- **不重放**：`resolveApproval` 只改审批状态；执行必须由新的、带有效 `approvalId` + 指纹的 `Execute` 驱动；重连不自动调用 `Execute`。
- **二次确认**：`confirmToken` 与 `fingerprint` 绑定，计划变化即失效。

### 4.7 权限分层

| 能力 | 桌面本机 | 已配对远端（`allowGitWrite && allowDispatch`） | 群内 Bot | 云端 `/app#tasks` / `#chat` |
| --- | --- | --- | --- | --- |
| 发现（`collab.status/worktrees/branches`） | 允许 | 允许（`READ_ONLY_METHODS` + `repository(cwd)`） | 允许（任务范围） | 只读历史快照，不连 daemon |
| 计划（`collab.plan`、`git.*Plan`） | 允许 | 允许（只读，不改状态） | 允许生成计划 | 无入口 |
| 提交 | 允许（确认卡） | 需开关 + 逐次 `approvalId` | 非任务分支/主工作树必须人工审批；任务工作树自动提交沿用任务结算 | 禁止 |
| 合并 | 允许（受保护分支二次确认） | 同上 + 受保护分支二次确认 | 必须人工审批 | 禁止 |
| 推送 | 允许（受保护/新建远端分支二次确认） | 同上 | 必须人工审批 | 禁止 |
| 丢弃 | 允许（强确认） | **永久禁止**（不进白名单） | 禁止 | 禁止 |
| PR 创建 | 允许（独立确认） | 需开关 + 审批 | 必须人工审批 | 禁止 |
| 核对（`collab.reconcile`） | 允许 | 允许（`allowGitWrite && allowApprovals`） | 不允许 | 禁止 |

实现落点：`remote-policy.ts` 的 `READ_ONLY_METHODS` 加入 `collab.status/worktrees/branches/plan/operation`、`git.mergePlan/pushPlan/discardPlan`；新增 `GIT_WRITE_METHODS = {git.commitExecute, git.mergeExecute, git.pushExecute, git.discardExecute}` 分支：要求 `s.allowGitWrite === true && s.allowDispatch === true`，`git.discardExecute` 永拒；`collab.reconcile` 要求 `allowGitWrite && allowApprovals`；`git.approvalCancel` 走 `APPROVAL_METHODS`。所有 `collab.*` 与 `git.*` 继续执行 `this.repository(p.cwd)` 校验（`collab.*` 若带 `worktreePath` 需额外对该路径 `workspaceDenial` + `repoRootOf` 二次校验）。事件侧 `RemotePolicy.event` 放行 `collab.changed` / `git.operation`：按其 `cwd` 走 `workspaceDenial`，`git.operation` 不携带远端 stderr。

### 4.8 远端同步核验（推送与不确定态）

- 推送前：`git remote` 校验 `remote` 存在 → `git ls-remote <remote> refs/heads/<branch>` 取 `beforeRemoteSha`（无该 ref 则 `remoteExists=false`、`createsRemoteBranch=true`）；超时/失败可降级（`beforeRemoteSha=null`，计划标 `remoteUnverified=true`）。
- 推送：复用 `gitPush`（无 force），参数固定 `push [-u] <remote> <branch>`。
- 成功：`afterSha` = 本地 `localSha`，回执 `done`，`git.changed{kind:"push"}` + `collab.changed`。
- 明确失败：stderr 分类 → `PUSH_NOT_FAST_FORWARD`（`non-fast-forward`/`fetch first`/`rejected`+`(non-fast-forward)`）、`PUSH_NO_PERMISSION`（`Permission denied`/`Authentication failed`/`403`）、`PUSH_REJECTED_OTHER`；回执 `failed`，**不改用 force、不改推其他分支**。
- 不确定（超时 120s、`ENETUNREACH`、`ECONNRESET`、中断）：回执 `uncertain`；`collab.reconcile` 重跑 `ls-remote`：远端 ref == `localSha` → `done`（补记成功）；远端 ref == `beforeRemoteSha` → 保持 `uncertain` 可再次由用户发起**新计划**；其他 → 保持 `uncertain` 并给差异摘要；网络仍不可达 → `uncertain` + `PUSH_UNCERTAIN`。
- 不自动 fetch/pull（PRD 非目标）；同步远端为 P1 独立动作，届时新增 `git.syncPlan/Execute`，不在本 RFC 实施范围。

---

## 5. 执行器关键流程

### 5.1 提交（`commit-executor.ts`）

1. 锁 `git:wt:<path>`；重算指纹；校验每目标 `paths ⊆ 计划 selectedPaths`、无冲突路径、`user.name/user.email` 存在（缺失 → `IDENTITY_MISSING`，该项 `failed`）。
2. 手动路径（含外部/主/任务工作树的手动提交）：先 `gitStage(path, { paths: selectedPaths })`（可直接复用 `gitStage(cwd,{paths})`，其内部会 `normalizeRepoPath`）→ `gitCommit(path, message, { all:false, noVerify:false })`。需给 `gitCommit` 增加可选 `noVerify?: boolean`（默认 `true`，保持旧调用 `--no-verify` 行为），并在 `commit` 参数中按值决定是否带 `--no-verify`。在 `git/integration.ts` 这一改动是**唯一对旧函数签名的修改**，向后兼容。
   - 注意 `gitStage` 的 `paths` 必须逐条来自计划；未跟踪文件只有被显式 `selected=true` 且作为 `paths` 传入才会被暂存（`git add -- <path>` 语义；现有 `gitStage` 是否支持添加未跟踪文件需实现时核对，若不支持则在本执行器内用 `git add -- <normalizedPaths>`，不修改 `gitStage` 语义）。
   - 钩子失败：`gitCommit` 抛错 → 该项 `failed` + `HOOK_FAILED`，**不回滚暂存区**，其他目标继续。
   - 提交后核对：`rev-parse HEAD` 得 `afterSha`，`git diff --cached --name-only` 应为空（钩子可能改了文件，不在本次处理范围，回执记 `files` 数为提交内文件数，用 `git show --name-only --format= HEAD` 取）。
3. 任务结算自动提交不走本执行器：保持 `commitWorktreeChanges`（含 `Ocira` 身份兜底与 `Ocira-Operation` 尾注、`--no-verify`）。回执 `via=manual` 区分。
4. 不推送。

### 5.2 合并（`merge-executor.ts`）

**默认路径 `merge-no-ff`（目标分支已有干净工作树）**
1. 预检：`merge-base --is-ancestor S T` → `ALREADY_MERGED`；目标工作树 `access=ok`、`busy=false`、无 `MERGE_HEAD`、`gitStatus` 干净（无 staged/unstaged/untracked/conflict）否则 `BLOCKED_DIRTY` / `MERGE_IN_PROGRESS`；`git merge-tree --write-tree T S`（非零 → 解析冲突路径写入 `conflicts`，`wouldConflict=true`）。
2. 执行（持 `git:repo:<repoId>` + `git:wt:<targetPath>`）：重算指纹；`git merge --no-ff -m "<message>" <sourceSha>`（用 SHA 而非分支名，避免执行期分支移动）；成功后 `afterSha = rev-parse HEAD`，回执 `done`，不推送。
3. 执行期冲突（预检后被外部改动）：立刻 `git merge --abort`；成功 → `conflicts` 从 `git diff --name-only --diff-filter=U`（abort 前先采集）写入回执，`MERGE_CONFLICT_ABORTED`；`--abort` 失败 → `MERGE_ABORT_FAILED`，工作树保留冲突态，UI 提示手工处理。不自动解决冲突。

**临时集成分支路径 `temp-integration-branch`（仅 `allowTempIntegration=true` 且目标分支无工作树）**
1. 预检同默认路径 + 目标分支不能是当前任意工作树检出分支（否则直接用默认路径）。
2. 持仓库锁：`git worktree add -b orica/integ/<opId12> <commonDir>/myagent-integ/<opId12> <targetSha>`（不跟踪、不带 `--force`）。
3. 在该临时工作树 `git merge --no-ff -m "<message>" <sourceSha>`；成功得 `mergeSha`。
4. 快进目标分支：`git update-ref refs/heads/<targetBranch> <mergeSha> <targetSha>`（CAS：旧值必须仍是 `targetSha`，否则失败并清理）；更新后若目标分支在其他工作树被检出，Git 会拒绝/产生不一致 —— 因此**要求 `git worktree list` 中无任何工作树检出 `targetBranch`**（与步骤 1 同义）。
5. 清理（无论成功失败，`finally`）：`git worktree remove --force`？——**禁止**；临时目录由本操作创建且无用户改动时使用 `git worktree remove <path>`（不加 `--force`），若返回非零（例如 merge 留下残留）则保留目录并在回执标 `cleanupPending=true`，`git branch -D orica/integ/<opId12>` 仅在 ref 已被快进或明确未引用时执行。失败分支上临时合并结果丢弃不影响目标 ref。
6. 临时工作树残留由启动恢复扫描 `<commonDir>/myagent-integ/` 下不与 `executing` 操作对应的目录 → 只登记提示，不自动删除。

### 5.3 推送（`push-executor.ts`）
见 §4.8。

### 5.4 丢弃（`discard-executor.ts`，仅本机）
- 复用 `gitDiscard(worktreePath, { paths, all:false })`（已实现 `restore --staged --worktree` + `git rm` 已删新增 + 逐文件删除未跟踪，拒绝递归删目录与仓库外路径）；**不得传 `all:true`**，只传计划内逐文件路径。
- 必带 `confirmToken`；目标不可访问/隔离/无工作树 → 拒绝；远端永远拒绝。
- 回执记录被恢复/删除文件数，不保留可恢复副本（`irreversible:true`，文案已声明）。

---

## 6. 数据存储（`db/schema/git-collab.ts` 新增，`migrateGitCollab(db)`）

在 `db/sqlite.ts` 迁移序列末尾以 `CREATE TABLE IF NOT EXISTS` 增量追加，不改旧表、不删列；迁移在事务内执行，幂等可重跑。

```sql
CREATE TABLE IF NOT EXISTS git_repositories (
  repo_id TEXT PRIMARY KEY,
  common_dir TEXT NOT NULL UNIQUE,
  primary_worktree TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS git_worktree_registry (
  repo_id TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  source TEXT NOT NULL,
  task_id TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_known_branch TEXT,
  last_known_state_json TEXT,
  PRIMARY KEY (repo_id, worktree_path)
);
CREATE TABLE IF NOT EXISTS git_operations (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL UNIQUE,
  repo_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('commit','merge','push','discard')),
  plan_fingerprint TEXT NOT NULL,
  request_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('planned','approved','executing','done','failed','uncertain','aborted')),
  approval_id TEXT,
  origin TEXT NOT NULL DEFAULT 'desktop',
  task_id TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_git_operations_state ON git_operations(state);
CREATE INDEX IF NOT EXISTS idx_git_operations_repo ON git_operations(repo_id, created_at);
CREATE TABLE IF NOT EXISTS git_operation_targets (
  operation_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  worktree_path TEXT,
  branch TEXT,
  status TEXT NOT NULL CHECK (status IN ('not_run','done','failed','uncertain')),
  before_sha TEXT,
  after_sha TEXT,
  error_code TEXT,
  error_message TEXT,
  result_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (operation_id, target_key)
);
```

- `git_worktree_registry.last_known_state_json` 存最近一次成功的 `GitWorktreeView` 精简快照（用于断连/不可读时「上次核实 X 时间」）。
- 保留策略：一期不自动清理（Q7），列表按 `created_at DESC` 分页查询由 RPC 自行 LIMIT。
- 回滚：停止读写新表即可，删除 4 张新表不影响旧表与旧功能。

---

## 7. 状态机

### 7.1 `git_operations.state`

```text
          plan(只读, 不落库)                     [仅当 origin=bot/remote 或需人工审批]
                 │                                          │
                 ▼                                          ▼
           ┌─────────┐  审批通过(approvals.status=approved) ┌──────────┐
           │ planned │ ───────────────────────────────────▶ │ approved │
           └────┬────┘                                     └────┬─────┘
                │ execute(本机/无需审批, 直接进入)                │ execute(校验指纹/审批/二次确认)
                ▼                                               ▼
           ┌───────────┐ ── 单目标成功且全部成功 ──▶ ┌──────┐
           │ executing │ ── 任一目标失败/部分失败 ──▶ │ failed │
           │           │ ── 推送超时/中断/进程重启核对不可判定 ──▶ ┌───────────┐
           └────┬──────┘                                    │ uncertain │
                │ 指纹不一致/审批过期/取消/二次确认缺失          └─────┬─────┘
                ▼                                                    │ collab.reconcile
           ┌─────────┐                                    ┌────────┴────────┐
           │ aborted │                                    ▼                 ▼
           └─────────┘                                 done / 保持 uncertain(用户决定新计划)
```

- `done` 后同 `planId` 再 Execute → 返回已有回执（`replayed:true`）；不同参数产生新 `planId` 新一行。
- `failed` 与 `aborted` 终态；重试 = 新计划新 `git_operations` 行。
- `uncertain` 仅 `collab.reconcile` 可变更。

### 7.2 逐目标状态
`not_run → done | failed | uncertain`；批量中一个目标失败不改变其他目标执行；`skipped` 映射为 `not_run` + `error.code = PLAN_STALE/APPROVAL_EXPIRED`（若整体预校验失败则直接 `aborted`，不产生逐项行）。

### 7.3 合并目标无工作树
`git.mergePlan` 默认返回 `blockReason=NO_TARGET_WORKTREE`，允许 UI 展示「检出目标分支或使用临时集成分支」；用户显式选择 `allowTempIntegration=true` 才生成 `strategy=temp-integration-branch` 计划（`requiresSecondConfirm=true`）。

---

## 8. 文件归属与前后端并行开发边界

| 路径 | 所有者 | 阶段 | 说明 |
| --- | --- | --- | --- |
| `packages/protocol-sdk/src/git-collab.ts` | 架构/全栈地基 | 0 | §2/§3 全部类型与错误码常量 `GitCollabErrorCode`（先落类型，前后端并行依赖） |
| `packages/protocol-sdk/src/settings.ts` | 全栈地基 | 0 | `git.protectedBranches`、`git.isolatedPrefixes`、`remote.allowGitWrite`（默认值保持旧行为） |
| `packages/protocol-sdk/src/index.ts` / `rpc.ts` | 全栈地基 | 0 | 导出与方法清单 |
| `packages/agent-daemon/src/db/schema/git-collab.ts` + `db/sqlite.ts` 迁移调用 | 后端 | 0 | §6 |
| `packages/agent-daemon/src/git/integration.ts` | 后端 | 0 | 仅 `gitCommit` 增可选 `noVerify`；如需要，`gitStage` 支持未跟踪路径需先核对（不改变默认语义） |
| `packages/agent-daemon/src/sandbox/git-worktree.ts` | 后端 | 0 | 新增 `listWorktreesDetailed`，`listWorktrees` 委托它 |
| `.../system/git-collaboration/repository-registry.ts` `worktree-discovery.ts` `branch-inventory.ts` `status-aggregator.ts` `lock.ts` | 后端 | 1 | 只读发现/聚合 |
| `.../intent-plan.ts` `commit-executor.ts` `operation-journal.ts` `approval-binding.ts` | 后端 | 1 | 计划/提交/账本/审批 |
| `.../merge-executor.ts` `push-executor.ts` `discard-executor.ts` | 后端 | 2 | 合并/推送/丢弃 |
| `.../transport/rpc/git-collab.ts` | 后端 | 1–2 | `GitCollabRpc`；挂载到 `daemon-runtime.ts:151` 之后（`new GitCollabRpc(this).routes`） |
| `.../system/remote-policy.ts` | 后端 | 2 | 白名单与开关分支、事件过滤 |
| `apps/desktop/src/components/git/*`、`visual/GitDecisionCardBody.tsx` | 前端 | 1–3 | 消费 `protocol-sdk` 类型；不得调用旧 `git.commit/push/discard` |
| `apps/desktop/src/components/git/GitPanel.tsx`、`GitWorkflowPanel.tsx`、`GitSection.tsx`、`ConnectionSection.tsx` | 前端 | 2–3 | 接入改造按 UX §2.1/§8.1 |
| `apps/web/src/components/remote/RemoteGitCollabSection.tsx` 等 + `app/remote/page.tsx` | 前端(Web) | 3 | 远程只读/写开关门禁 |
| `apps/web/src/components/CloudTaskHistoryPanel.tsx` | 前端(Web) | 3 | 纯只读回执摘要 |
| `packages/agent-daemon/src/**/*.test.ts`、`apps/desktop/src/**/*.test.tsx` | 测试/各自实现者 | 0–3 | 见 §9 |

**并行接口冻结**：阶段 0 合并后，`protocol-sdk/src/git-collab.ts` 中类型、错误码、方法名与 §3 请求/响应为准，任何一端不得单方改名；字段增补须向后兼容（新增可选字段）。

**前后端边界**
- 后端负责：全部 Git 读取、指纹计算、权限判定、审批校验、执行、账本、事件、脱敏错误。
- 前端负责：仅根据 `GitOperationPlan`/`GitOperationReceipt`/`CollabStatusResult` 渲染与收集用户选择；**不推导指纹、不计算分支是否可合并、不自行判断权限**；确认卡按钮可用性以 `targets[].blockReason`、`requiresSecondConfirm`、`needsClarification`、服务端错误码为准。
- 前端不平行保存 Git 状态缓存作为写依据：所有写请求均带服务端返回的 `planId + planFingerprint`。

---

## 9. 测试矩阵

环境：临时仓库 + 主工作树 + Orica 任务工作树 1 个 + 外部 `git worktree add` 1 个 + 一个独立克隆；全部测试用 `execFileSync` 参数数组，禁止 shell 字符串。

| 分组 | 用例（对应 PRD AC） | 层级 | 断言要点 |
| --- | --- | --- | --- |
| 发现/聚合 | AC-01、AC-02、AC-03、AC-04、AC-05、AC-06、AC-07 | daemon 集成测试（新建 `git-collab-discovery.test.ts`） | 3 工作树全列；未跟踪不计入 unstaged；无 upstream `unpushed=null`；`merge-base` 已合并；目录移走 `access=missing` 且其他正常；tmpdir 仓库 `isolated=true`；`.gitignore` 文件不出现且 `.gitignore` mtime 不变 |
| 指纹/并发 | AC-12、AC-13、AC-28 | 计划→外部改动→执行 | 外部 `commit`/改文件/切换分支后 Execute → `PLAN_STALE`，HEAD/索引/refs 无变化；取消审批 → 零变化；`expireStaleApprovalRecords` 后执行 → `APPROVAL_EXPIRED` |
| 提交 | AC-14～AC-18 | `git-collab-commit.test.ts` | 两工作树各生成提交，未跟踪未勾选不含；pre-commit 钩子 `exit 1` → 该目标 `failed/HOOK_FAILED` 且 `git diff --cached --name-only` 保留，另一目标 `done`；冲突路径目标 `CONFLICT_PRESENT`；缺 `user.name` `IDENTITY_MISSING`；推送计数由 `collab.status` 反映且远端 refs 不变；`PATH_NOT_IN_PLAN` |
| 合并 | AC-19～AC-22 | `git-collab-merge.test.ts` | 目标脏 `BLOCKED_DIRTY` 且文件/HEAD 不变；`merge-tree` 冲突计划 `wouldConflict` 列文件，强制执行仍冲突 → `MERGE_CONFLICT_ABORTED` 且 `MERGE_HEAD` 不存在；成功生成双父提交且远端不变；独立克隆分支 `CROSS_REPO_REF`；临时集成分支路径生成后临时工作树被清理、ref 快进正确、失败时目标 ref 不变 |
| 推送/审批 | AC-23～AC-29 | `git-collab-push.test.ts`、审批测试 | 仅推指定分支；非快进 `PUSH_NOT_FAST_FORWARD` 且远端 SHA 不变、无 `--force` 调用（在测试的 `execFileSync` 包装层断言参数不含 `--force`/`-f`/`+`）；受保护分支缺 `confirmToken` → `SECOND_CONFIRM_REQUIRED`；Bot origin 缺审批 `APPROVAL_REQUIRED`；`ls-remote` 模拟超时 → `uncertain`，`reconcile` 落定且不重跑 `git push`（计数断言） |
| 权限/隔离 | AC-26、AC-30、AC-31、`remote-scope.test.ts` 扩展 | 策略单测 | `allowGitWrite=false` 远端写 → `REMOTE_WRITE_DISABLED`；`git.discardExecute` 远端永拒；白名单外 `PROJECT_OUT_OF_SCOPE`；隔离仓库写 → `ISOLATED_REPO`；`collab.*` 只读方法远端放行 |
| 迁移/兼容 | 阶段 0 | `git-collab-migration.test.ts` | `migrateGitCollab` 连跑两次幂等；旧表数据不变；旧 `git.commit` 仍走 `--no-verify`；现有 `git-worktree-settlement.test.ts`、`worktree-cleanup.test.ts`、`remote-scope.test.ts`、`settlement.test.ts` 全绿 |
| 前端 | AC-08～AC-11、AC-25、AC-26、AC-27 + UX §5 状态矩阵 | 组件测试 + E2E | 确认卡 8 项；`git.changed` 不触发直连提交；`/remote` 关闭开关时无写按钮；`/app#tasks` 无任何写/审批按钮；`useDialogFocus` 焦点归还；旧卡失效横幅 |
| 静态守卫 | 全局 | 代码检索断言 | 新代码中不存在 `--force`、`-f"` 推送、`reset --hard`、`clean -`、`checkout -- `、`push --all`、`worktree remove --force`、`branch -D`（临时分支删除经评估后如需 `-D` 须集中在 `merge-executor.ts` 并经允许名单测试） |

验收口径：上述用例全绿 + 现有测试回归全绿 = 阶段对应 AC 完成。

---

## 10. 分阶段实施清单与验收标准

**阶段 0 · 契约与地基（可独立合入、零行为变化）**
- [ ] `protocol-sdk/src/git-collab.ts`（类型 + 错误码）并导出；`rpc.ts` 方法清单登记新方法名（可不实现路由）。
- [ ] `settings.ts` 新增 `git.protectedBranches`（默认 `["main","master"]`）、`git.isolatedPrefixes`（默认 `[]`）、`remote.allowGitWrite`（默认 `false`）；`settings.test.ts` 或现有解析测试覆盖旧配置解析结果不变。
- [ ] `db/schema/git-collab.ts` + `migrateGitCollab` 接入 `db/sqlite.ts`。
- [ ] `git/integration.ts` `gitCommit` 增可选 `noVerify`（默认 `true`）；`git-worktree.ts` 增 `listWorktreesDetailed`（`listWorktrees` 委托）。
- 验收：旧测试全绿；迁移幂等测试通过；`pnpm typecheck` 通过。

**阶段 1 · 发现 + 统一提交（P0）**
- [ ] 领域模块：`repository-registry / worktree-discovery / branch-inventory / status-aggregator / lock / intent-plan / commit-executor / operation-journal`。
- [ ] `GitCollabRpc` 路由：`collab.status/worktrees/branches/plan/operation`、`git.commitExecute`；挂载 `daemon-runtime.ts`（在 `new GitRpc(this).routes` 后）。
- [ ] `remote-policy.ts`：`collab.*` 只读入白名单；`git.commitExecute` 默认仍被拒。
- 验收：AC-01～AC-18 覆盖的发现与提交用例通过；`collab.status` 远端只读放行、写方法被拒测试通过。

**阶段 2 · 合并 + 推送 + 审批 + 丢弃（P0/P1）**
- [ ] `merge-executor / push-executor / discard-executor / approval-binding`；`git.mergePlan/Execute`、`git.pushPlan/Execute`、`git.discardPlan/Execute`、`git.approvalCancel`、`collab.reconcile`。
- [ ] `remote-policy.ts`：`GIT_WRITE_METHODS` 分支 + `allowGitWrite && allowDispatch` + `approvalId` 强制；`collab.reconcile` 走 `allowGitWrite && allowApprovals`；事件过滤。
- 验收：AC-19～AC-29 通过；启动恢复测试（伪造 `executing` 行重启后落 `uncertain`/`done` 且不重放推送）通过。

**阶段 3 · 前端接入与远程同步（P1）**
- [ ] Desktop：`GitCollabWorkspace` 替换 `GitPanel` 宿主、`WorkflowPanel` 去直连、`GitDecisionCardBody`、`GitSecondaryConfirmModal`、`GitSection` 受保护分支、`ConnectionSection` 允许远程 Git 写操作。
- [ ] Web：`/remote` Git 协同分段与权限门禁、`/app#tasks` 只读摘要、`/app#chat` 只读引导。
- [ ] P1：同步远端（`git.syncPlan/Execute` 独立 RFC 增量）；批量部分失败重试（新计划）。
- 验收：UX §5 状态矩阵组件/E2E 通过；`pnpm typecheck`、`pnpm build` 通过；浅/深色、320/440/840px Dock 与 375px 手机巡检。

**阶段 4 · P2（不在本 RFC 承诺）** 忽略规则写入、PR 草稿建议、跨设备只读汇总、历史审计视图导出。

---

## 11. 关键权衡、失败模式与回滚

| 决策 | 取舍 | 失败模式 | 缓解 / 回滚 |
| --- | --- | --- | --- |
| `--git-common-dir` 哈希作身份 | 与现有 `createWorktree` 一致；代价一次 `rev-parse` | 仓库移动后旧 `repoId` 失效 | `git_repositories` 按 `common_dir` 重登记；旧行保留并标不可用 |
| 合并默认在目标工作树内执行，无工作树默认拒绝 | 不残留临时目录；代价要求目标已检出 | 目标分支无工作树无法直接合并 | 显式 `allowTempIntegration` 走临时集成分支 + CAS `update-ref`，失败清理不影响目标 ref |
| 手动提交走 `gitStage + gitCommit(noVerify:false)` | 满足逐文件勾选与钩子失败保留暂存区；与任务三阶段事务分岔 | 外部 pre-commit 钩子产生副作用 | 计划阶段检测钩子存在并在确认卡提示；单项失败不影响他项；如需完全回退将 `noVerify` 传回 `true` |
| 进程内锁 + Git 原生锁 | 不引新依赖；多 daemon 不互斥 | 并发写冲突 | Git 锁错误映射 `GIT_LOCKED`/`TARGET_BUSY`，提示稍后重试；不扩权为文件系统锁 |
| 指纹不持久化计划全文 | 表小、少泄露；执行前需重算 | 重算与计划生成实现不一致时误报 `PLAN_STALE` | 计划与重算共用同一 `computeFingerprint` 函数，测试覆盖同输入稳定 |
| `approvals.payload` 承载指纹 | 不改表结构、复用 `approval.resolve` | payload 结构需约定 | 仅新增 `actionType` 取值 `git.*` 与 payload 字段；回滚只需不创建这类审批 |
| 推送不确定态不重放 | 避免重复/错误推送 | 用户需手动核对 | `collab.reconcile` 只读 `ls-remote` 落定 |
| 迁移 | 只新增表 | 迁移失败 | 事务内 `CREATE TABLE IF NOT EXISTS`；回滚删新表定义，旧功能无感 |
| 远端开关默认关闭 | 最小权限 | 用户误以为手机可写 | 默认 `false`；开启仍需 `allowDispatch` + 每次 `approvalId`；关闭即回滚到只读 |

**开放项闭环**：`approvals.payload` 已核实为 JSON 列（`db/approvals.ts` INSERT 写入 `payload`），指纹可承载，无需新审批表；路由挂载点为 `transport/runtime/daemon-runtime.ts:151` 之后；外部工作树隔离默认 `os.tmpdir()` + 未登记项目子树，并预留 `git.isolatedPrefixes` 配置，不再阻塞。残留待实现期核对：`gitStage` 是否能暂存未跟踪文件（若不支持，仅在 `commit-executor` 内补 `git add -- <paths>`，不改 `gitStage` 语义）。

---

ARCH_RFC: READY
