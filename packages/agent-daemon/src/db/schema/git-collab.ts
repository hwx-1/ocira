import type Database from 'better-sqlite3';

export function migrateGitCollab(db:Database.Database) {
  db.exec(`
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
  `);
}
