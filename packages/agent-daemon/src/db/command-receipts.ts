import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { canonicalJson } from "@myagent/protocol-sdk";

export interface Admission {
  /** Worker instructions share the same isolation boundary as their parent command. */
  readonly requestKey?: string;
  accept(result: Record<string, unknown>): void;
}

export function commandDigest(value: unknown) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Store only identifiers and the acceptance outcome. The command itself may
 * contain private prompts or attachments and is never copied into this table. */
export function commandReceipt(db: Database.Database, key: string) {
  return {
    read() {
      const row = db.prepare("SELECT fingerprint, response FROM command_receipts WHERE request_key=?")
        .get(key) as { fingerprint: string; response: string } | undefined;
      if (row) return { fingerprint: row.fingerprint, result: JSON.parse(row.response) as unknown };
    },
    save(fingerprint: string, result: Record<string, unknown>) {
      if (!db.inTransaction) throw new Error("受理结果必须随业务数据一起提交");
      db.prepare("INSERT INTO command_receipts(request_key,fingerprint,response,created_at) VALUES(?,?,?,?)")
        .run(key, fingerprint, JSON.stringify(result), Date.now());
    }
  };
}
