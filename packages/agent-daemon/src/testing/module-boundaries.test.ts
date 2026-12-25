import { expect, it, vi } from "vitest";

// Loading a core module must work without initializing any live service.
vi.mock("../db/sqlite.js", () => { throw new Error("unexpected database dependency"); });
vi.mock("../model-pool/gateway.js", () => { throw new Error("unexpected model pool dependency"); });
vi.mock("../system/settings.js", () => { throw new Error("unexpected settings dependency"); });
vi.mock("../plugin-runtime/manager.js", () => { throw new Error("unexpected plugin runtime dependency"); });

it("loads execution, scheduling and context assembly without daemon singletons", async () => {
  const [planner, scheduler, prepare, delegation, runner, settlement] = await Promise.all([
    import("../orchestrator/workflow/planner.js"), import("../orchestrator/workflow/scheduler.js"),
    import("../orchestrator/workflow/prepare.js"), import("../orchestrator/workflow/delegation.js"),
    import("../orchestrator/workflow/node-runner.js"), import("../orchestrator/workflow/settlement.js")
  ]);
  expect(planner.planDag).toBeTypeOf("function");
  expect(scheduler.scheduleNodes).toBeTypeOf("function");
  expect(prepare.prepareWorkflow).toBeTypeOf("function");
  expect(delegation.createDelegation).toBeTypeOf("function");
  expect(runner.runSingleExpertNode).toBeTypeOf("function");
  expect(settlement.settleWorkflow).toBeTypeOf("function");
});

it("loads MCP, memory and context independently of runtime adapters", async () => {
  const { McpManager } = await import("../mcp/registry.js");
  const { MemoryStore } = await import("../memory/storage/store.js");
  const { selectMemory } = await import("../memory/selection.js");
  const { compactContext } = await import("../context/compaction.js");
  expect(new McpManager().serverIds()).toEqual([]);
  expect(MemoryStore).toBeTypeOf("function");
  expect(selectMemory).toBeTypeOf("function");
  expect(compactContext).toBeTypeOf("function");
});

it("reads Bot file memory without loading the role, settings or structured memory store", async () => {
  const { INITIAL_MEMORY } = await import("../system/bot/files.js");
  const { fileMemoryOrEmpty } = await import("../system/bot/memory-recall.js");
  expect(fileMemoryOrEmpty(() => INITIAL_MEMORY)).toBe("");
  expect(fileMemoryOrEmpty(() => "项目使用 pnpm")).toBe("项目使用 pnpm");
  expect(fileMemoryOrEmpty(() => { throw new Error("missing file"); })).toBe("");
});
