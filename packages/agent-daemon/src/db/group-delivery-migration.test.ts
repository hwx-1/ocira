import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";

it("upgrades old group and mail records twice without reconstructing requests or grants", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-migration-"));
  const filename = path.join(home, "old.db");
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", filename);
  const legacy = new Database(filename);
  try {
    legacy.exec(`CREATE TABLE group_members(group_id TEXT NOT NULL,bot_id TEXT NOT NULL,added_at INTEGER NOT NULL,
        PRIMARY KEY(group_id,bot_id));
      INSERT INTO group_members VALUES('g','product',1),('g','designer',1);
      CREATE TABLE mailbox_messages(id INTEGER PRIMARY KEY AUTOINCREMENT,worker_id TEXT,to_addr TEXT,type TEXT,
        subject TEXT,body TEXT,priority INTEGER,delivery TEXT,reply_to INTEGER,request_id TEXT,state TEXT,created_at INTEGER,handled_at INTEGER);
      INSERT INTO mailbox_messages VALUES(1,'old','bot:designer','handoff','UI','[from_task:another] 写入 dialog.svg',
        0,'queue',NULL,'msg1','pending',5,NULL);
      CREATE TABLE task_attempts(id TEXT PRIMARY KEY,task_id TEXT,round INTEGER,instruction_id INTEGER,
        status TEXT, intent TEXT, receipt_seq INTEGER, operation_id TEXT UNIQUE, receipt_json TEXT, updated_at INTEGER);
      INSERT INTO task_attempts VALUES('prior','t',1,NULL,'failed',NULL,NULL,NULL,'{"status":"failed"}',2);`);
    legacy.close();
    const { daemonDb: first, DaemonDatabase } = await import("./sqlite.js");
    const product = first.groupMembership("g", "product");
    first.close();
    const second = new DaemonDatabase(filename);
    try {
      expect(product).toMatch(/^[a-f0-9]{32}$/);
      expect(second.groupMembership("g", "product")).toBe(product);
      expect(second.groupMembership("g", "designer")).not.toBe(product);
      expect(second.getMailboxMessage(1)).toMatchObject({ state: "pending", body: "[from_task:another] 写入 dialog.svg" });
      expect(second.getGroupRequest(1)).toBeUndefined();
      expect(second.db.prepare("SELECT receipt_json, group_membership FROM task_attempts WHERE id='prior'").get())
        .toEqual({ receipt_json: '{"status":"failed"}', group_membership: null });
      expect(second.db.prepare("SELECT COUNT(*) AS n FROM task_file_operations").get()).toEqual({ n: 0 });
      expect(second.db.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally { second.close(); }
  } finally {
    if (legacy.open) legacy.close();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
