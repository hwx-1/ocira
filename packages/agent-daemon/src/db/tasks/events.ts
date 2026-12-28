import type Database from "better-sqlite3";
import type { createTasksRepository } from "./tasks.js";

export function createEventsRepository(
  db: Database.Database,
  tasks: Pick<ReturnType<typeof createTasksRepository>, "getTask">
) {
  /** 追加任务事件到回放缓冲，返回全局递增 seq */
  function appendTaskEvent(taskId: string, event: Record<string, unknown>): number {
    const res = db
      .prepare("INSERT INTO task_events (task_id, event_json, created_at) VALUES (?, ?, ?)")
      .run(taskId, JSON.stringify(event), Date.now());
    return Number(res.lastInsertRowid);
  }

  /** Read just the latest lifecycle marker. Renames, queue updates and timing events must not erase a question. */
  function lastInputEvent(taskId: string): Record<string, unknown> | undefined {
    const row = db.prepare(`SELECT event_json FROM task_events WHERE recalled_at IS NULL AND task_id = ?
      AND json_extract(event_json, '$.type') IN ('task.finished','task.started','task.follow_up','task.round_recalled','task.turn_edited')
      ORDER BY seq DESC LIMIT 1`).get(taskId) as { event_json: string } | undefined;
    return row ? JSON.parse(row.event_json) : undefined;
  }

  /** 最近事件 / 向更早翻页：内部倒序取 limit+1，返回仍按 seq 升序，避免客户端再猜测顺序 */
  function getTaskEventPage(params: { taskId: string; beforeSeq?: number; limit?: number }) {
    const limit = Math.max(1, Math.min(params.limit ?? 200, 500));
    const beforeSeq = params.beforeSeq && params.beforeSeq > 0 ? params.beforeSeq : Number.MAX_SAFE_INTEGER;
    const rows = db
      .prepare(
        "SELECT seq, task_id, event_json, created_at FROM task_events WHERE recalled_at IS NULL AND task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?"
      )
      .all(params.taskId, beforeSeq, limit + 1) as { seq: number; task_id: string; event_json: string; created_at: number }[];
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    const events = page.map((r) => ({
      seq: r.seq,
      taskId: r.task_id,
      event: JSON.parse(r.event_json) as Record<string, unknown>,
      createdAt: r.created_at
    }));
    return {
      events,
      hasMore,
      nextBeforeSeq: hasMore && events.length > 0 ? events[0].seq : null,
      firstSeq: events[0]?.seq ?? null,
      lastSeq: events[events.length - 1]?.seq ?? null
    };
  }

  // seq is global, sparse after pruning and shared by all accounts. The
  // queue length must use the same task and recall predicate as the page.
  const visibleAfter = "recalled_at IS NULL AND task_id = ? AND seq > ?";
  function countTaskEventsAfter(taskId: string, sinceSeq: number) {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM task_events WHERE ${visibleAfter}`)
      .get(taskId, sinceSeq) as { n: number };
    return Number(row.n);
  }

  function getTaskEvents(params: { taskId?: string; sinceSeq?: number; limit?: number }) {
    const sinceSeq = params.sinceSeq ?? 0;
    const limit = Math.min(params.limit ?? 500, 2000);
    const rows = params.taskId
      ? db
          .prepare(`SELECT seq, task_id, event_json, created_at FROM task_events WHERE ${visibleAfter} ORDER BY seq ASC LIMIT ?`)
          .all(params.taskId, sinceSeq, limit)
      : db
          .prepare("SELECT seq, task_id, event_json, created_at FROM task_events WHERE recalled_at IS NULL AND seq > ? ORDER BY seq ASC LIMIT ?")
          .all(sinceSeq, limit);
    return (rows as { seq: number; task_id: string; event_json: string; created_at: number }[]).map((r) => ({
      seq: r.seq,
      taskId: r.task_id,
      event: JSON.parse(r.event_json) as Record<string, unknown>,
      createdAt: r.created_at
    }));
  }

  /** Keep the newest events when history exceeds the cap, in chronological order. */
  function getAllTaskEvents(taskId: string, maxRows = 50_000) {
    const pages: ReturnType<typeof getTaskEventPage>["events"][] = [];
    let beforeSeq: number | undefined;
    let remaining = Math.max(0, Math.floor(maxRows));
    while (remaining > 0) {
      const page = getTaskEventPage({ taskId, beforeSeq, limit: remaining });
      pages.push(page.events);
      if (!page.nextBeforeSeq) break;
      beforeSeq = page.nextBeforeSeq;
      remaining -= page.events.length;
    }
    return pages.reverse().flat();
  }

  function taskRewrittenSince(taskId: string, seq: number): boolean {
    // Cursors must actually belong to this task. A future or foreign high
    // watermark must not suppress conflict detection.
    if (!db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND seq=? AND recalled_at IS NULL").get(taskId, seq)) return true;
    return !!db.prepare(`SELECT 1 FROM task_events WHERE task_id = ? AND seq > ? AND recalled_at IS NULL
      AND json_extract(event_json, '$.type') IN ('task.turn_edited', 'task.round_recalled', 'task.started', 'task.follow_up') LIMIT 1`).get(taskId, seq);
  }

  /** Editing needs the exact boundary even if it precedes the replay window. */
  function followUpBoundary(taskId: string, round: number): number | undefined {
    const row = db.prepare(`SELECT seq FROM task_events WHERE recalled_at IS NULL AND task_id = ?
      AND json_extract(event_json, '$.type') = 'task.follow_up'
      AND json_extract(event_json, '$.round') = ? ORDER BY seq LIMIT 1`).get(taskId, round) as { seq: number } | undefined;
    return row?.seq;
  }

  /** A filtered-out event still consumes its cursor. Only an explicit pruning watermark indicates a gap. */
  function getTaskEventWindow(params: { taskId?: string; sinceSeq?: number; limit?: number }) {
    const sinceSeq = Math.max(0, Math.trunc(params.sinceSeq || 0));
    const limit = Math.max(1, Math.min(Math.trunc(params.limit || 500), 2000));
    const rows = getTaskEvents({ ...params, sinceSeq, limit });
    const nextSinceSeq = rows.at(-1)?.seq ?? sinceSeq;
    const hasMore = rows.length === limit && getTaskEvents({ taskId: params.taskId, sinceSeq: nextSinceSeq, limit: 1 }).length > 0;
    const watermark = (params.taskId
      ? db.prepare("SELECT pruned_to AS floor FROM task_event_watermarks WHERE task_id = ?").get(params.taskId)
      : db.prepare("SELECT MAX(pruned_to) AS floor FROM task_event_watermarks").get()) as { floor: number | null } | undefined;
    const historyPruned = sinceSeq < (watermark?.floor ?? 0);
    const task = historyPruned && params.taskId ? tasks.getTask(params.taskId) : undefined;
    return { events: rows, hasMore, nextSinceSeq, historyPruned,
      snapshot: task ? { taskId: task.id, status: task.status, round: task.round, headSeq: getMaxTaskEventSeq() } : undefined };
  }

  /** Bound stream text without dropping the current question, terminal receipt, or unresolved approval. */
  function pruneTaskEvents(maxRows: number) {
    db.transaction(() => {
      const cutoff = getMaxTaskEventSeq() - Math.max(1, maxRows);
      if (cutoff < 1) return;
      db.exec("CREATE TEMP TABLE IF NOT EXISTS prune_events(seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL)");
      db.prepare(`INSERT INTO prune_events(seq,task_id)
        SELECT seq,task_id FROM task_events WHERE seq <= ?
          AND seq NOT IN (
            SELECT MAX(e.seq) FROM task_events e JOIN tasks t ON t.id = e.task_id
            WHERE json_extract(e.event_json,'$.type') IN (
              'task.finished','task.started','task.follow_up','task.turn_edited','task.round_recalled',
              'worktree.committed','worktree.applied','worktree.discarded')
            GROUP BY e.task_id, CASE json_extract(e.event_json,'$.type')
              WHEN 'task.turn_edited' THEN 'edit' WHEN 'task.round_recalled' THEN 'recall'
              WHEN 'worktree.committed' THEN 'commit' WHEN 'worktree.applied' THEN 'delivery'
              WHEN 'worktree.discarded' THEN 'delivery' ELSE 'state' END
          )
          AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.id = json_extract(task_events.event_json,'$.approvalId')
            AND a.status = 'pending')`).run(cutoff);
      db.exec(`INSERT INTO task_event_watermarks(task_id, pruned_to)
          SELECT task_id,MAX(seq) FROM prune_events GROUP BY task_id
          ON CONFLICT(task_id) DO UPDATE SET pruned_to = MAX(pruned_to,excluded.pruned_to);
        DELETE FROM task_events WHERE seq IN (SELECT seq FROM prune_events);
        DELETE FROM prune_events;`);
    })();
  }

  /** 当前回放缓冲的最大 seq（远控订阅返回 headSeq 用；空表为 0） */
  function getMaxTaskEventSeq(): number {
    const row = db.prepare("SELECT MAX(seq) AS seq FROM task_events").get() as { seq: number | null } | undefined;
    return row?.seq === null || row?.seq === undefined ? 0 : Number(row.seq);
  }

  return {
    appendTaskEvent, lastInputEvent, getTaskEventPage, getTaskEvents, countTaskEventsAfter, getAllTaskEvents, followUpBoundary, taskRewrittenSince,
    getTaskEventWindow, pruneTaskEvents, getMaxTaskEventSeq
  };
}
