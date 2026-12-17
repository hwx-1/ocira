import { describe, expect, it } from "vitest";
import { PluginKernel } from "./kernel.js";
import { registerCoreExtensions, type CoreExtensionDeps } from "./extensions.js";

function deps(): CoreExtensionDeps {
  return {
    models: { listModels: async () => [] },
    tools: { listTools: () => ({}) },
    skills: { systemPrompt: () => "", read: () => { throw new Error("none"); } },
    sessions: { list: () => [], get: () => undefined },
    storage: { kind: "sqlite", listPluginRecords: () => [] },
    sandbox: { mode: "workspace-write" },
    approvals: { request: async () => ({ approved: false }) },
    loop: { run: async () => ({ fullOutput: "ok", finalText: "ok", continuedBody: "", finishReason: "stop" }) },
    dag: { executeTask: async () => ({ ok: true }) },
    scheduler: {},
    transport: { kind: "ws", broadcast: () => undefined },
    ui: { kind: "desktop", supportsThirdPartyHtml: true }
  };
}

describe("十一类核心扩展点", () => {
  it("全部默认实现可注册、替换并在 stop 后恢复/清理", async () => {
    const kernel = new PluginKernel();
    const original = deps();
    kernel.register({
      manifest: {
        schemaVersion: 1, id: "core", name: "core", version: "1.0.0", description: "",
        kinds: ["kernel-extension"], provides: ["models", "tools", "skills", "sessions", "storage", "sandbox", "approvals", "agent-loop", "dag", "scheduler", "transport", "ui"],
        runtime: "builtin", inject: [], depends: [], apiVersion: "1.0.0", permissions: [], platforms: [], inferred: false, metadata: {}
      },
      apply: (ctx) => registerCoreExtensions(ctx, original)
    });
    await kernel.start("core");
    for (const point of ["models", "sessions", "storage", "sandbox", "approvals", "agent-loop", "dag", "scheduler", "transport", "ui"]) {
      expect(kernel.getDefault(point)).toBeDefined();
    }
    expect(kernel.getExtensions("tools")).toHaveLength(1);
    expect(kernel.getExtensions("skills")).toHaveLength(1);

    const replacement = { ...original, storage: { kind: "memory", listPluginRecords: () => [] } };
    kernel.register({
      manifest: {
        schemaVersion: 1, id: "replacement", name: "replacement", version: "1.0.0", description: "",
        kinds: ["kernel-extension"], provides: ["storage"], runtime: "builtin", inject: [], depends: [],
        apiVersion: "1.0.0", permissions: [], platforms: [], inferred: false, metadata: {}
      },
      apply: (ctx) => ctx.setDefaultExtension("storage", replacement.storage)
    });
    await kernel.start("replacement");
    expect(kernel.getDefault<{ kind: string }>("storage")?.kind).toBe("memory");
    await kernel.stop("replacement");
    expect(kernel.getDefault<{ kind: string }>("storage")?.kind).toBe("sqlite");
    await kernel.shutdown();
    expect(kernel.getDefault("storage")).toBeUndefined();
  });
});
