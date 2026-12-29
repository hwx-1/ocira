import type { GroupBoardTaskRow } from "../db/groups/board-records.js";
import type { PlannedWork } from "./state.js";

export const isLiveStep = (row: GroupBoardTaskRow) =>
  ["claimed", "running", "submitted", "pending_approval"].includes(row.status);
export const isPendingStep = (row: GroupBoardTaskRow) =>
  row.status === "queued" || row.status === "waiting_dependency";

export type Schedule =
  | { kind: "cancel" | "wait" | "review" }
  | { kind: "invalid"; row?: GroupBoardTaskRow }
  | { kind: "dispatch"; ready: GroupBoardTaskRow[] };

/** A failed prerequisite stops the queue but leaves already running work alone. */
export function schedule(rows: readonly GroupBoardTaskRow[], valid: (row: GroupBoardTaskRow) => boolean): Schedule {
  if (!rows.length) return { kind: "invalid" };
  if (rows.some(row => row.status === "cancelled")) return { kind: "cancel" };
  const invalid = rows.find(row => row.status === "completed" && !valid(row));
  if (invalid) return { kind: "invalid", row: invalid };
  const live = rows.some(isLiveStep);
  if (rows.some(row => row.status === "failed")) return { kind: live ? "wait" : "review" };
  if (rows.every(row => row.status === "completed")) return { kind: "review" };
  const delivered = new Set(rows.filter(row => row.status === "completed").map(row => row.id));
  const ready = rows.filter(row => isPendingStep(row) && (row.dependencyIds ?? []).every(id => delivered.has(id)));
  if (ready.length) return { kind: "dispatch", ready };
  return live ? { kind: "wait" } : { kind: "invalid" };
}

/** Plan publication and revision must obey the same graph constraints, independent of the model parser. */
export function validateWorkGraph(steps: readonly PlannedWork[]) {
  const keys = new Set(steps.map(step => step.key));
  if (!steps.length || steps.length > 16 || keys.size !== steps.length ||
      steps.some(step => !step.key.trim() || !step.botId || !step.title.trim() || !step.instruction.trim() ||
        step.dependencies.some(parent => !keys.has(parent)))) throw new Error("计划步骤或依赖无效");
  const sorted = new Set<string>();
  while (sorted.size < steps.length) {
    const ready = steps.find(step => !sorted.has(step.key) && step.dependencies.every(id => sorted.has(id)));
    if (!ready) throw new Error("计划包含循环依赖");
    sorted.add(ready.key);
  }
}
