/**
 * 任务工作区生命周期接入（RFC-001 §4.1/§4.2 共享仓库身份 + 独立 Worktree 生命周期）。
 *
 * 复用已落地的 Git 地基（`git/repository.ts` / `git/worktrees.ts` / `git/task-branch-map.ts`），
 * 不重复实现仓库识别或工作树创建：
 * - 创建/派发：记录任务 ↔ 成员 ↔ 仓库 ↔ 分支 ↔ 独立工作树 ↔ 基线；
 * - 执行中：目录失效 / 仓库漂移标为 missing/invalid，但运行中任务不被清理或改写归属；
 * - 应用/丢弃：同步工作树生命周期终态；
 * - 重启恢复：保留工作树与绑定，不删除、不重建，仅刷新状态与任务终态；
 * - 历史任务：缺绑定行时按 tasks 现状回填（不重放创建动作）；
 * - 外部工作区：未归属任务的仓库工作树标 external / orica_orphan / primary。
 */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { WorktreeSource } from "@myagent/protocol-sdk";
import {
  createGitWorkspaceRepository,
  type TaskWorkspaceBindingRecord,
  type TaskWorkspaceMemberKind,
  type TaskWorkspaceState,
  type WorkspaceTaskRow
} from "../db/git-workspace.js";
import { GitCollabError } from "../git/errors.js";
import { runGit } from "../git/exec.js";
import { identifyRepository, locateRepository } from "../git/repository.js";
import { listWorktreesDetailed } from "../git/worktrees.js";
import type { WorktreeInfo } from "../sandbox/git-worktree.js";

const RUNNING_STATUSES = new Set(["running", "queued", "claimed"]);

export interface TaskWorkspaceLike {
  id: string;
  workspacePath: string;
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  status?: string;
  workerId?: string | null;
  botId?: string | null;
  groupId?: string | null;
}

export interface TaskRepositoryIdentity {
  repoId: string;
  commonDir: string;
  primaryWorktree: string;
  name: string;
}

function realOrRaw(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

/** 运行中/排队中的任务共享工作树受保护：不得回收、不得改写成失效归属。 */
export function isTaskExecutionProtected(task: Pick<TaskWorkspaceLike, "status">): boolean {
  return Boolean(task.status && RUNNING_STATUSES.has(task.status));
}

export function taskMemberOf(
  task: Pick<TaskWorkspaceLike, "id" | "workerId" | "botId" | "groupId">
): { kind: TaskWorkspaceMemberKind; id: string | null } {
  if (task.workerId) return { kind: "worker", id: task.workerId };
  if (task.botId) return { kind: "bot", id: task.botId };
  if (task.groupId) return { kind: "group", id: task.groupId };
  return { kind: "task", id: task.id };
}

/** 解析任务主项目的共享仓库身份（走既有 `identifyRepository`）。 */
export function identifyTaskRepository(workspacePath: string): TaskRepositoryIdentity | null {
  try {
    const identity = identifyRepository(workspacePath, { allowTmpdir: true });
    return {
      repoId: identity.repoId,
      commonDir: identity.commonDir,
      primaryWorktree: identity.primaryWorktree,
      name: identity.name
    };
  } catch (err) {
    if (err instanceof GitCollabError) return null;
    return null;
  }
}

function headOf(worktreePath: string): string | null {
  try {
    return runGit(worktreePath, ["rev-parse", "HEAD"]).trim() || null;
  } catch {
    return null;
  }
}

function isDirectory(target: string): boolean {
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  return Boolean(stat?.isDirectory());
}

function commonDirOf(worktreePath: string): string | null {
  try {
    return locateRepository(worktreePath).commonDir;
  } catch {
    return null;
  }
}

/** 从工作树自身核实仓库和 HEAD，不能依赖主仓库中可能过期的 worktree 列表。 */
function readWorktreeRevision(worktreePath: string) {
  try {
    const raw = runGit(worktreePath, [
      "rev-parse", "--is-inside-work-tree", "--is-bare-repository", "--git-common-dir", "--verify", "HEAD"
    ], { raw: true });
    // 路径可能包含空格和换行，仅按前两个布尔值及末尾完整的对象 ID 定界。
    const fields = /^(true|false)\n(true|false)\n([\s\S]+)\n([a-f0-9]{40}(?:[a-f0-9]{24})?)\n$/.exec(raw);
    if (fields && (fields[1] === "true" || fields[2] === "true")) {
      const commonDir = fs.realpathSync.native(path.resolve(fs.realpathSync.native(worktreePath), fields[3]));
      return { commonDir, headSha: fields[4] };
    }
  } catch { /* 无 HEAD、旧版 Git 或路径无法解析时，沿用独立的仓库校验与 HEAD 回退。 */ }
  return null;
}

export interface WorkspaceInspection {
  state: TaskWorkspaceState;
  reason: string | null;
}

type WorkspaceTarget = Pick<TaskWorkspaceLike, "isolation" | "worktreePath" | "worktreeState">;

/**
 * 判定任务工作区当前状态（只读，不改任何 Git 状态）。
 * 终态（applied/discarded）优先；工作树目录缺失 → missing；目录存在但不是同一仓库工作树 → invalid。
 */
export function inspectTaskWorkspace(
  task: WorkspaceTarget,
  expectedCommonDir: string | null
): WorkspaceInspection {
  return inspectWorkspace(task, expectedCommonDir, false);
}

function inspectWorkspace(
  task: WorkspaceTarget,
  expectedCommonDir: string | null,
  includeRevision: boolean
): WorkspaceInspection & { headSha?: string } {
  if (task.worktreeState === "discarded") return { state: "discarded", reason: null };
  if (task.worktreeState === "applied") return { state: "applied", reason: null };
  if (task.isolation !== "worktree") return { state: "active", reason: null };
  if (!task.worktreePath) return { state: "pending", reason: "worktree-not-materialized" };
  if (!isDirectory(task.worktreePath)) return { state: "missing", reason: "worktree-directory-missing" };
  if (expectedCommonDir) {
    const revision = includeRevision ? readWorktreeRevision(task.worktreePath) : null;
    const actual = revision?.commonDir ?? commonDirOf(task.worktreePath);
    if (!actual) return { state: "invalid", reason: "not-a-worktree" };
    if (realOrRaw(actual) !== realOrRaw(expectedCommonDir)) {
      return { state: "invalid", reason: "repo-common-dir-mismatch" };
    }
    if (revision) return { state: "active", reason: null, headSha: revision.headSha };
  }
  return { state: "active", reason: null };
}

function publicBinding(record: TaskWorkspaceBindingRecord): TaskWorkspaceBindingRecord {
  return {
    ...record,
    workspacePath: record.workspacePath ? realOrRaw(record.workspacePath) : record.workspacePath,
    worktreePath: record.worktreePath ? realOrRaw(record.worktreePath) : null
  };
}

export function getTaskWorkspaceBinding(
  db: Database.Database,
  taskId: string
): TaskWorkspaceBindingRecord | undefined {
  const record = createGitWorkspaceRepository(db).getTaskWorkspaceBinding(taskId);
  return record ? publicBinding(record) : undefined;
}

export interface BindTaskWorkspaceOptions {
  now?: number;
  /** 若本轮刚创建/复用了工作树，传入其信息（与 tasks 行一致）。 */
  worktree?: Pick<WorktreeInfo, "worktreePath" | "branch" | "baseRef"> | null;
  /** 仅由启动恢复使用：不覆盖已有绑定的创建时间。 */
  task?: TaskWorkspaceLike;
}

function loadTaskRow(db: Database.Database, taskId: string): WorkspaceTaskRow | undefined {
  const row = db.prepare(`SELECT id, workspace_path as workspacePath, isolation,
      worktree_path as worktreePath, branch_name as branchName, base_ref as baseRef,
      worktree_state as worktreeState, status, worker_id as workerId, bot_id as botId,
      group_id as groupId
    FROM tasks WHERE id = ?`).get(taskId) as WorkspaceTaskRow | undefined;
  return row;
}

/**
 * 创建/刷新任务工作区绑定。
 * - 任务创建、派发、首次物化工作树、恢复与终态同步都走这里；
 * - 幂等：重复派发同一任务不会生成新绑定或覆盖已有工作树归属；
 * - 仓库识别失败（非 Git / 目录不可用）仍记录绑定并以 local/invalid 说明，不抛错阻断任务创建。
 */
export function bindTaskWorkspace(
  db: Database.Database,
  taskId: string,
  options: BindTaskWorkspaceOptions = {}
): TaskWorkspaceBindingRecord {
  return bindWorkspace(db, taskId, options);
}

function bindWorkspace(
  db: Database.Database,
  taskId: string,
  options: BindTaskWorkspaceOptions,
  recoveryIdentities?: Map<string, TaskRepositoryIdentity>
): TaskWorkspaceBindingRecord {
  const repo = createGitWorkspaceRepository(db);
  const task = options.task ?? (loadTaskRow(db, taskId) as TaskWorkspaceLike | undefined);
  if (!task) throw new Error(`任务不存在: ${taskId}`);
  const now = options.now ?? Date.now();
  const existing = repo.getTaskWorkspaceBinding(taskId);
  // 纯本地目录任务（无工作树、无既有绑定）不做仓库识别，避免每次收尾都启动 Git 子进程。
  if (task.isolation !== "worktree" && !task.worktreePath && !existing && !options.worktree) {
    const member = taskMemberOf(task);
    const now = options.now ?? Date.now();
    const record: TaskWorkspaceBindingRecord = {
      taskId, workspacePath: task.workspacePath, repoId: null, commonDir: null, primaryWorktree: null,
      repoName: null, memberKind: member.kind, memberId: member.id, workerId: task.workerId ?? null,
      botId: task.botId ?? null, groupId: task.groupId ?? null, branch: null, worktreePath: null,
      baseRef: null, headSha: null, isolation: task.isolation, source: "primary", state: "active",
      stateReason: null, taskStatus: task.status ?? null, createdAt: now, updatedAt: now, releasedAt: null
    };
    repo.upsertTaskWorkspaceBinding(record);
    return publicBinding(record);
  }
  const worktree = options.worktree
    ? {
        worktreePath: options.worktree.worktreePath,
        branch: options.worktree.branch,
        baseRef: options.worktree.baseRef
      }
    : null;

  const workspacePath = realOrRaw(task.workspacePath);
  const worktreePath = worktree?.worktreePath ?? task.worktreePath ?? existing?.worktreePath ?? null;
  const branch = worktree?.branch ?? task.branchName ?? existing?.branch ?? null;
  const baseRef = worktree?.baseRef ?? task.baseRef ?? existing?.baseRef ?? null;

  // 一次识别失败不能让整个项目跳过归属校验。已有绑定仍可用于核对原仓库。
  const cached = recoveryIdentities?.get(workspacePath);
  const identity = cached ?? identifyTaskRepository(workspacePath);
  if (!cached && identity) recoveryIdentities?.set(workspacePath, identity);
  const member = taskMemberOf(task);
  const effective: WorkspaceTarget = {
    isolation: task.isolation,
    worktreePath,
    worktreeState: task.worktreeState
  };
  const expected = identity?.commonDir ?? (recoveryIdentities ? existing?.commonDir : null);
  const inspection = inspectWorkspace(effective, expected ?? null, !!recoveryIdentities);
  const source: WorktreeSource =
    task.isolation !== "worktree" ? "primary" : worktreePath ? "orica_task" : "primary";
  const protectedTask = isTaskExecutionProtected(task);

  // 运行中任务：已有有效绑定不得被降级；目录暂不可读也保留 active（保护执行中的工作树）。
  let state = inspection.state;
  let stateReason = inspection.reason;
  if (protectedTask && existing && (state === "missing" || state === "invalid") && existing.state === "active") {
    state = "active";
    stateReason = `protected:${inspection.reason ?? inspection.state}`;
  }

  const record: TaskWorkspaceBindingRecord = {
    taskId,
    workspacePath,
    repoId: identity?.repoId ?? existing?.repoId ?? null,
    commonDir: identity?.commonDir ?? existing?.commonDir ?? null,
    primaryWorktree: identity?.primaryWorktree ?? existing?.primaryWorktree ?? null,
    repoName: identity?.name ?? existing?.repoName ?? null,
    memberKind: member.kind,
    memberId: member.id,
    workerId: task.workerId ?? null,
    botId: task.botId ?? null,
    groupId: task.groupId ?? null,
    branch,
    worktreePath,
    baseRef,
    headSha: worktreePath && state === "active"
      ? inspection.headSha ?? headOf(worktreePath) ?? baseRef
      : existing?.headSha ?? baseRef,
    isolation: task.isolation,
    source,
    state,
    stateReason,
    taskStatus: task.status ?? existing?.taskStatus ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    releasedAt: existing?.releasedAt ?? null
  };
  repo.upsertTaskWorkspaceBinding(record);

  if (identity) {
    repo.upsertGitRepositoryRegistration(identity, now);
    if (worktreePath) {
      repo.upsertGitWorktreeRegistration(
        {
          repoId: identity.repoId,
          worktreePath: realOrRaw(worktreePath),
          source,
          taskId,
          branch,
          stateJson: JSON.stringify({ state, branch, baseRef, at: now })
        },
        now
      );
    }
  }
  return publicBinding(record);
}

/** 同步任务状态到绑定（终态/中断恢复），不改工作树文件与分支。 */
export function syncTaskWorkspaceTaskStatus(
  db: Database.Database,
  taskId: string,
  status: string,
  now = Date.now()
): TaskWorkspaceBindingRecord | undefined {
  const repo = createGitWorkspaceRepository(db);
  if (!repo.getTaskWorkspaceBinding(taskId)) return undefined;
  repo.setTaskWorkspaceTaskStatus(taskId, status, now);
  return getTaskWorkspaceBinding(db, taskId);
}

/** 工作树应用/丢弃后刷新绑定（保留历史记录，只更新状态与时间戳）。 */
export function refreshTaskWorkspaceBinding(
  db: Database.Database,
  taskId: string,
  options: { now?: number; worktreeState?: "active" | "applied" | "discarded" } = {}
): TaskWorkspaceBindingRecord | undefined {
  const row = loadTaskRow(db, taskId);
  if (!row) return undefined;
  if (options.worktreeState !== undefined) {
    row.worktreeState = options.worktreeState;
  }
  // 仅工作树任务（或已有绑定行）需要刷新；本地目录任务不触碰仓库识别。
  if (row.isolation !== "worktree" && !row.worktreePath && !createGitWorkspaceRepository(db).getTaskWorkspaceBinding(taskId)) {
    return undefined;
  }
  return bindTaskWorkspace(db, taskId, { task: row as TaskWorkspaceLike, now: options.now });
}

/**
 * 重启恢复：只刷新绑定与状态，绝不创建/删除工作树、不改分支、不重放应用。
 * 历史任务（无绑定行）在此按 tasks 现状补记，兼容旧数据。
 */
export function reconcileTaskWorkspacesAfterRecovery(
  db: Database.Database,
  options: { now?: number; limit?: number; onProgress?: () => void } = {}
): { total: number; created: number; updated: number; protectedSkipped: number } {
  const repo = createGitWorkspaceRepository(db);
  const now = options.now ?? Date.now();
  const rows = repo.listWorkspaceTaskRows(options.limit ?? 500);
  // 仅本轮恢复共享主项目识别结果。独立工作树仍逐个检查，正常派发和下一次恢复均重新识别。
  const identities = new Map<string, TaskRepositoryIdentity>();
  let created = 0;
  let updated = 0;
  let protectedSkipped = 0;
  for (const row of rows) {
    const existing = repo.getTaskWorkspaceBinding(row.id);
    if (isTaskExecutionProtected(row) && existing) {
      protectedSkipped++;
      continue;
    }
    const before = existing?.state;
    const after = bindWorkspace(db, row.id, { task: row, now }, identities);
    options.onProgress?.();
    if (!existing) created++;
    else if (before !== after.state || existing.taskStatus !== after.taskStatus) updated++;
  }
  return { total: rows.length, created, updated, protectedSkipped };
}

export interface ExternalWorkspaceRecognition {
  repoId: string;
  registered: number;
  external: Array<{ worktreePath: string; branch: string | null; source: WorktreeSource; taskId?: string }>;
}

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 外部工作区识别：枚举仓库全部工作树，未归属任务的登记为 external / orica_orphan / primary。
 * 只写登记表，不创建/删除/修改任何工作树或分支。
 */
export function recognizeExternalWorktrees(
  db: Database.Database,
  workspacePath: string,
  options: { now?: number; worktreeRoot?: string } = {}
): ExternalWorkspaceRecognition | null {
  const repo = createGitWorkspaceRepository(db);
  const identity = identifyTaskRepository(workspacePath);
  if (!identity) return null;
  const now = options.now ?? Date.now();
  const bindings = repo.listTaskWorkspaceBindings();
  const byPath = new Map<string, TaskWorkspaceBindingRecord>();
  for (const binding of bindings) {
    if (binding.worktreePath && binding.repoId === identity.repoId) byPath.set(realOrRaw(binding.worktreePath), binding);
  }
  const { entries } = listWorktreesDetailed(identity.primaryWorktree);
  const external: ExternalWorkspaceRecognition["external"] = [];
  let registered = 0;
  entries.forEach((entry, index) => {
    const real = realOrRaw(entry.worktreePath);
    const binding = byPath.get(real);
    const source: WorktreeSource = binding
      ? "orica_task"
      : index === 0 && !entry.bare
        ? "primary"
        : options.worktreeRoot && contains(realOrRaw(options.worktreeRoot), real)
          ? "orica_orphan"
          : "external";
    repo.upsertGitWorktreeRegistration(
      {
        repoId: identity.repoId,
        worktreePath: real,
        source,
        taskId: binding?.taskId ?? null,
        branch: entry.branch
      },
      now
    );
    registered++;
    if (source === "external" || source === "orica_orphan") {
      external.push({
        worktreePath: real,
        branch: entry.branch,
        source,
        ...(binding?.taskId ? { taskId: binding.taskId } : {})
      });
    }
  });
  repo.upsertGitRepositoryRegistration(identity, now);
  return { repoId: identity.repoId, registered, external };
}

/** 运行中任务保护用：现有绑定若处于待物化/活跃，禁止外部清理路径误删。 */
export function assertTaskWorkspaceProtected(
  db: Database.Database,
  taskId: string
): TaskWorkspaceBindingRecord | undefined {
  const binding = getTaskWorkspaceBinding(db, taskId);
  if (!binding) return undefined;
  if (isTaskExecutionProtected({ status: binding.taskStatus ?? undefined }) && binding.state === "active") {
    return binding;
  }
  return binding;
}
