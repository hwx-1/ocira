import type { MemoryEntry } from "./workspace-types";

export const MEMORY_CONTENT_LIMIT = 500;

// Keep source metadata optional: older daemons return only the core fields.
export type ManagedMemory = MemoryEntry & {
  source?: "manual" | "automatic";
  pinned?: boolean;
  sourceTaskId?: string | null;
  sourceSessionId?: string | null;
};
export type MemoryPatch = { content: string } | { pinned: boolean };
export type MemoryScopeFilter = "all" | ManagedMemory["scope"];
export type MemorySourceFilter = "all" | NonNullable<ManagedMemory["source"]> | "unknown";
export type MemoryOwners = { projects?: ReadonlyMap<string, string>; bots?: ReadonlyMap<string, string> };

export function memoryOwner(memory: ManagedMemory, owners: MemoryOwners): string {
  if (memory.scope === "bot" && memory.botId) return owners.bots?.get(memory.botId) ?? memory.botId;
  if (memory.scope === "project" && memory.projectPath) {
    return owners.projects?.get(memory.projectPath) ?? memory.projectPath.split(/[\\/]/).filter(Boolean).at(-1) ?? memory.projectPath;
  }
  return "";
}

export function memorySource(memory: ManagedMemory): Exclude<MemorySourceFilter, "all"> {
  return memory.source === "manual" || memory.source === "automatic" ? memory.source : "unknown";
}

export function filterMemories(
  memories: readonly ManagedMemory[],
  { query, scope, source, pinned }: { query: string; scope: MemoryScopeFilter; source: MemorySourceFilter; pinned: boolean },
  owners: MemoryOwners
) {
  const normalize = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  return memories.filter(memory => {
    if (scope !== "all" && scope !== memory.scope) return false;
    if (source !== "all" && source !== memorySource(memory)) return false;
    if (pinned && memory.pinned !== true) return false;
    if (!terms.length) return true;
    const haystack = normalize([memory.content, memoryOwner(memory, owners), memory.projectPath, memory.botId,
      memory.sourceTaskId, memory.sourceSessionId].filter(Boolean).join(" "));
    return terms.every(term => haystack.includes(term));
  }).sort((a, b) => Number(b.pinned === true) - Number(a.pinned === true)
    || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}
