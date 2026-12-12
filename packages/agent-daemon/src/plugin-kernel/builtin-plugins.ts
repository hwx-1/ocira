import type { CoreTool } from "ai";
import type {
  AgentLoopExtension,
  ApprovalExtension,
  CoreExtensionDeps,
  DagSchedulerExtension,
  ModelProviderExtension,
  QueueSchedulerExtension,
  SandboxExtension,
  SessionStoreExtension,
  SkillProviderExtension,
  StorageExtension,
  ToolProviderExtension,
  TransportExtension,
  UiExtension
} from "./extensions.js";
import { Harness, type HarnessContext, type HarnessOptions, type HarnessPlugin } from "./harness.js";

export interface TaskDispatchPayload {
  taskId: string;
  prompt: string;
  workspace: string;
  options?: Record<string, unknown>;
}

/**
 * 遵循 DeepSeek Harness「万物皆可插件」原则：
 * 将 12 类核心能力拆分为独立、可声明依赖（inject）、可热替换（replace）的内置插件，
 * 不再由单一巨石插件打包注册。
 */
export function createBuiltinCorePlugins(deps: CoreExtensionDeps): HarnessPlugin[] {
  const storagePlugin: HarnessPlugin = {
    name: "builtin:storage",
    apply(ctx: HarnessContext) {
      ctx.provide<StorageExtension>("storage", deps.storage);
      ctx.setDefaultExtension("storage", deps.storage);
    }
  };

  const sessionsPlugin: HarnessPlugin = {
    name: "builtin:sessions",
    inject: ["storage"],
    apply(ctx: HarnessContext) {
      ctx.provide<SessionStoreExtension>("sessions", deps.sessions);
      ctx.setDefaultExtension("sessions", deps.sessions);
    }
  };

  const sandboxPlugin: HarnessPlugin = {
    name: "builtin:sandbox",
    apply(ctx: HarnessContext) {
      ctx.provide<SandboxExtension>("sandbox", deps.sandbox);
      ctx.setDefaultExtension("sandbox", deps.sandbox);
    }
  };

  const approvalsPlugin: HarnessPlugin = {
    name: "builtin:approvals",
    apply(ctx: HarnessContext) {
      const wrapped: ApprovalExtension = {
        async request(request) {
          // 电脑操控强制人工审批红线：不允许插件 via bail 绕过
          if (request.actionType !== "computer.use") {
            const intercepted = await ctx.bail<{ approved: boolean; reason?: string }>("approval:request", request);
            if (intercepted !== undefined) return intercepted;
          }
          return deps.approvals.request(request);
        }
      };
      ctx.provide<ApprovalExtension>("approvals", wrapped);
      ctx.setDefaultExtension("approvals", wrapped);
    }
  };

  const modelsPlugin: HarnessPlugin = {
    name: "builtin:models",
    apply(ctx: HarnessContext) {
      const wrapped: ModelProviderExtension = {
        async listModels() {
          const base = await deps.models.listModels();
          return ctx.waterfall("models:list", base);
        },
        ...(deps.models.health ? { health: (modelId: string) => deps.models.health!(modelId) } : {})
      };
      ctx.provide<ModelProviderExtension>("models", wrapped);
      ctx.setDefaultExtension("models", wrapped);
    }
  };

  const skillsPlugin: HarnessPlugin = {
    name: "builtin:skills",
    apply(ctx: HarnessContext) {
      ctx.provide<SkillProviderExtension>("skills", deps.skills);
      ctx.registerExtension("skills", deps.skills);
      ctx.setDefaultExtension("skills", deps.skills);
    }
  };

  const toolsPlugin: HarnessPlugin = {
    name: "builtin:tools",
    inject: ["sandbox", "skills"],
    apply(ctx: HarnessContext) {
      const wrapped: ToolProviderExtension = {
        listTools(taskId, allowed) {
          const merged: Record<string, CoreTool> = { ...deps.tools.listTools(taskId, allowed) };
          for (const ext of ctx.getExtensions<ToolProviderExtension>("tools")) {
            if (ext.pluginId === "builtin:tools") continue;
            Object.assign(merged, ext.implementation.listTools(taskId, allowed));
          }
          return merged;
        },
        ...(deps.tools.resolveTask
          ? {
              resolveTask: (input) => deps.tools.resolveTask!(input)
            }
          : {}),
        ...(deps.tools.createSystemTools
          ? {
              createSystemTools: (roots, taskId, abortSignal) =>
                deps.tools.createSystemTools!(roots, taskId, abortSignal)
            }
          : {})
      };
      ctx.provide<ToolProviderExtension>("tools", wrapped);
      ctx.registerExtension("tools", wrapped);
      ctx.setDefaultExtension("tools", wrapped);
    }
  };

  const transportPlugin: HarnessPlugin = {
    name: "builtin:transport",
    apply(ctx: HarnessContext) {
      ctx.provide<TransportExtension>("transport", deps.transport);
      ctx.setDefaultExtension("transport", deps.transport);
    }
  };

  const agentLoopPlugin: HarnessPlugin = {
    name: "builtin:agent-loop",
    inject: ["models", "tools", "skills", "approvals"],
    apply(ctx: HarnessContext) {
      ctx.provide<AgentLoopExtension>("agent-loop", deps.loop);
      ctx.setDefaultExtension("agent-loop", deps.loop);
    }
  };

  const dagPlugin: HarnessPlugin = {
    name: "builtin:dag",
    inject: ["agent-loop", "tools", "models", "approvals"],
    apply(ctx: HarnessContext) {
      const wrapped: DagSchedulerExtension = {
        async executeTask(taskId, prompt, workspace, options) {
          const payload = await ctx.waterfall<TaskDispatchPayload>("task:before-dispatch", {
            taskId,
            prompt,
            workspace,
            options
          });
          const result = await deps.dag.executeTask(
            payload.taskId,
            payload.prompt,
            payload.workspace,
            payload.options
          );
          await ctx.parallel("task:after-dispatch", { ...payload, result });
          return result;
        }
      };
      ctx.provide<DagSchedulerExtension>("dag", wrapped);
      ctx.setDefaultExtension("dag", wrapped);
    }
  };

  const schedulerPlugin: HarnessPlugin = {
    name: "builtin:scheduler",
    inject: ["dag"],
    apply(ctx: HarnessContext) {
      ctx.provide<QueueSchedulerExtension>("scheduler", deps.scheduler);
      ctx.setDefaultExtension("scheduler", deps.scheduler);
    }
  };

  const uiPlugin: HarnessPlugin = {
    name: "builtin:ui",
    apply(ctx: HarnessContext) {
      ctx.provide<UiExtension>("ui", deps.ui);
      ctx.setDefaultExtension("ui", deps.ui);
    }
  };

  return [
    storagePlugin,
    sessionsPlugin,
    sandboxPlugin,
    approvalsPlugin,
    modelsPlugin,
    skillsPlugin,
    toolsPlugin,
    transportPlugin,
    agentLoopPlugin,
    dagPlugin,
    schedulerPlugin,
    uiPlugin
  ];
}

export const BUILTIN_CORE_PLUGIN_NAMES = [
  "builtin:storage",
  "builtin:sessions",
  "builtin:sandbox",
  "builtin:approvals",
  "builtin:models",
  "builtin:skills",
  "builtin:tools",
  "builtin:transport",
  "builtin:agent-loop",
  "builtin:dag",
  "builtin:scheduler",
  "builtin:ui"
] as const;

/**
 * 启动完整的 DeepSeek Harness 核心容器：
 * 12 个核心能力各自作为独立插件挂载，支持响应式 inject 与运行时热替换。
 */
export async function bootCoreHarness(
  deps: CoreExtensionDeps,
  options: HarnessOptions = {}
): Promise<Harness> {
  const harness = new Harness(options);
  for (const plugin of createBuiltinCorePlugins(deps)) {
    harness.plugin(plugin);
  }
  await harness.flush();
  return harness;
}
