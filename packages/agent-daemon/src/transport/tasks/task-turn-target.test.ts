import { afterAll, expect, it, vi } from "vitest";
import { daemonDb } from "../../db/sqlite.js";
import { commitTaskTurn, requireTaskTurn } from "./task-turn-target.js";

afterAll(() => daemonDb.close());

function makeTarget(taskId: string) {
  const execution = { prompt: "first", attachmentIds: [] };
  daemonDb.createTask({ id: taskId, prompt: execution.prompt, workspacePath: "/project", execution });
  const lastSeq = daemonDb.appendTaskEvent(taskId, { type: "task.started" });
  daemonDb.updateTaskStatus(taskId, "completed");
  return { taskId, round: 1, expectedRound: 1, lastSeq };
}

it.each(["group_id", "worker_id", "parent_task_id", "untrusted_event"])(
  "rejects the user rewrite when %s changes during asynchronous preparation", field => {
    const target = makeTarget("target-" + field);
    const { boundary } = requireTaskTurn(target);
    daemonDb.db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(field === "untrusted_event" ? 1 : "changed", target.taskId);
    const write = vi.fn();
    expect(() => commitTaskTurn(target, boundary, write)).toThrow(/协作任务和外部指令/);
    expect(write).not.toHaveBeenCalled();
    expect(daemonDb.getTaskRound(target.taskId, 1)?.prompt).toBe("first");
  }
);

it("keeps the final guard and write in a single rollback boundary", () => {
  const target = makeTarget("rollback");
  const { boundary } = requireTaskTurn(target);
  expect(() => commitTaskTurn(target, boundary, ({ taskId }) => {
    daemonDb.editTaskTurn(taskId, 1, boundary, { prompt: "replacement", attachmentIds: [] });
    throw new Error("abandon rewrite");
  })).toThrow("abandon rewrite");
  expect(requireTaskTurn(target).previous.prompt).toBe("first");
  expect(daemonDb.getTask(target.taskId)?.status).toBe("completed");
});
