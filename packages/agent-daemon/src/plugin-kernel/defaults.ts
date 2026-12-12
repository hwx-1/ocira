import { daemonDb } from "../db/sqlite.js";
import { modelPool } from "../model-pool/gateway.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { engineSettings } from "../system/settings.js";
import { resolveTaskTools } from "../plugin-runtime/task-tools.js";
import { isPathInsideAllowedRoots } from "./path-policy.js";
import { PluginKernel } from "./kernel.js";
import { registerCoreExtensions, type CoreExtensionDeps } from "./extensions.js";
import { bootCoreHarness } from "./builtin-plugins.js";
import type { Harness, HarnessOptions } from "./harness.js";

/**
 * 现有生产实现的引用适配。这里不复制业务逻辑，也不在模块加载时启动任务；
 * ws-server 注入 dag/transport/approvals 后形成完整清单。ws-server 默认经 `dag`
 * 默认扩展分派任务（Task 17），其余扩展点目前仅用于契约与诊断。
 */
export function createCoreExtensionDeps(overrides: Partial<CoreExtensionDeps> = {}): CoreExtensionDeps {
  const base: CoreExtensionDeps = {
    models: {
      listModels: async () => {
        const snapshot = modelPool.getSnapshot();
        return (snapshot.taskModels ?? []).map((model) => ({
          id: String(model.logicalModelId ?? model.id ?? ""),
          name: String(model.displayName ?? model.id ?? ""),
          source: String(model.source ?? "local")
        })).filter((model) => model.id);
      }
    },
    tools: {
      listTools: (taskId, allowed) => pluginRuntime.dynamicCoreTools(taskId, allowed),
      resolveTask: ({ taskId, expert, allSystemTools, normalizeModelNames }) => resolveTaskTools({
        taskId,
        expert,
        allSystemTools: allSystemTools as Parameters<typeof resolveTaskTools>[0]["allSystemTools"],
        normalizeModelNames
      }).tools
    },
    skills: {
      systemPrompt: () => pluginRuntime.skillPrompt(),
      read: (pluginId, name) => pluginRuntime.readSkill(pluginId, name)
    },
    sessions: {
      list: (limit = 100) => daemonDb.listChatSessions(limit),
      get: (sessionId) => {
        const messages = daemonDb.getChatMessages(sessionId, 1);
        return messages.length ? { id: sessionId, createdAt: messages[0].createdAt, updatedAt: messages[messages.length - 1].createdAt } : undefined;
      }
    },
    storage: {
      kind: "sqlite",
      listPluginRecords: () => daemonDb.pluginRegistry.list()
    },
    sandbox: {
      mode: engineSettings.get().sandbox.mode,
      checkPath: async (filePath, roots) => isPathInsideAllowedRoots(filePath, roots)
    },
    approvals: {
      // ws-server 覆盖为真实审批桥；未注入时默认拒绝，避免后台静默放行。
      request: async () => ({ approved: false, reason: "审批扩展尚未连接" })
    },
    loop: {
      run: async () => { throw new Error("Agent loop 默认实现仍由 MultiExpertDagOrchestrator 承载，Task 17 切换"); }
    },
    dag: {
      executeTask: async () => { throw new Error("DAG 默认实现由 ws-server.orchestrator 注入"); }
    },
    scheduler: {},
    transport: { kind: "ws", broadcast: () => undefined },
    ui: { kind: "desktop", supportsThirdPartyHtml: true }
  };
  return { ...base, ...overrides };
}

/**
 * 内核默认扩展容器。`dag` 默认实现由 ws-server 覆盖为真实 DAG 派发入口；
 * 其余实现用于契约检查、诊断和后续替换，不代表已接管生产链路。
 */
export async function createShadowCoreKernel(overrides: Partial<CoreExtensionDeps> = {}): Promise<{
  kernel: PluginKernel;
  deps: CoreExtensionDeps;
  stop: () => Promise<void>;
}> {
  const deps = createCoreExtensionDeps(overrides);
  const kernel = new PluginKernel();
  kernel.register({
    manifest: {
      schemaVersion: 1,
      id: "core-extensions",
      name: "MyAgent core extensions",
      version: "2.0.0",
      description: "Shadow registry for built-in extension contracts",
      kinds: ["kernel-extension"],
      provides: ["models", "tools", "skills", "sessions", "storage", "sandbox", "approvals", "agent-loop", "dag", "scheduler", "transport", "ui"],
      runtime: "builtin",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: false,
      metadata: { shadow: true }
    },
    apply: (ctx) => registerCoreExtensions(ctx, deps)
  });
  await kernel.start("core-extensions");
  return { kernel, deps, stop: () => kernel.shutdown() };
}

/**
 * DeepSeek Harness「万物皆可插件」核心容器工厂：
 * 将 12 类内置能力拆分为独立插件挂载到同一 Harness 上下文树，支持响应式 inject、
 * 管道钩子（waterfall / bail / parallel）与运行时热替换（harness.replace）。
 */
export async function createCoreHarness(
  overrides: Partial<CoreExtensionDeps> = {},
  options: HarnessOptions = {}
): Promise<{
  harness: Harness;
  deps: CoreExtensionDeps;
  stop: () => Promise<void>;
}> {
  const deps = createCoreExtensionDeps(overrides);
  const harness = await bootCoreHarness(deps, options);
  return { harness, deps, stop: () => harness.shutdown() };
}
