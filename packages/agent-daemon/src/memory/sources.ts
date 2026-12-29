import type { ContextSource } from "../context/sources.js";
import { renderMemoryBlocks, type MemoryBlockRecordMeta } from "../context/memory-block.js";
import { memoryBlock, formatProjectRules } from "./format.js";
import type { selectMemory } from "./selection.js";
import type { MemoryContextCandidate } from "./types.js";
import { searchableMemory } from "./search.js";

type MemorySource = Extract<ContextSource, { kind: "memory" | "project-policy" }>;
type Snapshot = (ids: readonly string[]) => ReadonlyMap<string, MemoryContextCandidate> | undefined;
export type MemoryInjectedCallback = (admitted: readonly MemoryBlockRecordMeta[]) => void;

/** Keep row identifiers and revisions in closures only. A second gate can
 * remove records, never add to or replace a turn's original selection. */
function protect(rows: MemoryContextCandidate[], snapshot: Snapshot | undefined,
  render: (rows: MemoryContextCandidate[]) => MemorySource) {
  const source = render(rows);
  if (!snapshot) return source;
  let retained = rows;
  return { ...source, refresh: () => {
    try {
      const current = snapshot(retained.map(row => row.id));
      if (!current) { retained = []; return; }
      retained = retained.filter(before => {
        const live = current.get(before.id);
        return live && live.scope === before.scope && live.projectPath === before.projectPath && live.botId === before.botId
          && live.updatedAt === before.updatedAt && live.content.trim() === before.content.trim()
          && live.pinned === before.pinned && live.source === before.source
          && live.provenance?.supersededAt == null && !live.provenance?.conflict
          && live.provenance?.historicalCheck === before.provenance?.historicalCheck
          && live.provenance?.edited === before.provenance?.edited && searchableMemory(live.content.trim());
      });
      if (retained.length || !rows.length) return retained.length === rows.length ? source : render(retained);
    } catch {
      // A missing permission or storage failure cannot authorize stale prose.
      retained = [];
    }
    return undefined;
  } };
}

export function memorySources(
  selection: ReturnType<typeof selectMemory>,
  snapshot?: Snapshot,
  onInjected?: MemoryInjectedCallback
): MemorySource[] {
  const { optional, required } = selection;
  const sources: MemorySource[] = [];
  if (required.length) sources.push(protect(required, snapshot, rows => ({ kind: "project-policy", text: formatProjectRules(rows) })));
  for (const scope of ["project", "bot", "global"] as const) {
    if (optional[scope].length || (scope === "project" && optional.projectConflict)) {
      sources.push(protect(optional[scope], snapshot, rows => {
        const block = memoryBlock({ ...optional, [scope]: rows }, scope, onInjected);
        return { kind: "memory", text: renderMemoryBlocks([block]), block };
      }));
    }
  }
  return sources;
}
