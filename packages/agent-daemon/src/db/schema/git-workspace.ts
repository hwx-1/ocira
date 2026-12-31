import type Database from "better-sqlite3";

/**
 * 任务 ↔ 仓库 / 成员 / 分支 / 独立工作树 的持久化绑定（增量表，不改旧表）。
 * 与 `git_repositories` / `git_worktree_registry` 互补：本表以任务为主键，
 * 保存成员、基线（baseRef/headSha）、工作区状态与生命周期终态。
 * 迁移幂等，可重复执行。
 */
export function migrateGitWorkspace(db: Database.Database) {
  db.exec(`
CREATE TABLE IF NOT EXISTS git_task_workspaces (
  task_id TEXT PRIMARY KEY,
  workspace_path TEXT NOT NULL,
  repo_id TEXT,
  common_dir TEXT,
  primary_worktree TEXT,
  repo_name TEXT,
  member_kind TEXT NOT NULL DEFAULT 'task',
  member_id TEXT,
  worker_id TEXT,
  bot_id TEXT,
  group_id TEXT,
  branch TEXT,
  worktree_path TEXT,
  base_ref TEXT,
  head_sha TEXT,
  isolation TEXT NOT NULL DEFAULT 'local',
  source TEXT NOT NULL DEFAULT 'primary',
  state TEXT NOT NULL DEFAULT 'pending',
  state_reason TEXT,
  task_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  released_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_git_task_workspaces_repo ON git_task_workspaces(repo_id);
CREATE INDEX IF NOT EXISTS idx_git_task_workspaces_worktree ON git_task_workspaces(worktree_path);
`);
}
