import { expect, it } from "vitest";
import { DagExecutionPlanSchema, PlannedDagNodeSchema } from "./dag.js";
import {
  WorkflowControlParamsSchema, WorkflowRevisionParamsSchema, WorkflowSuggestionParamsSchema, WorkflowSuggestionSchema
} from "./rpc.js";

const node = { id: "step_1", title: "回答", expertId: "general", instruction: "计算 31 + 16" };

it("only accepts versioned workflow controls and instruction-only revisions", () => {
  const turn = { taskId: "task", round: 1, attemptId: "attempt-1" };
  const target = { ...turn, expectedRevision: 0, nodeId: "step_1" };
  const revise = { ...target, instruction: "  先核对输入  " };
  expect(WorkflowRevisionParamsSchema.parse(revise).instruction).toBe("先核对输入");
  for (const invalid of [{ writePaths: [] }, { dependsOn: [] }, { expertId: "admin" }, { round: 0 },
    { expectedRevision: -1 }, { attemptId: undefined }, { instruction: " " }, { instruction: "字".repeat(4001) }]) {
    expect(WorkflowRevisionParamsSchema.safeParse({ ...revise, ...invalid }).success).toBe(false);
  }
  for (const action of ["pause", "resume", "finish"]) {
    const request = { ...turn, action, expectedVersion: 3 };
    expect(WorkflowControlParamsSchema.parse(request)).toEqual(request);
    expect(WorkflowControlParamsSchema.safeParse({ ...request, nodeId: "step_1" }).success).toBe(false);
  }
  const retry = { ...target, action: "retry", expectedVersion: 4 };
  const skip = { ...retry, action: "skip" };
  expect(WorkflowControlParamsSchema.parse(skip)).toEqual(skip);
  expect(WorkflowControlParamsSchema.parse({ ...skip, action: "unskip" }).action).toBe("unskip");
  for (const patch of [{ instruction: "override" }, { automatic: true }, { expectedRevision: undefined },
    { nodeId: undefined }, { expectedVersion: undefined }]) {
    expect(WorkflowControlParamsSchema.safeParse({ ...skip, ...patch }).success).toBe(false);
  }
  expect(WorkflowControlParamsSchema.parse(retry)).toEqual(retry);
  for (const missing of Object.keys(target).concat("expectedVersion")) {
    expect(WorkflowControlParamsSchema.safeParse({ ...retry, [missing]: undefined }).success).toBe(false);
  }
  const suggestion = { ...target, expectedVersion: 4 };
  expect(WorkflowSuggestionParamsSchema.parse(suggestion)).toEqual(suggestion);
  expect(WorkflowSuggestionParamsSchema.safeParse(retry).success).toBe(false);
  expect(WorkflowSuggestionSchema.safeParse({ guidance: "重新读取", action: "retry" }).success).toBe(false);
  expect(WorkflowSuggestionSchema.safeParse({ guidance: "字".repeat(601) }).success).toBe(false);
});

it("normalizes a planner's null writePaths like an omitted scope, including on revalidation", () => {
  const plan = DagExecutionPlanSchema.parse({
    goalSummary: "问答",
    nodes: [
      { ...node, writePaths: null },
      { ...node, id: "step_2", writePaths: [], dependsOn: ["step_1"] },
      { ...node, id: "step_3", writePaths: ["src/index.ts"] }
    ]
  });
  expect(plan.nodes[0]).toEqual(PlannedDagNodeSchema.parse(node));
  expect(plan.nodes.map(n => n.writePaths)).toEqual([undefined, [], ["src/index.ts"]]);
  expect(JSON.parse(JSON.stringify(plan)).nodes[0]).not.toHaveProperty("writePaths");
  expect(DagExecutionPlanSchema.parse(plan)).toEqual(plan);
});

it("still rejects malformed scopes, missing instructions and invalid dependencies", () => {
  for (const writePaths of ["null", "src", {}, [null], [""], ["a".repeat(513)], Array(17).fill("x")]) {
    expect(PlannedDagNodeSchema.safeParse({ ...node, writePaths }).success).toBe(false);
  }
  for (const invalid of [{ instruction: null }, { dependsOn: [null] }, { isVerificationStep: "false" },
    { verificationKind: "run" }, { id: null }, { title: null }, { expertId: null }]) {
    expect(PlannedDagNodeSchema.safeParse({ ...node, writePaths: null, ...invalid }).success).toBe(false);
  }
});

it("normalizes all nullish optional planner fields without erasing explicit false or read-only scopes", () => {
  const fields = { dependsOn: null, writePaths: null, isVerificationStep: null, verificationKind: null };
  const parsed = PlannedDagNodeSchema.parse({ ...node, ...fields });
  expect(parsed).toEqual({ ...node, dependsOn: [], isVerificationStep: false });
  expect(PlannedDagNodeSchema.parse({ ...node, ...fields, writePaths: [], isVerificationStep: true, verificationKind: "operation" }))
    .toMatchObject({ writePaths: [], isVerificationStep: true, verificationKind: "operation" });
  expect(DagExecutionPlanSchema.safeParse({ goalSummary: null, nodes: [node] }).success).toBe(false);
});

it("round-trips the read-only static verification contract", () => {
  const review = { ...node, isVerificationStep: true, verificationKind: "static", dependsOn: [], writePaths: [] };
  const plan = { goalSummary: "review", nodes: [review] };
  expect(DagExecutionPlanSchema.parse(JSON.parse(JSON.stringify(plan)))).toEqual(plan);
});
