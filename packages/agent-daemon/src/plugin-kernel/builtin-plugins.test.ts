import { describe, expect, it, vi } from "vitest";

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    listChatSessions: () => [],
    getChatMessages: () => [],
    pluginRegistry: { list: () => [] }
  }
}));
vi.mock("../model-pool/gateway.js", () => ({
  modelPool: { getSnapshot: () => ({ taskModels: [{ id: "m1", displayName: "Model 1", source: "local" }] }) }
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

import { BUILTIN_CORE_PLUGIN_NAMES, createCoreHarness } from "./index.js";
import type { ApprovalExtension, DagSchedulerExtension, ModelProviderExtension } from "./extensions.js";

describe("DeepSeek Harness 万物皆可插件：12 类内置核心插件", () => {
  it("全部 12 类核心能力以独立插件挂载并进入 active 状态", async () => {
    const { harness, stop } = await createCoreHarness();
    try {
      const info = harness.inspect();
      expect(info.activeCount).toBe(BUILTIN_CORE_PLUGIN_NAMES.length);
      expect(info.pendingCount).toBe(0);
      expect(info.errorCount).toBe(0);
      const mountedNames = info.root.children.map((c) => c.name);
      expect(mountedNames).toEqual([...BUILTIN_CORE_PLUGIN_NAMES]);
      expect(info.services).toEqual(
        expect.arrayContaining([
          "storage",
          "sessions",
          "sandbox",
          "approvals",
          "models",
          "skills",
          "tools",
          "transport",
          "agent-loop",
          "dag",
          "scheduler",
          "ui"
        ])
      );
    } finally {
      await stop();
    }
  });

  it("支持插件通过 waterfall/bail 介入任务派发、模型列表与审批（但电脑操控红线不可绕过）", async () => {
    const calls: string[] = [];
    const { harness, stop } = await createCoreHarness({
      dag: {
        executeTask: async (taskId, prompt) => {
          calls.push(`dag:${taskId}:${prompt}`);
          return { ok: true };
        }
      },
      approvals: {
        request: async (req) => {
          calls.push(`default-approval:${req.actionType}`);
          return { approved: false, reason: "manual-required" };
        }
      }
    });

    try {
      harness.plugin({
        name: "middleware-plugin",
        inject: ["dag", "models", "approvals"],
        apply(ctx) {
          ctx.on("task:before-dispatch", (payload: { taskId: string; prompt: string; workspace: string }) => ({
            ...payload,
            prompt: `[harness] ${payload.prompt}`
          }));
          ctx.on("models:list", (list: Array<{ id: string; name: string; source: string }>) => [
            ...list,
            { id: "plugin-model", name: "Plugin Model", source: "plugin" }
          ]);
          ctx.on("approval:request", (req: { actionType: string }) => {
            if (req.actionType === "mcp.tool") return { approved: true, reason: "policy-plugin" };
            return { approved: true, reason: "should-not-bypass-computer-use" };
          });
        }
      });
      await harness.flush();

      const dag = harness.getDefault<DagSchedulerExtension>("dag")!;
      await dag.executeTask("t-1", "hello", "/tmp");
      expect(calls).toContain("dag:t-1:[harness] hello");

      const models = harness.getDefault<ModelProviderExtension>("models")!;
      const modelList = await models.listModels();
      expect(modelList.map((m) => m.id)).toEqual(["m1", "plugin-model"]);

      const approvals = harness.getDefault<ApprovalExtension>("approvals")!;
      const mcpDecision = await approvals.request({
        taskId: "t-1",
        actionType: "mcp.tool",
        riskLevel: "medium",
        summary: "call tool"
      });
      expect(mcpDecision).toEqual({ approved: true, reason: "policy-plugin" });

      // 电脑操控强制人工审批红线不可被 bail 绕过
      const computerDecision = await approvals.request({
        taskId: "t-1",
        actionType: "computer.use",
        riskLevel: "high",
        summary: "click screen"
      });
      expect(computerDecision.approved).toBe(false);
      expect(calls).toContain("default-approval:computer.use");
    } finally {
      await stop();
    }
  });

  it("热替换 builtin:models 时，依赖它的 agent-loop 与 dag 自动级联重激活并恢复就绪", async () => {
    const { harness, stop } = await createCoreHarness();
    try {
      await harness.replace("builtin:models", {
        name: "builtin:models",
        apply(ctx) {
          const custom: ModelProviderExtension = {
            listModels: async () => [{ id: "swapped-model", name: "Swapped", source: "custom" }]
          };
          ctx.provide("models", custom);
          ctx.setDefaultExtension("models", custom);
        }
      });

      const info = harness.inspect();
      expect(info.activeCount).toBe(BUILTIN_CORE_PLUGIN_NAMES.length);
      expect(info.pendingCount).toBe(0);
      expect(harness.findScope("builtin:agent-loop")?.status).toBe("active");
      expect(harness.findScope("builtin:dag")?.status).toBe("active");
      const models = harness.getDefault<ModelProviderExtension>("models")!;
      expect(await models.listModels()).toEqual([{ id: "swapped-model", name: "Swapped", source: "custom" }]);
    } finally {
      await stop();
    }
  });
});
