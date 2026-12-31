import fs from "node:fs";
import { expect, it, vi } from "vitest";
import { memoryMigrationProgress, setStartupTracing, workspaceRecoveryProgress } from "./startup-diagnostic.js";

it.each([
  { stage: "startup.memory", tool: "sqlite", progress: memoryMigrationProgress },
  { stage: "startup.recovery", tool: "daemon", progress: workspaceRecoveryProgress }
])("reports completed $stage work at most once a second with no user fields or timer", ({ stage, tool, progress }) => {
  let now = 30;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const sink = vi.spyOn(fs, "writeSync").mockReturnValue(0);
  try {
    expect(progress()).toBeUndefined();
    setStartupTracing(true);
    const completed = progress()!;
    completed();
    now += 999;
    completed();
    now += 1;
    completed();
    completed();
    now += 4000;
    expect(sink).toHaveBeenCalledTimes(1);
    completed();
    setStartupTracing(false);
    now += 5000;
    completed();
    expect(sink.mock.calls).toEqual([1000, 5000].map((elapsedMs, i) => [2, "OCIRA_STARTUP " + JSON.stringify({
      stage, tool, phase: "progress", elapsedMs, checkpoint: i + 1
    }) + "\n"]));
  } finally {
    setStartupTracing(false);
    sink.mockRestore();
    clock.mockRestore();
  }
});
