import type Database from "better-sqlite3";

export interface BotWebhookReceipt {
  delivery_id: string;
  request_hash: string | null;
  content_hash: string | null;
  run_id: string | null;
  status: string;
}

export function createWebhooksRepository(db: Database.Database) {
  /** Read the original delivery ID as well, so pre-upgrade receipts can be linked to their run. */
  function getBotWebhookReceipt(automationId: string, deliveryId: string, requestHash?: string | null) {
    const query = "SELECT delivery_id, request_hash, content_hash, run_id, status FROM bot_webhook_deliveries WHERE automation_id = ?";
    // Delivery identity takes priority: another event with a matching fingerprint
    // must never mask the caller reusing a delivery ID for different content.
    const byId = db.prepare(query + " AND delivery_id = ?").get(automationId, deliveryId) as BotWebhookReceipt | undefined;
    if (byId) return byId;
    if (requestHash) {
      const byHash = db.prepare(query + " AND request_hash = ? ORDER BY id DESC LIMIT 1")
        .get(automationId, requestHash) as BotWebhookReceipt | undefined;
      if (byHash) return byHash;
    }
    return undefined;
  }

  function recordBotWebhookDelivery(row: { automationId: string; deliveryId: string; requestHash?: string | null; contentHash?: string | null; runId?: string | null; status: string }): boolean {
    try {
      db.prepare(`INSERT INTO bot_webhook_deliveries
        (automation_id, delivery_id, request_hash, content_hash, run_id, status, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(row.automationId, row.deliveryId, row.requestHash ?? null, row.contentHash ?? null, row.runId ?? null, row.status, Date.now());
      return true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT") return false;
      throw err;
    }
  }

  return { getBotWebhookReceipt, recordBotWebhookDelivery };
}
