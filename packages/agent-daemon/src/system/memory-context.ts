import { captureGlobalMemory } from "./memory-access.js";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "./settings.js";
import type { MemoryContextVisibility } from "../memory/types.js";
import { formatMemoryContext, formatProjectRules } from "../memory/format.js";
import { type MemoryReader, selectMemory } from "../memory/selection.js";
import { memorySources } from "../memory/sources.js";
import { createInjectionRecorder, type MemoryRecallTracking } from "../memory/pipeline/recall.js";

const reader: MemoryReader = {
  enabled: () => Boolean(engineSettings.get().personalization?.memoryEnabled),
  candidates: (...args) => daemonDb.memoryContextCandidates(...args)
};

/** Read authorized, ranked evidence. Project policy has its own route budget. */
export function selectMemoryContext(projectPath?: string, botId?: string, query?: string, visibility?: MemoryContextVisibility) {
  return selectMemory(reader, projectPath, botId, query, visibility).optional;
}

export function buildScopedMemorySources(
  projectPath?: string,
  botId?: string,
  query?: string,
  visibility?: MemoryContextVisibility,
  tracking?: MemoryRecallTracking
) {
  const authorized = captureGlobalMemory();
  if (!authorized()) return [];
  const onInjected = createInjectionRecorder(tracking, entries => {
    if (!authorized()) return;
    daemonDb.memory?.recordUsage?.(entries);
  });
  return memorySources(selectMemory(reader, projectPath, botId, query, visibility, "route"), ids => {
    if (!authorized()) return;
    return daemonDb.memory.currentRows(ids);
  }, onInjected);
}

/** Existing chat / Bot callers still get the familiar single JSON history block. */
export function buildMemoryContext(projectPath?: string, botId?: string, query?: string, visibility?: MemoryContextVisibility): string {
  const { optional, required } = selectMemory(reader, projectPath, botId, query, visibility);
  return [formatProjectRules(required), formatMemoryContext(optional)].filter(Boolean).join("\n\n");
}

export { rankMemoryContext } from "../memory/ranking.js";
export { formatMemoryContext } from "../memory/format.js";
export type { MemoryContextCandidate } from "../memory/types.js";
export type { MemoryRecallTracking } from "../memory/pipeline/recall.js";
