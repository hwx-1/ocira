import { describe, expect, it } from "vitest";
import { applyTaskEvent, emptyDetail, type ChatMessageView } from "../../lib/workspace-types";
import { activityRows, chatExecutionTasks, executionChoice, resolveExecution, workflowHold, type ActivityTask } from "./execution-activity";

const run: ActivityTask = { id: "a", status: "running", round: 1 };
const finished: ActivityTask = { ...run, status: "completed" };
const msg = (task: ActivityTask, sessionId = "one"): ChatMessageView =>
  ({ id: 1, sessionId, role: "assistant", createdAt: 1, content: "", task });

describe("execution activity", () => {
  it("offers the current blocked step on a collapsed worker without confusing previous attempts or rounds", () => {
    const task = { id: "a", workerId: "worker", prompt: "核对图层", workspacePath: "", createdAt: 1, updatedAt: 1,
      status: "running" as const, round: 2 };
    const detail = { ...emptyDetail(), activeAttemptId: "live", editableWorkflow: {
      round: 2, attemptId: "live", control: { paused: true, retryable: ["r2_layers"], version: 5 }
    } };
    expect(workflowHold(task, detail)).toEqual({ kind: "failure", nodeId: "r2_layers" });
    expect(workflowHold({ ...task, round: 3 }, detail)).toBeUndefined();
    expect(workflowHold(task, { ...detail, activeAttemptId: "other" })).toBeUndefined();
    expect(workflowHold({ ...task, status: "completed" }, detail)).toBeUndefined();
    detail.editableWorkflow.control.retryable = [];
    expect(workflowHold(task, detail)).toEqual({ kind: "paused" });
    detail.editableWorkflow.control.paused = false;
    expect(workflowHold(task, detail)).toBeUndefined();
  });

  it("opens only for actionable tasks, including paused work that still needs a response", () => {
    for (const status of ["queued", "running", "waiting_input", "waiting_approval"] as const) {
      expect(resolveExecution("one", [{ ...run, status }], null).mode).toBe("activity");
    }
    for (const status of ["failed", "cancelled", "interrupted", "completed", "unknown"] as const) {
      expect(resolveExecution("one", [{ ...run, status }], null).mode).toBe("closed");
    }
    expect(resolveExecution("one", [], null).current).toBeUndefined();
  });

  it("does not reopen a dismissed card on status churn; resets on turn, task, scope, or idle transition", () => {
    const choice = executionChoice("one", run, run, "closed");
    expect(resolveExecution("one", [{ ...run, status: "waiting_approval" }], choice).mode).toBe("closed");
    expect(resolveExecution("one", [{ ...run, round: 2 }], choice).mode).toBe("activity");
    expect(resolveExecution("one", [{ ...run, id: "b" }, run], choice).mode).toBe("activity");
    expect(resolveExecution("two", [run], choice).mode).toBe("activity");
    expect(resolveExecution(null, [run], choice).current).toBeUndefined();
    expect(resolveExecution("one", [finished], choice).manual).toBeNull();
  });

  it("keeps an inspected board open through completion and resets it on the next turn", () => {
    const focus = { nodeId: "node", nonce: 123 };
    const choice = executionChoice("one", run, run, "board", focus);
    expect(resolveExecution("one", [run], choice)).toMatchObject({ focus, mode: "board" });
    expect(resolveExecution("one", [finished], choice)).toMatchObject({ mode: "board", focus });
    expect(resolveExecution("one", [{ ...run, round: 2 }], choice).mode).toBe("activity");
    expect(resolveExecution("one", [finished], null).mode).toBe("closed");
    const review = executionChoice("one", finished, undefined, "board");
    expect(resolveExecution("one", [finished], review).mode).toBe("board");
    expect(resolveExecution("one", [run], review).mode).toBe("activity");
    expect(resolveExecution("one", [], review).mode).toBe("closed");
  });

  it("selects the newest live task in this session, skips unknown/remote tasks, trusts fresh server summaries", () => {
    const b = { ...run, id: "b" };
    const messages = [msg(run), msg(b), msg(finished), msg({ ...run, id: "else" }, "other"), msg({ id: "gone", status: "unknown" })];
    expect(chatExecutionTasks(null, messages)).toEqual([]);
    expect(chatExecutionTasks("one", [msg(run), msg({ ...run, status: "unknown" })])).toEqual([]);
    expect(chatExecutionTasks("one", messages)).toEqual([finished, b]);
    const selected = resolveExecution("one", chatExecutionTasks("one", messages), null);
    expect(selected.current).toEqual(b);
    expect(resolveExecution("one", chatExecutionTasks("one", messages,
      new Map([["b", { ...b, status: "failed" }]])), null).mode).toBe("closed");
  });

  it("summarizes the current turn with real counters and never double-counts delegated work", () => {
    let detail = applyTaskEvent(emptyDetail(true), { type: "dag.plan_created", plan: { nodes: [
      { id: "a", title: "旧步骤" }, { id: "r2_b", title: "新步骤" }] } });
    detail = applyTaskEvent(detail, { type: "task.follow_up", round: 2, prompt: "重试" });
    detail = applyTaskEvent(detail, { type: "dag.node_update", nodeId: "r2_b", status: "completed" });
    expect(activityRows({ round: 2 }, detail)).toEqual({ done: 1, total: 1, rows: [{ id: "r2_b", title: "新步骤", status: "completed" }] });
    for (let i = 0; i < 5; i++) detail = applyTaskEvent(detail,
      { type: "ephemeral.task_published", boardTaskId: "b" + i, title: "任务" + i, publisherAgentId: "lead" });
    detail = applyTaskEvent(detail, { type: "ephemeral.task_claimed", boardTaskId: "b4", agentId: "worker" });
    const result = activityRows({ round: 2 }, detail);
    expect(result).toMatchObject({ done: 0, total: 5 });
    expect(result.rows).toHaveLength(3);
    expect(result.rows[0]).toMatchObject({ id: "b4", status: "claimed" });
    expect(activityRows({ round: 3 }, detail)).toEqual({ done: 0, total: 0, rows: [] });
  });
});
