import type Database from "better-sqlite3";
import type { WorktreeSource } from "@myagent/protocol-sdk";

export type TaskWorkspaceMemberKind = "worker" | "bot" | "group" | "task";

export type TaskWorkspaceState =
  | "pending"
  | "active"
  | "applied"
  | "discarded"
  | "missing"
  | "invalid"
  | "external";

export interface TaskWorkspaceBindingRecord {
  taskId: string;
  workspacePath: string;
  repoId: string | null;
  commonDir: string | null;
  primaryWorktree: string | null;
  repoName: string | null;
  memberKind: TaskWorkspaceMemberKind;
  memberId: string | null;
  workerId: string | null;
  botId: string | null;
  groupId: string | null;
  branch: string | null;
  worktreePath: string | null;
  baseRef: string | null;
  headSha: string | null;
  isolation: "local" | "worktree";
  source: WorktreeSource;
  state: TaskWorkspaceState;
  stateReason: string | null;
  taskStatus: string | null;
  createdAt: number;
  updatedAt: number;
  releasedAt: number | null;
}

export interface WorkspaceTaskRow {
  id: string;
  workspacePath: string;
  isolation: "local" | "worktree";
  worktreePath: string | null;
  branchName: string | null;
  baseRef: string | null;
  worktreeState: "active" | "applied" | "discarded" | null;
  status: string;
  workerId: string | null;
  botId: string | null;
  groupId: string | null;
}

export interface GitRepositoryRegistration {
  repoId: string;
  commonDir: string;
  primaryWorktree: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
}

export interface GitWorktreeRegistration {
  repoId: string;
  worktreePath: string;
  source: WorktreeSource;
  taskId: string | null;
  branch: string | null;
  stateJson: string | null;
  firstSeenAt: number;
  lastSeenAt: number;
}

export function createGitWorkspaceRepository(db: Database.Database) {
  const bindingSelect = `SELECT task_id as taskId, workspace_path as workspacePath, repo_id as repoId,
    common_dir as commonDir, primary_worktree as primaryWorktree, repo_name as repoName,
    member_kind as memberKind, member_id as memberId, worker_id as workerId, bot_id as botId,
    group_id as groupId, branch, worktree_path as worktreePath, base_ref as baseRef,
    head_sha as headSha, isolation, source, state, state_reason as stateReason,
    task_status as taskStatus, created_at as createdAt, updated_at as updatedAt,
    released_at as releasedAt FROM git_task_workspaces`;

  function getTaskWorkspaceBinding(taskId: string): TaskWorkspaceBindingRecord | undefined {
    return db.prepare(`${bindingSelect} WHERE task_id = ?`).get(taskId) as TaskWorkspaceBindingRecord | undefined;
  }

  function listTaskWorkspaceBindings(): TaskWorkspaceBindingRecord[] {
    return db.prepare(`${bindingSelect} ORDER BY updated_at DESC`).all() as TaskWorkspaceBindingRecord[];
  }

  function upsertTaskWorkspaceBinding(record: TaskWorkspaceBindingRecord): void {
    db.prepare(`INSERT INTO git_task_workspaces (
        task_id, workspace_path, repo_id, common_dir, primary_worktree, repo_name,
        member_kind, member_id, worker_id, bot_id, group_id, branch, worktree_path,
        base_ref, head_sha, isolation, source, state, state_reason, task_status,
        created_at, updated_at, released_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(task_id) DO UPDATE SET
        workspace_path = excluded.workspace_path,
        repo_id = excluded.repo_id,
        common_dir = excluded.common_dir,
        primary_worktree = excluded.primary_worktree,
        repo_name = excluded.repo_name,
        member_kind = excluded.member_kind,
        member_id = excluded.member_id,
        worker_id = excluded.worker_id,
        bot_id = excluded.bot_id,
        group_id = excluded.group_id,
        branch = excluded.branch,
        worktree_path = excluded.worktree_path,
        base_ref = excluded.base_ref,
        head_sha = excluded.head_sha,
        isolation = excluded.isolation,
        source = excluded.source,
        state = excluded.state,
        state_reason = excluded.state_reason,
        task_status = excluded.task_status,
        updated_at = excluded.updated_at,
        released_at = excluded.released_at`).run(
      record.taskId, record.workspacePath, record.repoId, record.commonDir, record.primaryWorktree,
      record.repoName, record.memberKind, record.memberId, record.workerId, record.botId,
      record.groupId, record.branch, record.worktreePath, record.baseRef, record.headSha,
      record.isolation, record.source, record.state, record.stateReason, record.taskStatus,
      record.createdAt, record.updatedAt, record.releasedAt
    );
  }

  function setTaskWorkspaceTaskStatus(taskId: string, status: string, now = Date.now()): void {
    db.prepare("UPDATE git_task_workspaces SET task_status = ?, updated_at = ? WHERE task_id = ?")
      .run(status, now, taskId);
  }

  /** 仅取工作树相关任务（历史任务兼容回填范围）；不触碰本地目录任务。 */
  function listWorkspaceTaskRows(limit = 500): WorkspaceTaskRow[] {
    return db.prepare(`SELECT id, workspace_path as workspacePath, isolation,
        worktree_path as worktreePath, branch_name as branchName, base_ref as baseRef,
        worktree_state as worktreeState, status, worker_id as workerId, bot_id as botId,
        group_id as groupId
      FROM tasks
      WHERE isolation = 'worktree' OR worktree_path IS NOT NULL
      ORDER BY updated_at DESC LIMIT ?`).all(limit) as WorkspaceTaskRow[];
  }

  function upsertGitRepositoryRegistration(
    repo: { repoId: string; commonDir: string; primaryWorktree: string; name: string },
    now = Date.now()
  ): void {
    db.prepare(`INSERT INTO git_repositories (repo_id, common_dir, primary_worktree, name, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(common_dir) DO UPDATE SET
        repo_id = excluded.repo_id,
        primary_worktree = excluded.primary_worktree,
        name = excluded.name,
        last_seen_at = excluded.last_seen_at`).run(
      repo.repoId, repo.commonDir, repo.primaryWorktree, repo.name, now, now
    );
  }

  function listGitRepositories(): GitRepositoryRegistration[] {
    return db.prepare(`SELECT repo_id as repoId, common_dir as commonDir, primary_worktree as primaryWorktree,
        name, created_at as createdAt, last_seen_at as lastSeenAt
      FROM git_repositories ORDER BY last_seen_at DESC`).all() as GitRepositoryRegistration[];
  }

  function upsertGitWorktreeRegistration(
    row: {
      repoId: string;
      worktreePath: string;
      source: WorktreeSource;
      taskId?: string | null;
      branch?: string | null;
      stateJson?: string | null;
    },
    now = Date.now()
  ): void {
    db.prepare(`INSERT INTO git_worktree_registry
        (repo_id, worktree_path, source, task_id, first_seen_at, last_seen_at, last_known_branch, last_known_state_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repo_id, worktree_path) DO UPDATE SET
        source = excluded.source,
        task_id = COALESCE(excluded.task_id, git_worktree_registry.task_id),
        last_seen_at = excluded.last_seen_at,
        last_known_branch = COALESCE(excluded.last_known_branch, git_worktree_registry.last_known_branch),
        last_known_state_json = COALESCE(excluded.last_known_state_json, git_worktree_registry.last_known_state_json)`)
      .run(
        row.repoId, row.worktreePath, row.source, row.taskId ?? null, now, now,
        row.branch ?? null, row.stateJson ?? null
      );
  }

  function listGitWorktreeRegistrations(repoId?: string): GitWorktreeRegistration[] {
    const select = `SELECT repo_id as repoId, worktree_path as worktreePath, source, task_id as taskId,
        last_known_branch as branch, last_known_state_json as stateJson,
        first_seen_at as firstSeenAt, last_seen_at as lastSeenAt
      FROM git_worktree_registry`;
    return (repoId
      ? db.prepare(`${select} WHERE repo_id = ? ORDER BY last_seen_at DESC`).all(repoId)
      : db.prepare(`${select} ORDER BY last_seen_at DESC`).all()) as GitWorktreeRegistration[];
  }

  return {
    getTaskWorkspaceBinding,
    listTaskWorkspaceBindings,
    upsertTaskWorkspaceBinding,
    setTaskWorkspaceTaskStatus,
    listWorkspaceTaskRows,
    upsertGitRepositoryRegistration,
    listGitRepositories,
    upsertGitWorktreeRegistration,
    listGitWorktreeRegistrations
  };
}
