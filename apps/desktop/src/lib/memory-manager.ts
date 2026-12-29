import type { MemoryCategory } from "@myagent/protocol-sdk";
import type { MemoryEntry } from "./workspace-types";
import { projectEvidence } from "./memory-evidence";

export const MEMORY_CONTENT_LIMIT = 500;

// Keep source metadata optional: older daemons return only the core fields.
export type ManagedMemory = MemoryEntry & {
  source?: "manual" | "automatic";
  pinned?: boolean;
  sourceTaskId?: string | null;
  sourceSessionId?: string | null;
  category?: MemoryCategory;
  importance?: number;
  accessCount?: number;
  lastAccessedAt?: number;
};
export type MemoryPatch =
  | { content: string; validUntil?: number | null; category?: MemoryCategory; importance?: number }
  | { pinned: boolean }
  | { status: "active" | "disabled" | "stale"; validUntil?: number | null };
export type MemoryScopeFilter = "all" | ManagedMemory["scope"];
export type MemorySourceFilter = "all" | NonNullable<ManagedMemory["source"]> | "unknown";
export type MemoryCategoryFilter = "all" | MemoryCategory;
export type MemoryOwners = { projects?: ReadonlyMap<string, string>; bots?: ReadonlyMap<string, string> };

export type ReplacementTarget = Pick<ManagedMemory, "id" | "updatedAt">;
export function validReplacementTarget(value: ReplacementTarget): boolean {
  return Boolean(value && typeof value.id === "string" && value.id.length && value.id.length <= 128 &&
    value.id === value.id.trim() && Number.isSafeInteger(value.updatedAt) && value.updatedAt > 0);
}

export function replacementOptions(memories: readonly ManagedMemory[], projectPath: string, conflicts: readonly ReplacementTarget[] = []) {
  return memories.filter(row => row.scope === "project" && row.projectPath === projectPath && row.botId === null
    && (!row.state || row.state === "active") && (row.validUntil == null || row.validUntil > Date.now())
    && row.pinned === false && row.provenance?.supersededAt == null && !row.provenance?.supersededBy && validReplacementTarget(row)
    // A stale conflict reference may not reappear as an ordinary selectable row.
    && !conflicts.some(ref => ref.id === row.id && ref.updatedAt !== row.updatedAt))
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

export function activeConflict(memory: ManagedMemory) {
  if (memory.scope !== "project" || !memory.projectPath || memory.botId !== null) return;
  return projectEvidence(memory.provenance)?.conflict;
}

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
  { query, scope, source, pinned, category }: {
    query: string;
    scope: MemoryScopeFilter;
    source: MemorySourceFilter;
    pinned: boolean;
    category?: MemoryCategoryFilter;
  },
  owners: MemoryOwners
) {
  const normalize = (text: string) => text.normalize("NFKC").toLocaleLowerCase();
  const terms = normalize(query.trim()).split(/\s+/).filter(Boolean);
  return memories.filter(memory => {
    if (scope !== "all" && scope !== memory.scope) return false;
    if (source !== "all" && source !== memorySource(memory)) return false;
    if (category && category !== "all" && (memory.category ?? "general") !== category) return false;
    if (pinned && memory.pinned !== true) return false;
    if (!terms.length) return true;
    const provenance = memory.scope === "project" ? projectEvidence(memory.provenance) : undefined;
    const haystack = normalize([memory.id, memory.content, memoryOwner(memory, owners), memory.projectPath, memory.botId,
      memory.sourceTaskId, memory.sourceSessionId, provenance?.historicalCheck, provenance?.supersededBy, provenance?.conflict?.topic,
      ...(provenance?.sources ?? []).flatMap(ref => [ref.id, ref.verifiedRevision])].filter(Boolean).join(" "));
    return terms.every(term => haystack.includes(term));
  }).sort((a, b) => Number(!!a.provenance?.supersededAt) - Number(!!b.provenance?.supersededAt)
    || Number(b.pinned === true) - Number(a.pinned === true)
    || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}
