import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "./settings.js";
import type { MemoryContextVisibility } from "../memory/types.js";
import { formatMemoryContext, formatProjectRules } from "../memory/format.js";
import { type MemoryReader, selectMemory } from "../memory/selection.js";
import { memorySources } from "../memory/sources.js";

const reader: MemoryReader = {
  enabled: () => Boolean(engineSettings.get().personalization?.memoryEnabled),
  candidates: (...args) => daemonDb.memoryContextCandidates(...args)
};

/** Read authorized, ranked evidence. Project policy has its own route budget. */
export function selectMemoryContext(projectPath?: string, botId?: string, query?: string, visibility?: MemoryContextVisibility) {
  return selectMemory(reader, projectPath, botId, query, visibility).optional;
}

export function buildScopedMemorySources(projectPath?: string, botId?: string, query?: string, visibility?: MemoryContextVisibility) {
  return memorySources(selectMemory(reader, projectPath, botId, query, visibility));
}

/** Existing chat / Bot callers still get the familiar single JSON history block. */
export function buildMemoryContext(projectPath?: string, botId?: string, query?: string, visibility?: MemoryContextVisibility): string {
  const { optional, required } = selectMemory(reader, projectPath, botId, query, visibility);
  return [formatProjectRules(required), formatMemoryContext(optional)].filter(Boolean).join("\n\n");
}

export { rankMemoryContext } from "../memory/ranking.js";
export { formatMemoryContext } from "../memory/format.js";
export type { MemoryContextCandidate } from "../memory/types.js";
