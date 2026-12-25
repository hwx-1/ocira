import type Database from "better-sqlite3";
import type { BotRunStatus, BotTriggerType } from "@myagent/protocol-sdk";
import { botCloudOwner } from "../../system/bot-identity.js";
import { VISIBLE_BOT } from "./records.js";

// The first page and history pruning use the same definition of unresolved work.
const BOT_RUN_PRIORITY = `CASE
  WHEN status IN ('waiting_input','waiting_approval') THEN 0
  WHEN status IN ('running','queued') THEN 1
  WHEN status='completed' AND EXISTS (
    SELECT 1 FROM bot_run_receipts r
    JOIN task_checkpoints c ON c.attempt_id=r.attempt_id
    JOIN tasks t ON t.id=c.task_id AND t.round=c.round
    WHERE r.run_id=bot_runs.id AND r.decision IS NULL AND t.status='completed'
      AND t.id=bot_runs.task_id AND t.bot_id=bot_runs.bot_id
      AND NOT EXISTS (SELECT 1 FROM github_check_sources g WHERE g.run_id=r.run_id AND g.superseded=1)
  ) THEN 2 ELSE 3 END`;

export interface BotRunRow {
  id: string;
  automation_id: string;
  bot_id: string;
  trigger_type: BotTriggerType;
  status: BotRunStatus;
  scheduled_key: string | null;
  scheduled_at: number | null;
  scheduled_timezone: string | null;
  delivery_id: string | null;
  event_name: string | null;
  task_id: string | null;
  worker_id: string | null;
  project_path: string | null;
  prompt: string;
  result: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  updated_at: number;
}

export function createBotRunsRepository(db: Database.Database) {
  /** 原子创建运行；scheduledKey/deliveryId 唯一冲突时返回已有运行（duplicated=true） */
  function createBotRun(row: {
    id: string;
    automationId: string;
    botId: string;
    triggerType: BotTriggerType;
    status?: BotRunStatus;
    scheduledKey?: string | null;
    scheduledAt?: number;
    scheduledTimezone?: string;
    deliveryId?: string | null;
    eventName?: string | null;
    projectPath: string | null;
    prompt: string;
  }): { run: BotRunRow; duplicated: boolean } {
    const now = Date.now();
    try {
      db.prepare(`INSERT INTO bot_runs
        (id, automation_id, bot_id, trigger_type, status, scheduled_key, scheduled_at, scheduled_timezone, delivery_id, event_name,
         project_path, prompt, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          row.id, row.automationId, row.botId, row.triggerType, row.status ?? "queued",
          row.scheduledKey ?? null, row.scheduledAt ?? null, row.scheduledTimezone ?? null, row.deliveryId ?? null, row.eventName ?? null,
          row.projectPath, row.prompt, now, now
        );
      return { run: getBotRun(row.id)!, duplicated: false };
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "SQLITE_CONSTRAINT_UNIQUE" && code !== "SQLITE_CONSTRAINT") throw err;
      const existing = row.scheduledKey
        ? db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND scheduled_key = ?").get(row.automationId, row.scheduledKey) as BotRunRow | undefined
        : row.deliveryId
          ? db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND delivery_id = ?").get(row.automationId, row.deliveryId) as BotRunRow | undefined
          : undefined;
      if (!existing) throw err;
      return { run: existing, duplicated: true };
    }
  }

  function getBotRun(id: string): BotRunRow | undefined {
    return db.prepare("SELECT * FROM bot_runs WHERE id = ?").get(id) as BotRunRow | undefined;
  }

  function getBotRunByTask(taskId: string): BotRunRow | undefined {
    return db.prepare("SELECT * FROM bot_runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1").get(taskId) as BotRunRow | undefined;
  }

  function getBotRunByDelivery(automationId: string, deliveryId: string): BotRunRow | undefined {
    return db.prepare("SELECT * FROM bot_runs WHERE automation_id = ? AND delivery_id = ?").get(automationId, deliveryId) as BotRunRow | undefined;
  }

  function listBotRuns(params: { botId?: string; automationId?: string; limit?: number; offset?: number; prioritizeOpen?: boolean } = {}): { runs: BotRunRow[]; total: number } {
    const where: string[] = [`bot_id ${VISIBLE_BOT}`];
    const args: unknown[] = [botCloudOwner()];
    if (params.botId) { where.push("bot_id = ?"); args.push(params.botId); }
    if (params.automationId) { where.push("automation_id = ?"); args.push(params.automationId); }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const offset = Math.max(0, params.offset ?? 0);
    const total = (db.prepare(`SELECT COUNT(*) as n FROM bot_runs ${clause}`).get(...args) as { n: number }).n;
    const priority = params.prioritizeOpen ? BOT_RUN_PRIORITY + ", " : "";
    const runs = db.prepare(`SELECT * FROM bot_runs ${clause} ORDER BY ${priority}created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as BotRunRow[];
    return { runs, total };
  }

  /** 条件状态更新：终态不可被旧事件覆盖；返回是否实际推进 */
  function updateBotRun(id: string, patch: {
    status?: BotRunStatus;
    taskId?: string | null;
    workerId?: string | null;
    result?: string | null;
    error?: string | null;
    projectPath?: string | null;
    startedAt?: number | null;
    finishedAt?: number | null;
  }): boolean {
    const cur = getBotRun(id);
    if (!cur) return false;
    const terminal = new Set<BotRunStatus>(["completed", "failed", "cancelled", "interrupted", "skipped"]);
    if (terminal.has(cur.status) && patch.status !== undefined && patch.status !== cur.status) return false;
    const nextStatus = patch.status ?? cur.status;
    const now = Date.now();
    const startedAt = patch.startedAt === undefined ? cur.started_at : patch.startedAt;
    const finishedAt = patch.finishedAt === undefined
      ? (terminal.has(nextStatus) && !terminal.has(cur.status) ? now : cur.finished_at)
      : patch.finishedAt;
    return db.prepare(`UPDATE bot_runs SET status = ?, task_id = ?, worker_id = ?, result = ?, error = ?, project_path = ?,
      started_at = ?, finished_at = ?, updated_at = ? WHERE id = ?`)
      .run(
        nextStatus,
        patch.taskId === undefined ? cur.task_id : patch.taskId,
        patch.workerId === undefined ? cur.worker_id : patch.workerId,
        patch.result === undefined ? cur.result : patch.result,
        patch.error === undefined ? cur.error : patch.error,
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        startedAt, finishedAt, now, id
      ).changes > 0;
  }

  function hasActiveBotRun(automationId: string, exceptRunId?: string): boolean {
    const excluded = new Set<BotRunStatus>(["completed", "failed", "cancelled", "interrupted", "skipped"]);
    const placeholders = [...excluded].map(() => "?").join(",");
    const args: unknown[] = [automationId, ...excluded];
    let sql = `SELECT COUNT(*) as n FROM bot_runs WHERE automation_id = ? AND status NOT IN (${placeholders})`;
    if (exceptRunId) { sql += " AND id <> ?"; args.push(exceptRunId); }
    return (db.prepare(sql).get(...args) as { n: number }).n > 0;
  }

  function interruptOrphanedBotRuns(): number {
    const now = Date.now();
    return db.transaction(() => {
      // 先终结关联任务，尤其是 queued：否则启动后的 pumpQueue 会把已显示 interrupted 的运行重新跑起来。
      db.prepare(`WITH RECURSIVE affected(id) AS (
          SELECT task_id FROM bot_runs
          WHERE status IN ('queued', 'running', 'waiting_approval', 'interrupted') AND task_id IS NOT NULL
          UNION
          SELECT child.id FROM tasks child JOIN affected parent ON child.parent_task_id = parent.id
        )
        UPDATE tasks SET status = 'interrupted', claimed_by = NULL, updated_at = ?
        WHERE status IN ('queued', 'running') AND id IN (SELECT id FROM affected)`).run(now);
      return db.prepare(`UPDATE bot_runs SET status = 'interrupted', error = ?, finished_at = ?, updated_at = ?
        WHERE status IN ('queued', 'running', 'waiting_approval')`)
        .run("Daemon 重启，无法恢复的自动运行已中断；请检查关联任务后手动重试。", now, now).changes;
    })();
  }

  function pruneBotRuns(automationId: string, keep = 200) {
    db.prepare(`DELETE FROM bot_runs WHERE automation_id = ? AND (${BOT_RUN_PRIORITY})=3 AND id IN (
      SELECT id FROM bot_runs WHERE automation_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?
    )`).run(automationId, automationId, keep);
  }

  return {
    createBotRun, getBotRun, getBotRunByTask, getBotRunByDelivery, listBotRuns, updateBotRun,
    hasActiveBotRun, interruptOrphanedBotRuns, pruneBotRuns
  };
}
