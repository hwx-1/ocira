import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-checkpoint-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let checkpoints: typeof import("./task-checkpoint.js");
let attempts: typeof import("./task-settlement.js");
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.sqlite"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  attempts = await import("./task-settlement.js");
  checkpoints = await import("./task-checkpoint.js");
}, 30_000);
afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function create(id: string) {
  db.createTask({ id, prompt: "private text", workspacePath: home, isolation: "local", status: "running",
    execution: { prompt: "private text", attachmentIds: [] } });
  return attempts.beginAttempt(id, 1);
}
const progress = [
  { status: "completed" as const, verification: "command" as const, output: "do not transfer" },
  { status: "running" as const, mayHaveSideEffects: true, title: "private description" }
];

it("keeps host facts across interruption and a model switch without injecting model text or authority", async () => {
  const id = "restart";
  const attempt = create(id);
  expect(checkpoints.recordNodeProgress(id, attempt, progress)).toBe(true);
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ round: 1, status: "running", total: 2, completed: 1, verified: 1 });
  const { recoverInterruptedTaskEvents } = await import("./startup-recovery.js");
  recoverInterruptedTaskEvents();
  db.queueTaskFollowUp(id, 1, { prompt: "continue", attachmentIds: [], modelSelection: { preferredModelId: "another" } });
  const next = attempts.beginAttempt(id, 2);
  expect(checkpoints.recordNodeProgress(id, attempt, [])).toBe(false);
  expect(checkpoints.readCheckpoint(id)?.attemptId).toBe(next);
  const message = checkpoints.resumeContext(id, 2);
  expect(message).toContain("1/2");
  expect(message).toContain("中断");
  expect(message).toContain("核对");
  expect(message).not.toMatch(/private|another|do not transfer/);
  expect(message!.length).toBeLessThan(300);
  db.db.prepare("UPDATE tasks SET bot_id = ? WHERE id = ?").run("different-owner", id);
  expect(checkpoints.resumeContext(id, 2)).toBeUndefined();
});

it("uses only the current attempt, structured checks and the matching generation of editable history", () => {
  const id = "edit";
  const old = create(id);
  const current = attempts.beginAttempt(id, 1);
  expect(checkpoints.recordNodeProgress(id, old, progress)).toBe(false);
  checkpoints.recordNodeProgress(id, current, [{ status: "completed", requestedUserInput: true }]);
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ completed: 0, total: 1 });
  const receipt = attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId: current,
    checks: [{ key: "digest", runner: "test", status: "failed", exitCode: 1 }],
    transcript: { content: "private text" } });
  expect(receipt?.pending.at(-1)?.event.checkpoint).toMatchObject({
    status: "failed", passedChecks: 0, totalChecks: 1, delivery: "draft", attemptId: current
  });
  expect(receipt?.pending.at(-1)?.event.receiptSummary).toContain("检查通过 0/1");
  expect(JSON.stringify(checkpoints.readCheckpoint(id))).not.toContain("private");
  db.rewindTask(id, 1, 0, { prompt: "replacement", attachmentIds: [] });
  expect(checkpoints.readCheckpoint(id)).toBeUndefined();
  expect(db.db.prepare("SELECT receipt_json FROM task_attempts WHERE id = ?").get(current)).toBeTruthy();
});

it("rolls back checkpoint completion with the event and never transfers a pending question as a completed step", () => {
  const id = "rollback";
  const attemptId = create(id);
  db.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'failure'); END");
  try { expect(() => attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId })).toThrow("failure"); }
  finally { db.db.exec("DROP TRIGGER fail"); }
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ status: "running" });
  attempts.prepareRecovery(db.getTask(id)!, attemptId)?.();
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ status: "completed", delivery: "workspace" });
  expect(checkpoints.recordNodeProgress(id, attemptId, progress)).toBe(false);
});
