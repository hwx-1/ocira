import { describe, expect, it } from "vitest";
import { parseRunDeps, runDependencyDecision, runHandoff, type RunDependencyState } from "./run-dependencies.js";

const row = (id: string, status: string, deps: string[] = [], result?: string): RunDependencyState =>
  ({ id, status, deps: JSON.stringify(deps), result, task_id: "task_" + id });

describe("durable Run dependency contracts", () => {
  it("fails closed on malformed IDs or missing predecessors, including a previously ready row", () => {
    expect(parseRunDeps('["same","same"]')).toEqual(["same"]);
    expect(parseRunDeps("{}")).toBeNull();
    expect(parseRunDeps("[null]")).toBeNull();
    expect(runDependencyDecision(row("x", "ready", ["missing"]), new Map())).toEqual({
      status: "blocked", note: "上游任务未完成：missing"
    });
  });

  it("waits for actual completion and explains interrupted dependents", () => {
    const terminal = row("leaf", "pending", ["up"]);
    const rows = new Map([["up", row("up", "dispatched")]]);
    expect(runDependencyDecision(terminal, rows).status).toBe("pending");
    rows.set("up", row("up", "failed"));
    expect(runDependencyDecision(terminal, rows)).toEqual({ status: "blocked", note: "上游任务未完成：up" });
    rows.set("up", row("up", "completed"));
    expect(runDependencyDecision(terminal, rows).status).toBe("ready");
  });

  it("hands off only direct completed prerequisites, and bounds their content", () => {
    const deps = new Map([
      ["root", row("root", "completed", [], "OLDER_UNRELATED")],
      ["direct", row("direct", "completed", ["root"], "START_" + "x".repeat(4000) + "_END")],
      ["draft", row("draft", "dispatched", [], "UNFINISHED")],
      ["bad", row("bad", "failed", [], "UNTRUSTED_OUTPUT")]
    ]);
    const text = runHandoff(row("last", "pending", ["direct", "draft", "bad"]), deps);
    expect(text).toContain("task_direct");
    expect(text).toContain("START_");
    expect(text).toContain("_END");
    expect(text).toContain("工作树相互隔离");
    expect(text).not.toMatch(/OLDER_UNRELATED|UNFINISHED|UNTRUSTED_OUTPUT/);
    expect(text.length).toBeLessThan(2200);
  });
});
