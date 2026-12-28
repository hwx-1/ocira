import { MEMORY_SINGLE_VALUE_TOPICS, MEMORY_SUMMARY_CHECKS, MEMORY_SUMMARY_CHOICES, MEMORY_SUMMARY_INCIDENTS,
  type MemorySummarySource, type ProjectMemoryProvenance } from "@myagent/protocol-sdk";

const positiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const validTime = (value: unknown): value is number => positiveInt(value) && value <= 8.64e15;
const validMemoryId = (value: unknown): value is string => typeof value === "string" && /^mem_[a-z0-9_-]{1,124}$/iu.test(value);

/** An invalid conflict list must not silently become a conflict-free proposal.
 * These opaque references are for matching only, never for display or RPCs. */
export function memoryConflictRefs(value: unknown) {
  const refs: { id: string; updatedAt: number }[] = [];
  if (value === undefined) return refs;
  if (!Array.isArray(value) || value.length > 4) return null;
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const { id, updatedAt } = raw;
    if (!validMemoryId(id) || !positiveInt(updatedAt) || refs.some(ref => ref.id === id)) return null;
    refs.push({ id, updatedAt });
  }
  return refs;
}

/** Do not turn untrusted source fields into UI text, HTML, URLs or commands.
 * In particular a workspace digest is NOT a Git revision. */
export function memorySources(value: unknown): MemorySummarySource[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) return [];
  const refs: MemorySummarySource[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const { kind, id, turn, completedAt, verifiedRevision } = raw;
    if ((kind !== "chat" && kind !== "task") || typeof id !== "string" || id.length > 160 ||
        !(kind === "chat" ? /^cs_[a-z0-9_-]+$/iu : /^task_[a-z0-9_-]+$/iu).test(id) ||
        !positiveInt(turn) || !validTime(completedAt) || refs.some(ref => ref.id === id)) return [];
    const verified = kind === "task" && typeof verifiedRevision === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(verifiedRevision);
    refs.push({ kind, id, turn, completedAt, ...(verified && { verifiedRevision }) });
  }
  return refs;
}

/** Project-only, presentation-safe owner metadata. No provenance is returned by older engines. */
export function projectEvidence(value: ProjectMemoryProvenance | undefined): ProjectMemoryProvenance | undefined {
  if (!value || typeof value !== "object") return;
  const sources = memorySources(value.sources);
  const { historicalCheck, supersededAt, supersededBy, edited, conflict } = value;
  const result: ProjectMemoryProvenance = {};
  if (sources.length) result.sources = sources;
  if (typeof historicalCheck === "string" && Object.hasOwn(MEMORY_SUMMARY_CHECKS, historicalCheck)) {
    result.historicalCheck = historicalCheck;
  }
  if (validTime(supersededAt)) {
    result.supersededAt = supersededAt;
    result.supersededBy = validMemoryId(supersededBy) ? supersededBy : null;
  }
  if (edited === true) result.edited = true;
  // Edits detach an old insight, but a new explicit default can still
  // conflict in its own right. Never display an arbitrary wire label.
  if (supersededAt == null && !supersededBy && conflict?.state === "unresolved" &&
      typeof conflict.topic === "string" && (MEMORY_SINGLE_VALUE_TOPICS.includes(conflict.topic) ||
        !edited && (Object.hasOwn(MEMORY_SUMMARY_CHOICES, conflict.topic) ||
          MEMORY_SUMMARY_INCIDENTS.some(item => item.topic === conflict.topic)))) {
    result.conflict = { topic: conflict.topic, state: "unresolved" };
  }
  return Object.keys(result).length ? result : undefined;
}
