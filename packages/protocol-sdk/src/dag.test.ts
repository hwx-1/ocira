import { expect, it } from "vitest";
import { DagExecutionPlanSchema, PlannedDagNodeSchema } from "./dag.js";

const node = { id: "step_1", title: "回答", expertId: "general", instruction: "计算 31 + 16" };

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
  for (const invalid of [{ instruction: null }, { dependsOn: null }, { isVerificationStep: null }]) {
    expect(PlannedDagNodeSchema.safeParse({ ...node, writePaths: null, ...invalid }).success).toBe(false);
  }
});
