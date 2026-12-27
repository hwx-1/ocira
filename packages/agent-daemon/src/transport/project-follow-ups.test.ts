import { expect, it, vi } from "vitest";
import { daemonDb as db } from "../db/sqlite.js";
import { createTestRuntime } from "../testing/daemon-runtime.js";
import { modelPool } from "../model-pool/gateway.js";

function setup(id: string) {
  db.createTask({ id, workspacePath: process.cwd(), prompt: "initial" });
  db.updateTaskStatus(id, "completed");
  const { tasks } = createTestRuntime();
  const launch = vi.spyOn(tasks.lifecycle, "launchTask").mockReturnValue("accepted");
  const send = (params: Record<string, unknown>) => tasks.followUps.routes["task.followUp.sendNow"]!({
    method: "task.followUp.sendNow", connection: {}, remote: false, stdio: true,
    params: { taskId: id, ...params }, clientOwner: () => undefined, reply: vi.fn(), reviewBotResult: vi.fn()
  });
  return { tasks, launch, send };
}

it("isolates a statically imported daemon before test collection", () => {
  expect(db.db.name).toBe(":memory:");
  expect(process.env.HOME).toContain("ocira-vitest-");
});

it("retains a failed head and publishes one continuation after an explicit model switch", async () => {
  const id = "offline-model";
  const { tasks, launch, send } = setup(id);
  const head = db.enqueueFollowUp(id, { prompt: "pending", attachmentIds: [], modelChoice: { mode: "manual", modelId: "offline" } });
  const select = vi.spyOn(modelPool, "selectTaskModel").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ endpointId: "online", logicalModelId: "online", preferredModelId: "online",
      actualModelName: "online", displayName: "online", strict: true, source: "local" });
  try {
    await tasks.followUps.continueQueuedFollowUp(id);
    expect(db.getTask(id)).toMatchObject({ status: "completed", round: 1 });
    expect(db.getQueuedFollowUp(id, head.id)).toMatchObject({ prompt: "pending", lastError: "offline" });
    const retry = { followUpId: head.id, modelChoice: { mode: "manual", modelId: "online" } };
    send(retry);
    expect(() => send(retry)).toThrow("正在发送");
    await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
    expect(db.getTaskRound(id, 2)?.modelChoice).toEqual(retry.modelChoice);
    expect(db.listTaskTranscript(id).map(t => t.content)).toEqual(["pending"]);
    expect(db.countQueuedFollowUps(id)).toBe(0);
    expect(db.getAllTaskEvents(id).filter(row => row.event.type === "task.follow_up")).toHaveLength(1);
  } finally {
    select.mockRestore();
  }
});

it("rolls back the new round and queue deletion if recording the replay event fails", async () => {
  const id = "rollback-followup";
  const { tasks, launch } = setup(id);
  const head = db.enqueueFollowUp(id, { prompt: "retain", attachmentIds: [] });
  db.db.exec(`CREATE TEMP TRIGGER fail_turn BEFORE INSERT ON task_events
    WHEN json_extract(NEW.event_json, '$.type') = 'task.follow_up' BEGIN SELECT RAISE(ABORT, 'offline'); END`);
  try {
    await tasks.followUps.continueQueuedFollowUp(id);
    expect(db.getTask(id)?.round).toBe(1);
    expect(db.getTaskRound(id, 2)).toBeUndefined();
    expect(db.listTaskTranscript(id)).toEqual([]);
    expect(db.getQueuedFollowUp(id, head.id)).toMatchObject({ prompt: "retain", lastError: "offline" });
    expect(launch).not.toHaveBeenCalled();
  } finally {
    db.db.exec("DROP TRIGGER fail_turn");
  }
});

it("rechecks the editable queue after async routing and never sends the old text", async () => {
  const id = "race-followup";
  const { tasks, launch } = setup(id);
  const head = db.enqueueFollowUp(id, { prompt: "stale", attachmentIds: [] });
  const flight = tasks.followUps.continueQueuedFollowUp(id);
  db.updateQueuedFollowUp(id, head.id, "edited");
  await flight;
  await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
  expect(db.listTaskTranscript(id).map(t => t.content)).toEqual(["edited"]);
});

it("rejects overflow before interrupting, deduplicates exactly four and preserves missing attachments", async () => {
  const id = "attachments";
  const { tasks, send, launch } = setup(id);
  const abort = vi.spyOn(tasks.lifecycle, "abortTaskRound");
  db.enqueueFollowUp(id, { prompt: "one", attachmentIds: ["a", "b", "c"] });
  const tail = db.enqueueFollowUp(id, { prompt: "two", attachmentIds: ["d", "e", "f"] });
  const original = db.listQueuedFollowUps(id);
  expect(() => send({})).toThrow("逐条发送");
  expect(db.listQueuedFollowUps(id)).toEqual(original);
  expect(abort).not.toHaveBeenCalled();
  send({ followUpId: tail.id });
  await vi.waitFor(() => expect(db.listQueuedFollowUps(id)[0].lastError).toContain("附件不存在"));
  expect(db.countQueuedFollowUps(id)).toBe(2);
  expect(launch).not.toHaveBeenCalled();
  db.deleteQueuedFollowUp(id, tail.id);
  db.enqueueFollowUp(id, { prompt: "duplicate", attachmentIds: ["a", "d"] });
  expect(db.collapseQueuedFollowUps(id)?.attachmentIds).toEqual(["a", "b", "c", "d"]);
});

it("filters group rows before applying both active and archived limits", () => {
  for (const id of ["project", "group"]) {
    db.createTask({ id, workspacePath: process.cwd(), prompt: id, groupId: id === "group" ? "g" : undefined });
  }
  db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(Date.now() + 2000, "project");
  db.db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(Date.now() + 3000, "group");
  expect(db.listTasks(1, false)).toMatchObject([{ id: "project" }]);
  expect(db.listTasks(1, true)).toMatchObject([{ id: "group" }]);
  db.db.exec("UPDATE tasks SET archived_at = updated_at");
  expect(db.listArchivedTasks(1, false)).toMatchObject([{ id: "project" }]);
  expect(db.listArchivedTasks(1, true)).toMatchObject([{ id: "group" }]);
});
