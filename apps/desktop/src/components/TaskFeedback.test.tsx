import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TaskSummary } from "../lib/workspace-types";
import { priorityThread, taskFeedbackState, TaskState, updateNotices } from "./TaskFeedback";

const on = { onTaskComplete: true, onApprovalNeeded: true };
const approval = { type: "approval.required", taskId: "a", approvalId: "decision" };
const finished = (status: string, taskId = "a") => ({ type: "task.finished", status, taskId });

describe("task feedback", () => {
  it.each([
    ["approval", "warning", "待审批", "去审批"],
    ["failed", "danger", "执行失败", "查看原因"],
    ["completed", "success", "已完成", "查看结果"],
    ["waiting_input", "warning", "待回复", "去回复"]
  ] as const)("renders a labelled %s action with a matching sidebar marker", (status, tone, label, action) => {
    const inspect = vi.fn();
    const html = renderToStaticMarkup(<TaskState status={status} onInspect={inspect} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('data-tone="' + tone + '"');
    expect(html).toContain(label + " · " + action);
    expect(inspect).not.toHaveBeenCalled();
    const marker = renderToStaticMarkup(<TaskState compact unread status={status} />);
    expect(marker).toContain('aria-label="' + label + ' · 未读"');
    expect(marker).toContain('data-tone="' + tone + '"');
  });

  it("coalesces plan companions and clears only the matching approval", () => {
    const queue = updateNotices([], approval, on);
    expect(queue).toEqual([{ status: "approval", approvalId: "decision", id: "a" }]);
    expect(updateNotices(queue, { ...approval, type: "plan.review_required" }, on)).toBe(queue);
    const next = updateNotices(queue, { ...approval, approvalId: "other" }, on);
    expect(next).toHaveLength(1);
    expect(updateNotices(next, { ...approval, type: "approval.resolved" }, on)).toEqual(next);
    for (const type of ["approval.expired", "approval.resolved", "plan.review_resolved", "plan.review_expired"]) {
      expect(updateNotices(queue, { ...approval, type }, on)).toEqual([]);
    }
  });

  it("keeps a Git approval live and announces success only for a completed operation", () => {
    const plan = { status: "completed", gitOutcome: "approval" } as const;
    expect(taskFeedbackState(plan, true)).toBe("approval");
    expect(taskFeedbackState(plan)).toBe("not_executed");
    expect(taskFeedbackState({ ...plan, gitOutcome: "blocked" })).toBe("blocked");
    expect(taskFeedbackState({ ...plan, gitOutcome: "reported" })).toBe("reported");
    expect(taskFeedbackState({ ...plan, gitOutcome: "executed" })).toBe("completed");
    expect(taskFeedbackState({ ...plan, status: "running" })).toBe("running");
    const pending = updateNotices([], approval, on);
    const git = (gitOutcome: string) => ({ ...finished("completed"), gitOutcome });
    expect(updateNotices(pending, git("approval"), on)).toEqual(pending);
    expect(updateNotices([], git("approval"), on)).toEqual([]);
    expect(updateNotices([], git("reported"), on)).toEqual([]);
    expect(updateNotices([], git("blocked"), on)).toEqual([]);
    expect(updateNotices(pending, git("executed"), on)).toEqual([{ id: "a", status: "completed" }]);
  });

  it("replaces an approval with the actual result, then clears it on retry or cancellation", () => {
    const pending = updateNotices([], approval, on);
    for (const status of ["completed", "failed", "waiting_input"]) {
      const result = updateNotices(pending, finished(status), on);
      expect(result).toEqual([{ status, id: "a" }]);
      expect(updateNotices(result, finished(status), on)).toEqual(result);
      expect(updateNotices(result, { type: "task.follow_up", taskId: "a" }, on)).toEqual([]);
      expect(updateNotices(result, finished("cancelled"), on)).toEqual([]);
    }
  });

  it("respects notification preferences and silent events without replaying history", () => {
    const noReview = { ...on, onApprovalNeeded: false };
    expect(updateNotices([], approval, noReview)).toEqual([]);
    expect(updateNotices([], finished("waiting_input"), noReview)).toEqual([]);
    expect(updateNotices([], { ...finished("failed"), botReminderSilent: true }, on)).toEqual([]);
    expect(updateNotices([], { type: "task.list", tasks: [finished("failed")] }, on)).toEqual([]);
    for (const status of ["completed", "failed"]) {
      expect(updateNotices([], finished(status), { ...on, onTaskComplete: false })).toEqual([]);
      expect(updateNotices([], finished(status), noReview)).toHaveLength(1);
    }
  });

  it("limits stacked results and clears notices on account change", () => {
    let queue = updateNotices([], finished("completed"), on);
    for (const id of ["b", "c", "d"]) queue = updateNotices(queue, finished("failed", id), on);
    expect(queue.map(row => row.id)).toEqual(["b", "c", "d"]);
    expect(updateNotices(queue, { type: "cloud.changed" }, on)).toEqual([]);
  });

  it("prioritizes approval, unread failure, then unread completion for collapsed projects", () => {
    const list = ["completed", "failed", "running"].map(status => ({ id: status, status })) as TaskSummary[];
    const unread = new Set(["failed", "completed"]);
    expect(priorityThread(list, new Set(["running"]), unread)?.id).toBe("running");
    expect(priorityThread(list, new Set(), unread)?.id).toBe("failed");
    expect(priorityThread(list, new Set(), new Set(["completed"]))?.id).toBe("completed");
    expect(priorityThread(list, new Set())).toBeUndefined();
  });
});
