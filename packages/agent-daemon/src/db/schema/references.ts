import type Database from "better-sqlite3";

export function migrateReferences(db: Database.Database) {
  // 老任务保持 open / claimed 语义；不回扫历史聊天，也不把老任务自动转成待派发任务。
  for (const [table, columns] of [
    ["bot_runs", ["scheduled_timezone"]],
    ["bot_webhook_deliveries", ["content_hash"]],
    ["approvals", ["attempt_id", "file_result"]],
    ["tool_calls", ["attempt_id"]],
    ["task_checkpoints", ["continuity"]],
    ["group_members", ["membership_id"]],
    ["task_attempts", ["group_membership"]],
    ["group_requests", ["target_membership"]],
    ["decision_gates", ["source_attempt_id"]],
    ["group_messages", ["request_id", "send_result", "author_id"]],
    ["worker_instructions", ["return_attempt_id", "desktop_owner"]],
    ["group_board_tasks", ["proposal", "proposal_key", "prerequisite_id", "assignee_bot_id", "plan_source", "plan_dependencies", "plan_kind", "plan_contract", "delivery_attempt_id", "failure_history", "plan_recovery"]]
  ] as const) {
    const existing = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    for (const column of columns) {
      if (!existing.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
  }
  db.exec(`
      UPDATE group_members SET membership_id=lower(hex(randomblob(16))) WHERE membership_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_attempt_approvals ON approvals(attempt_id) WHERE attempt_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_send_request ON group_messages(group_id, request_id) WHERE request_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_return_attempt ON worker_instructions(return_attempt_id) WHERE return_attempt_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_proposal_source
        ON group_board_tasks(group_id, json_extract(proposal, '$.sourceMessageId')) WHERE proposal IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_group_proposal_key ON group_board_tasks(group_id, proposal_key)
        WHERE proposal_key IS NOT NULL AND status NOT IN ('completed','failed','cancelled');
      CREATE INDEX IF NOT EXISTS idx_group_board_prerequisite ON group_board_tasks(group_id,prerequisite_id)
        WHERE prerequisite_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_group_board_worker ON group_board_tasks(task_id) WHERE task_id IS NOT NULL;
    `);
}
