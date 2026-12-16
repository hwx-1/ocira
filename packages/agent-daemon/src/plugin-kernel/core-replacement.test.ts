import { describe, expect, it, vi } from "vitest";

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    listChatSessions: () => [],
    getChatMessages: () => [],
    pluginRegistry: { list: () => [] }
  }
}));
vi.mock("../model-pool/gateway.js", () => ({
  modelPool: { getSnapshot: () => ({ taskModels: [] }) }
}));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ sandbox: { mode: "read-only" } }) }
}));
vi.mock("../plugin-runtime/manager.js", () => ({
  pluginRuntime: {
    dynamicCoreTools: () => ({}),
    skillPrompt: () => "",
    readSkill: vi.fn()
  }
}));
vi.mock("../experts/loader.js", () => ({
  expertRegistry: { filterToolsForExpert: () => ({}) }
}));

import { createShadowCoreKernel } from "./defaults.js";
import type { CoreExtensionDeps } from "./extensions.js";

describe("Task 12 核心扩展替换", () => {
  it("storage/approvals/dag/scheduler/transport/loop 替身被实际调用，停止后内核清理", async () => {
    const calls: string[] = [];
    const overrides: Partial<CoreExtensionDeps> = {
      storage: {
        kind: "memory-test",
        listPluginRecords: () => { calls.push("storage"); return []; }
      },
      approvals: {
        request: async () => { calls.push("approvals"); return { approved: true, reason: "test-double" }; }
      },
      dag: {
        executeTask: async (taskId) => { calls.push(`dag:${taskId}`); return { ok: true }; }
      },
      scheduler: {
        sync: async () => { calls.push("scheduler"); return { dispatched: 1 }; }
      },
      transport: {
        kind: "test-transport",
        broadcast: (event) => { calls.push(`transport:${String(event.type)}`); }
      },
      loop: {
        run: async ({ taskId }) => {
          calls.push(`loop:${taskId}`);
          return { fullOutput: "ok", finalText: "ok", continuedBody: "", finishReason: "stop" };
        }
      }
    };
    const shadow = await createShadowCoreKernel(overrides);
    try {
      const storage = shadow.kernel.getDefault<CoreExtensionDeps["storage"]>("storage")!;
      const approvals = shadow.kernel.getDefault<CoreExtensionDeps["approvals"]>("approvals")!;
      const dag = shadow.kernel.getDefault<CoreExtensionDeps["dag"]>("dag")!;
      const scheduler = shadow.kernel.getDefault<CoreExtensionDeps["scheduler"]>("scheduler")!;
      const transport = shadow.kernel.getDefault<CoreExtensionDeps["transport"]>("transport")!;
      const loop = shadow.kernel.getDefault<CoreExtensionDeps["loop"]>("agent-loop")!;

      expect(storage.kind).toBe("memory-test");
      storage.listPluginRecords();
      await approvals.request({ taskId: "task-1", actionType: "mcp.tool", riskLevel: "medium", summary: "test" });
      await dag.executeTask("task-1", "prompt", "/tmp");
      await scheduler.sync?.();
      transport.broadcast({ type: "test.event" });
      const result = await loop.run({
        taskId: "task-1", prompt: "prompt", round: 1, node: { id: "only", title: "one" },
        expert: { id: "demo", modelPreference: { tier: "coding", temperature: 0.2 } },
        workspaceRoot: ".", systemPrompt: "", tools: {}, allowWrite: false,
        broadcast() {}, progress() {}
      });
      expect(result.finalText).toBe("ok");

      expect(calls).toEqual([
        "storage",
        "approvals",
        "dag:task-1",
        "scheduler",
        "transport:test.event",
        "loop:task-1"
      ]);
    } finally {
      await shadow.stop();
    }
    expect(shadow.kernel.getDefault("storage")).toBeUndefined();
  });
});
