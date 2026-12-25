import { daemonDb } from "../../db/sqlite.js";
import { canReadTaskMemory } from "../../system/thread-memory.js";
import { rankExperts, resolveExpertCandidate, hasCapability, expertRegistry } from "../../experts/loader.js";
import { modelPool } from "../../model-pool/gateway.js";
import { loadBotPrompt, loadGroupBotRole } from "../../system/bot-store.js";
import { taskGroupHandoff } from "../../system/group-handoff.js";
import { engineSettings } from "../../system/settings.js";
import { buildDirectives } from "../../system/directives.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import { resolveTaskTools } from "../../plugin-runtime/task-tools.js";
import { buildScopedMemorySources } from "../../system/memory-context.js";
import { createTaskRecall } from "../../memory/task-recall.js";

/** The only workflow adapter that binds process singletons. Callers can replace any port. */
export interface WorkflowServices {
  tasks: Pick<typeof daemonDb, "getTask" | "getTaskRound" | "getBot" | "upsertDagNode">;
  models: Pick<typeof modelPool, "generateStructuredWithFallback" | "streamWithFallback">;
  experts: Pick<typeof expertRegistry, "listExperts" | "listAutoRoutableExperts" | "getExpert">;
  settings: Pick<typeof engineSettings, "get">;
  skills: Pick<typeof pluginRuntime, "skillSources">;
  resolveTools: typeof resolveTaskTools;
  rankExperts: typeof rankExperts;
  resolveExpertCandidate: typeof resolveExpertCandidate;
  hasCapability: typeof hasCapability;
  canReadMemory(taskId: string): boolean;
  recall: ReturnType<typeof createTaskRecall>;
  handoff: typeof taskGroupHandoff;
  botRole: typeof loadGroupBotRole;
  botPrompt: typeof loadBotPrompt;
  directives: typeof buildDirectives;
}

export function workflowServices(overrides?: Partial<WorkflowServices>): WorkflowServices {
  const canReadMemory = overrides?.canReadMemory ?? ((id: string) => canReadTaskMemory(id));
  return {
    tasks: daemonDb, models: modelPool, experts: expertRegistry, settings: engineSettings,
    canReadMemory, recall: createTaskRecall(canReadMemory, (...args) => buildScopedMemorySources(...args)),
    rankExperts: (...args) => rankExperts(...args),
    resolveExpertCandidate: (...args) => resolveExpertCandidate(...args),
    hasCapability: (...args) => hasCapability(...args),
    skills: pluginRuntime, resolveTools: options => resolveTaskTools(options),
    handoff: (...args) => taskGroupHandoff(...args), botRole: bot => loadGroupBotRole(bot),
    botPrompt: (...args) => loadBotPrompt(...args), directives: () => buildDirectives(),
    ...overrides
  };
}
