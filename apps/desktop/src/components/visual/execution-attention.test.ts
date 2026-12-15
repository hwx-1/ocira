import { describe, expect, it } from "vitest";
import type { EphemeralBoardTaskView, TaskSummary } from "../../lib/workspace-types";
import { buildTaskVisualOverview } from "./agent-visual-model";
import { dependencyState, executionAttention } from "./execution-attention";

const task: TaskSummary = { id: "t", prompt: "", workspacePath: "", status: "running", round: 2, createdAt: 0, updatedAt: 0 };
const make = (id: string, status: EphemeralBoardTaskView["status"], round: number): EphemeralBoardTaskView => ({
  id, title: id, status, round, publisherAgentId: "lead", dependsOn: [], progress: []
});

describe("observed execution states", () => {
  it("waits for missing predecessors and recognizes failed/cancelled blockers", () => {
    const map = new Map([["one", make("one", "completed", 2)], ["two", make("two", "failed", 2)], ["three", make("three", "cancelled", 2)]]);
    const lookup = (id: string) => map.get(id);
    expect(dependencyState(["one"], lookup)).toEqual({ kind: "ready" });
    expect(dependencyState(["one", "unknown"], lookup)).toEqual({ kind: "waiting", id: "unknown", title: "unknown" });
    expect(dependencyState(["unknown", "two"], lookup)).toEqual({ kind: "blocked", id: "two", title: "two" });
    expect(dependencyState(["three"], lookup)).toEqual({ kind: "blocked", id: "three", title: "three" });
  });

  it("does not display a previous round's failure as the next user action or mark a claim as running", () => {
    const overview = buildTaskVisualOverview(undefined, []);
    const board = [make("already-failed", "failed", 1), make("assigned", "open", 2), make("claimed", "claimed", 2)];
    const attention = executionAttention(task, overview, board);
    expect(attention.handoffs).toHaveLength(2);
    expect(attention.workerFailure).toBeUndefined();
    expect(attention.activeHandoff).toMatchObject({ id: "claimed", status: "claimed" });
    expect(executionAttention({ ...task, status: "completed" }, overview, board).activeHandoff).toBe(false);
  });
});
