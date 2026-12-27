import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import type { OfflineCommandView } from "@myagent/protocol-sdk";
import { openDatabase } from "./connection.js";
import { OfflineInbox } from "./offline-inbox.js";
import { communicationTables } from "./schema/communication.js";

const command: OfflineCommandView = {
  id: "cmd", hostId: "host", pairingId: null, clientCommandId: "client",
  actionType: "task.start", targetTaskId: null, encrypted: false, payload: { prompt: "example" },
  status: "dispatched", result: null, errorMessage: null, createdAt: 1, updatedAt: 1,
  dispatchedAt: 2, completedAt: null, expiresAt: 9000
};

test("receipt and effect roll back together, fence a late handler, then survive database reopen", () => {
  const home = mkdtempSync(join(tmpdir(), "receipt-"));
  const file = join(home, "mailbox.db");
  let db = openDatabase(file);
  try {
    db.exec(communicationTables + "CREATE TABLE effects(id TEXT)");
    const inbox = new OfflineInbox(db, "one");
    const claim = inbox.reserve(command);
    const apply = (admission: NonNullable<typeof claim.admission>, crash = false) => db.transaction(() => {
      db.prepare("INSERT INTO effects VALUES ('task')").run();
      admission.accept({ taskId: "task" });
      if (crash) throw Error("injected");
    })();
    assert.throws(() => apply(claim.admission!, true), /injected/);
    assert.equal(inbox.pending().length, 0);
    const owner = inbox.reserve(command);
    assert.throws(() => apply(claim.admission!), /过期/);
    apply(owner.admission!);
    db.close();
    db = openDatabase(file);
    const restored = new OfflineInbox(db, "one");
    assert.equal(db.prepare("SELECT * FROM effects").all().length, 1);
    assert.equal(restored.reserve(command).replay?.result?.taskId, "task");
    assert.equal(restored.pending().length, 1);
    assert.throws(() => restored.reserve({ ...command, payload: { prompt: "different" } }), /不匹配/);
    restored.acknowledged(command.id);
    assert.equal(restored.pending().length, 0);
    assert.equal(restored.reserve(command).replay?.result?.phase, "accepted");
    assert.ok(new OfflineInbox(db, "other").reserve(command).admission);
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("unconfirmed external effects require reconciliation and cannot be dispatched twice", () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(communicationTables);
    const cmd = { ...command, actionType: "worktree.apply" as const };
    const inbox = new OfflineInbox(db, "one");
    const first = inbox.reserve(cmd);
    assert.equal(inbox.reserve(cmd).replay?.result?.phase, "unknown");
    assert.equal(first.finish!({ status: "completed" }).result?.phase, "unknown");
    assert.equal(inbox.countPending(), 1);
  } finally { db.close(); }
});
