import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalJson, type AckOfflineCommandInput, type OfflineCommandView } from "@myagent/protocol-sdk";
import type { Admission } from "./command-receipts.js";

type Receipt = { command_id: string; fingerprint: string; response: string | null; reservation: string };

// Capability bound to an internal, single-use connection. Never read command identity from RPC params.
export const admissions = new WeakMap<object, Admission>();
export const uncertainReceipt = (): AckOfflineCommandInput => ({
  status: "failed", result: { phase: "unknown" }, errorMessage: "操作结果待核对，已阻止自动重复执行"
});

export class OfflineInbox {
  constructor(private readonly db: Database.Database, private readonly scope: string) {}

  private read(id: string) {
    return this.db.prepare("SELECT * FROM offline_receipts WHERE scope=? AND command_id=?")
      .get(this.scope, id) as Receipt | undefined;
  }

  reserve(cmd: OfflineCommandView) {
    const fingerprint = createHash("sha256").update(canonicalJson([
      cmd.pairingId, cmd.actionType, cmd.targetTaskId, cmd.payload, cmd.sealedEnvelope
    ])).digest("hex");
    return this.db.transaction(() => {
      const old = this.read(cmd.id);
      if (old && old.fingerprint !== fingerprint) throw new Error("离线命令标识与已保存的内容不匹配");
      if (old?.response) return { replay: JSON.parse(old.response) as AckOfflineCommandInput };
      const reservation = randomUUID();
      // The reservation fences a delayed handler from an earlier delivery.
      this.db.prepare(`INSERT INTO offline_receipts(scope,command_id,fingerprint,reservation,updated_at)
        VALUES (?,?,?,?,?) ON CONFLICT(scope,command_id) DO UPDATE SET
        reservation=excluded.reservation,updated_at=excluded.updated_at WHERE response IS NULL`)
        .run(this.scope, cmd.id, fingerprint, reservation, Date.now());
      const commit = (response: AckOfflineCommandInput) => {
        const saved = this.db.prepare(`UPDATE offline_receipts SET response=?,ack_pending=1,updated_at=?
          WHERE scope=? AND command_id=? AND reservation=? AND response IS NULL`)
          .run(JSON.stringify(response), Date.now(), this.scope, cmd.id, reservation);
        return saved.changes === 1;
      };
      const admission: Admission = {
        accept: result => {
          if (!this.db.inTransaction) throw new Error("离线受理必须与任务一起提交");
          if (!commit({ status: "completed", result: { ...result, phase: "accepted" } })) {
            throw new Error("离线命令受理已过期");
          }
        }
      };
      const finish = (response: AckOfflineCommandInput): AckOfflineCommandInput => {
        if (commit(response)) return response;
        const saved = this.read(cmd.id);
        if (!saved?.response) throw new Error("离线命令已由其他投递接管");
        return JSON.parse(saved.response);
      };
      // Only these routes commit the first business effect together with the receipt.
      if (old && cmd.actionType !== "task.start" && cmd.actionType !== "task.enqueue") {
        return { replay: finish(uncertainReceipt()) };
      }
      return { admission, finish };
    })();
  }

  pending() {
    const rows = this.db.prepare(`SELECT command_id,response FROM offline_receipts
      WHERE scope=? AND ack_pending=1 ORDER BY updated_at LIMIT 20`).all(this.scope) as Receipt[];
    return rows.map(row => ({ id: row.command_id, body: JSON.parse(row.response!) as AckOfflineCommandInput }));
  }

  retryLater(id: string, conflict: boolean) {
    // A rejected terminal result must remain available for reconciliation, not
    // starve later receipts by occupying the front of the retry queue forever.
    this.db.prepare("UPDATE offline_receipts SET updated_at=?, ack_pending=? WHERE scope=? AND command_id=?")
      .run(Date.now(), conflict ? -1 : 1, this.scope, id);
  }

  countPending() {
    return (this.db.prepare("SELECT COUNT(*) n FROM offline_receipts WHERE scope=? AND ack_pending=1")
      .get(this.scope) as { n:number }).n;
  }

  acknowledged(id: string) {
    this.db.prepare("UPDATE offline_receipts SET ack_pending=0 WHERE scope=? AND command_id=?").run(this.scope, id);
  }
}
