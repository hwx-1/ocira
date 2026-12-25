import { renderMemoryBlocks, type MemoryBlock } from "../context/memory-block.js";
import { memoryBlock, formatProjectRules } from "./format.js";
import type { selectMemory } from "./selection.js";

export function memorySources(selection: ReturnType<typeof selectMemory>) {
  const { optional, required } = selection;
  const sources: Array<{ kind: "memory"; text: string; block?: MemoryBlock } | { kind: "project-policy"; text: string }> = [];
  if (required.length) sources.push({ kind: "project-policy", text: formatProjectRules(required) });
  // Keep scopes independent for route-time pruning. Prefer the more specific
  // project and Bot context if the model cannot afford all three sections.
  for (const scope of ["project", "bot", "global"] as const) {
    const includeNotice = scope === "project" && optional.projectConflict;
    if (optional[scope].length || includeNotice) {
      const block = memoryBlock(optional, scope);
      // A single record is already indivisible. Keep the legacy source shape
      // unless the route actually has a smaller subset to choose from.
      const splittable = block.records.length + Number(Boolean(block.notice)) > 1;
      sources.push({ kind: "memory", text: renderMemoryBlocks([block]), ...(splittable && { block }) });
    }
  }
  return sources;
}
