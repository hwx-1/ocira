import type { ContextSource } from "../../context/sources.js";
import { daemonDb } from "../../db/sqlite.js";
import { canReadTaskMemory, captureTaskRead } from "../../system/thread-memory.js";
import { rankExperts, resolveExpertCandidate, hasCapability, expertRegistry } from "../../experts/loader.js";
import { modelPool } from "../../model-pool/gateway.js";
import { loadBotPrompt, loadGroupBotRole } from "../../system/bot-store.js";
import { taskGroupHandoff } from "../../system/group-handoff.js";
import { engineSettings } from "../../system/settings.js";
import { buildDirectives } from "../../system/directives.js";
import { pluginRuntime } from "../../plugin-runtime/manager.js";
import { resolveTaskTools } from "../../plugin-runtime/task-tools.js";
import { buildScopedMemorySources } from "../../system/memory-context.js";
import type { ReadMemory } from "../../rag/turn.js";
import type { RetrievalQuery } from "../../rag/hybrid.js";

/** The only workflow adapter that binds process singletons. Callers can replace any port. */
export interface WorkflowServices {
  tasks: Pick<typeof daemonDb, "getTask" | "getTaskRound" | "getBot" | "upsertDagNode">;
  models: Pick<typeof modelPool, "generateStructuredWithFallback" | "streamWithFallback"> & {
    resolveContextWindow?: typeof modelPool.resolveContextWindow;
  };
  experts: Pick<typeof expertRegistry, "listExperts" | "listAutoRoutableExperts" | "getExpert">;
  settings: Pick<typeof engineSettings, "get">;
  skills: { skillSources(projectPath: string, query: RetrievalQuery): readonly ContextSource[] };
  resolveTools: typeof resolveTaskTools;
  rankExperts: typeof rankExperts;
  resolveExpertCandidate: typeof resolveExpertCandidate;
  hasCapability: typeof hasCapability;
  captureMemoryRead?(taskId: string): () => boolean;
  canReadMemory(taskId: string): boolean;
  readMemory: ReadMemory;
  handoff: typeof taskGroupHandoff;
  botRole: typeof loadGroupBotRole;
  botPrompt: typeof loadBotPrompt;
  directives: typeof buildDirectives;
}

export function workflowServices(overrides?: Partial<WorkflowServices>): WorkflowServices {
  const settings = overrides?.settings ?? engineSettings;
  const canReadMemory = overrides?.canReadMemory ?? ((id: string) =>
    settings.get().personalization?.memoryEnabled !== false && canReadTaskMemory(id));
  return {
    tasks: daemonDb, models: modelPool, experts: expertRegistry, settings: engineSettings,
    captureMemoryRead: overrides?.canReadMemory ? undefined : captureTaskRead,
    canReadMemory, readMemory: (...args) => buildScopedMemorySources(...args),
    rankExperts: (...args) => rankExperts(...args),
    resolveExpertCandidate: (...args) => resolveExpertCandidate(...args),
    hasCapability: (...args) => hasCapability(...args),
    skills: { skillSources: (projectPath, query) => pluginRuntime.skillSources?.(projectPath, undefined, query) ?? [] },
    resolveTools: options => resolveTaskTools(options),
    handoff: (...args) => taskGroupHandoff(...args), botRole: (...args) => loadGroupBotRole(...args),
    botPrompt: (...args) => loadBotPrompt(...args), directives: () => buildDirectives(),
    ...overrides
  };
}
