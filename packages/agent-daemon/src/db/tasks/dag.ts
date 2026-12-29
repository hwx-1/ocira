import type Database from "better-sqlite3";

export function createDagRepository(db: Database.Database) {
  function upsertDagNode(record: {
    id: string;
    taskId: string;
    expertId: string;
    status: string;
    inputPayload?: string;
    outputPayload?: string;
  }) {
    const stmt = db.prepare(`
      INSERT INTO dag_nodes (id, task_id, expert_id, status, input_payload, output_payload, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        input_payload = COALESCE(excluded.input_payload, dag_nodes.input_payload),
        output_payload = CASE WHEN excluded.status='pending' THEN excluded.output_payload
          ELSE COALESCE(excluded.output_payload, dag_nodes.output_payload) END,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      record.id,
      record.taskId,
      record.expertId,
      record.status,
      record.inputPayload ?? null,
      record.outputPayload ?? null,
      Date.now()
    );
  }

  /** 自动运行结果：优先取最后完成节点的输出，避免 planner 的长计划淹没最终交付。 */
  function getLatestTaskOutput(taskId: string): string | null {
    const row = db.prepare(`SELECT output_payload as output FROM dag_nodes
      WHERE task_id = ? AND output_payload IS NOT NULL AND output_payload <> ''
      ORDER BY updated_at DESC LIMIT 1`).get(taskId) as { output: string } | undefined;
    return row?.output ?? null;
  }

  return { upsertDagNode, getLatestTaskOutput };
}
