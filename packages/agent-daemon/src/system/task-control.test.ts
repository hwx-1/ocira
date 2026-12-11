import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

/**
 * 任务控制相关的纯数据库迁移 / 队列顺序测试。
 * 使用临时 MYAGENT_HOME，必须在动态 import daemonDb 前设置。
 */
test("task control migration and follow-up ordering", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-task-control-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "test.db");
  const { daemonDb } = await import("../db/sqlite.js");

  const id = "task_control_test";
  const base = {
    id,
    prompt: "original prompt",
    workspacePath: home,
    status: "running" as const,
    requirePlanApproval: true
  };
  daemonDb.createTask(base);
  daemonDb.createTask({ ...base, id: `${id}_second`, requirePlanApproval: false });

  const task = daemonDb.getTask(id)!;
  assert.equal(task.title, null);
  assert.equal(task.requirePlanApproval, 1);
  assert.equal(daemonDb.renameTask(id, "展示标题"), true);
  assert.equal(daemonDb.getTask(id)?.title, "展示标题");
  assert.equal(daemonDb.setTaskPlanApproval(id, false), true);
  assert.equal(daemonDb.getTask(id)?.requirePlanApproval, 0);

  for (const prompt of ["A", "B", "C"]) {
    daemonDb.enqueueFollowUp(id, { prompt, attachmentIds: [] });
  }
  const items = daemonDb.listQueuedFollowUps(id);
  assert.deepEqual(items.map((item) => item.prompt), ["A", "B", "C"]);
  assert.equal(daemonDb.updateQueuedFollowUp(id, items[1].id, "B edited"), true);
  assert.equal(daemonDb.prioritizeQueuedFollowUp(id, items[1].id), true);
  assert.deepEqual(daemonDb.listQueuedFollowUps(id).map((item) => item.prompt), ["B edited", "A", "C"]);
  assert.equal(daemonDb.deleteQueuedFollowUp(id, items[2].id), true);
  assert.equal(daemonDb.getQueuedFollowUp(id, items[2].id), undefined);
  assert.equal(daemonDb.getQueuedFollowUp(`${id}_second`, items[0].id), undefined);

  const shifted = daemonDb.shiftQueuedFollowUp(id);
  assert.equal(shifted?.prompt, "B edited");
  daemonDb.clearQueuedFollowUps(id);
  assert.equal(daemonDb.listQueuedFollowUps(id).length, 0);

  const pageEvents = Array.from({ length: 5 }, (_, index) => ({
    taskId: id,
    type: "task.started",
    index
  }));
  for (const event of pageEvents) daemonDb.appendTaskEvent(id, event);
  const first = daemonDb.getTaskEventPage({ taskId: id, limit: 2 });
  assert.equal(first.events.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.events[0].seq, 4);
  assert.equal(first.events[1].seq, 5);
  const older = daemonDb.getTaskEventPage({ taskId: id, beforeSeq: first.nextBeforeSeq!, limit: 2 });
  assert.deepEqual(older.events.map((event) => event.seq), [2, 3]);
  const last = daemonDb.getTaskEventPage({ taskId: id, beforeSeq: older.nextBeforeSeq!, limit: 2 });
  assert.deepEqual(last.events.map((event) => event.seq), [1]);
  assert.equal(last.hasMore, false);

  // better-sqlite3 连接随测试进程关闭；不在运行中删除正在使用的数据库文件。
  assert.equal(daemonDb.getTask(id)?.prompt, "original prompt");
});
