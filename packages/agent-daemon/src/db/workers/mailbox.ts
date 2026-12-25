import type Database from "better-sqlite3";

export interface MailboxMessageRow {
  id: number;
  worker_id: string | null;
  to_addr: string;
  type: string;
  subject: string;
  body: string;
  priority: number;
  delivery: string;
  reply_to: number | null;
  request_id: string | null;
  state: string;
  created_at: number;
  handled_at: number | null;
}

export function createMailboxRepository(db: Database.Database) {
  function appendMailboxMessage(row: {
    workerId?: string | null;
    to: string;
    type: string;
    subject?: string;
    body?: string;
    priority?: number;
    delivery?: "queue" | "immediate";
    replyTo?: number | null;
    requestId?: string | null;
  }): MailboxMessageRow {
    const now = Date.now();
    const res = db
      .prepare(
        `INSERT INTO mailbox_messages (worker_id, to_addr, type, subject, body, priority, delivery, reply_to, request_id, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        row.workerId ?? null,
        row.to,
        row.type,
        row.subject ?? "",
        row.body ?? "",
        row.priority ?? 0,
        row.delivery ?? "queue",
        row.replyTo ?? null,
        row.requestId ?? null,
        now
      );
    return {
      id: Number(res.lastInsertRowid),
      worker_id: row.workerId ?? null,
      to_addr: row.to,
      type: row.type,
      subject: row.subject ?? "",
      body: row.body ?? "",
      priority: row.priority ?? 0,
      delivery: row.delivery ?? "queue",
      reply_to: row.replyTo ?? null,
      request_id: row.requestId ?? null,
      state: "pending",
      created_at: now,
      handled_at: null
    };
  }

  function getMailboxMessage(id: number): MailboxMessageRow | undefined {
    return db.prepare("SELECT * FROM mailbox_messages WHERE id = ?").get(id) as MailboxMessageRow | undefined;
  }

  function findMailboxByRequestId(requestId: string, to?: string): MailboxMessageRow | undefined {
    return to
      ? (db
          .prepare("SELECT * FROM mailbox_messages WHERE to_addr = ? AND request_id = ? ORDER BY id DESC LIMIT 1")
          .get(to, requestId) as MailboxMessageRow | undefined)
      : (db
          .prepare("SELECT * FROM mailbox_messages WHERE request_id = ? ORDER BY id DESC LIMIT 1")
          .get(requestId) as MailboxMessageRow | undefined);
  }

  function listMailboxMessages(params: { to?: string; workerId?: string; pendingOnly?: boolean; limit?: number }): MailboxMessageRow[] {
    const conds: string[] = [];
    const args: unknown[] = [];
    if (params.to) {
      conds.push("to_addr = ?");
      args.push(params.to);
    }
    if (params.workerId) {
      conds.push("worker_id = ?");
      args.push(params.workerId);
    }
    if (params.pendingOnly) conds.push("state = 'pending'");
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    args.push(params.limit ?? 200);
    return db.prepare(`SELECT * FROM mailbox_messages ${where} ORDER BY id DESC LIMIT ?`).all(...args) as MailboxMessageRow[];
  }

  function markMailboxHandled(id: number): boolean {
    return (
      db
        .prepare("UPDATE mailbox_messages SET state = 'handled', handled_at = ? WHERE id = ? AND state = 'pending'")
        .run(Date.now(), id).changes > 0
    );
  }

  return {
    appendMailboxMessage, getMailboxMessage, findMailboxByRequestId, listMailboxMessages,
    markMailboxHandled
  };
}
