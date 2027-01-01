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

/** A failed prerequisite blocks only its descendants. Review after independent work settles. */
export function schedule(rows: readonly GroupBoardTaskRow[], valid: (row: GroupBoardTaskRow) => boolean): Schedule {
  if (!rows.length) return { kind: "invalid" };
  if (rows.some(row => row.status === "cancelled")) return { kind: "cancel" };
  const delivered = new Set<string>();
  let invalid: GroupBoardTaskRow | undefined;
  for (const row of rows) {
    if (row.status !== "completed") continue;
    if (valid(row)) delivered.add(row.id);
    else invalid ??= row;
  }
  const live = rows.some(isLiveStep);
  if (delivered.size === rows.length) return { kind: "review" };
  const ready = rows.filter(row => isPendingStep(row) && (row.dependencyIds ?? []).every(id => delivered.has(id)));
  if (ready.length) return { kind: "dispatch", ready };
  if (invalid) return live ? { kind: "wait" } : { kind: "invalid", row: invalid };
  if (!live && rows.some(row => row.status === "failed")) return { kind: "review" };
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
