import { describe, expect, it } from "vitest";
import { taskRouteRequest } from "./task-models";

describe("task composer model request", () => {
  const route = { modelId: "", hasModelDirectory: true, followUp: true, changed: false, summoned: false };
  it("does not turn a previous Bot lock into a new Auto choice on send", () => {
    expect(taskRouteRequest(route)).toEqual({});
    expect(taskRouteRequest({ ...route, modelId: "saved" })).toEqual({});
  });
  it("respects explicit resets, new selections, summons and legacy daemons", () => {
    for (const change of [{ changed: true }, { followUp: false }, { summoned: true }]) {
      expect(taskRouteRequest({ ...route, ...change })).toEqual({ modelChoice: { mode: "auto" } });
    }
    const changed = { ...route, changed: true, modelId: "selected" };
    expect(taskRouteRequest(changed)).toEqual({ modelChoice: { mode: "manual", modelId: "selected" } });
    expect(taskRouteRequest({ ...changed, hasModelDirectory: false })).toEqual({ preferredModelId: "selected" });
  });
});
