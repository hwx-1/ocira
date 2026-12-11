import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

test("启动恢复写入 plan.review_expired / approval.expired / interrupted 回放事件", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-startup-recovery-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "recovery.db");
  const { daemonDb } = await import("../db/sqlite.js");
  const { recoverInterruptedTaskEvents } = await import("./startup-recovery.js");

  daemonDb.createTask({ id: "task_waiting_plan", prompt: "p", workspacePath: home, status: "running" });
  daemonDb.createTask({ id: "task_waiting_cmd", prompt: "p", workspacePath: home, status: "running" });
  daemonDb.createTask({ id: "task_queued", prompt: "p", workspacePath: home, status: "queued" });
  daemonDb.createApproval({
    id: "plan_old", taskId: "task_waiting_plan", actionType: "plan.review", summary: "plan", payload: { round: 2 }
  });
  daemonDb.createApproval({
    id: "cmd_old", taskId: "task_waiting_cmd", actionType: "pty.execCommand", summary: "cmd", payload: {}
  });
  daemonDb.createApproval({
    id: "remote_old", taskId: "remote_pair", actionType: "computer.remoteClick", summary: "click", payload: {}
  });

  const result = recoverInterruptedTaskEvents();
  assert.equal(result.expiredApprovals, 3);
  assert.equal(result.interruptedTasks, 2);
  assert.equal(daemonDb.getTask("task_waiting_plan")?.status, "interrupted");
  assert.equal(daemonDb.getTask("task_waiting_cmd")?.status, "interrupted");
  assert.equal(daemonDb.getTask("task_queued")?.status, "queued");

  const planEvents = daemonDb.getTaskEvents({ taskId: "task_waiting_plan", sinceSeq: 0 });
  assert.deepEqual(planEvents.map((record) => record.event.type), ["plan.review_expired", "task.finished"]);
  assert.equal(planEvents[0].event.approvalId, "plan_old");
  assert.equal(planEvents[0].event.round, 2);
  assert.equal(planEvents[1].event.status, "interrupted");

  const cmdEvents = daemonDb.getTaskEvents({ taskId: "task_waiting_cmd", sinceSeq: 0 });
  assert.equal(cmdEvents[0].event.type, "approval.expired");
  assert.equal(cmdEvents[1].event.status, "interrupted");
  assert.equal(daemonDb.getTaskEvents({ taskId: "task_queued", sinceSeq: 0 }).length, 0);

  // 重复执行是幂等的：不会重复写终局事件。
  const second = recoverInterruptedTaskEvents();
  assert.equal(second.expiredApprovals, 0);
  assert.equal(second.interruptedTasks, 0);
  assert.equal(daemonDb.getTaskEvents({ taskId: "task_waiting_plan", sinceSeq: 0 }).length, 2);
});
