import path from "node:path";
import type { MemoryCategory } from "@myagent/protocol-sdk";
import type { MemoryBlockRecordMeta } from "../../context/memory-block.js";
import type { MemoryInjectedCallback } from "../sources.js";
import { selectMemory, type MemoryReader } from "../selection.js";
import type { MemoryContextCandidate, MemoryContextVisibility, Scope } from "../types.js";
import type { RecordUsageInput } from "../storage/usage.js";
import { SCOPES } from "../types.js";

export interface MemoryRecallTracking {
  threadKind: "chat" | "task";
  threadId: string;
  turnId?: string;
}

export interface BotTopicSnippet {
  topic: string;
  title: string;
  summary: string;
  excerpt?: string;
}

export interface ActiveMemorySearchHit {
  id: string;
  sourceKind: "structured" | "bot_file";
  scope: Scope;
  category: MemoryCategory;
  content: string;
  pinned?: boolean;
  updatedAt?: number;
  topic?: string;
}

export interface ActiveMemorySearchInput {
  query: string;
  projectPath?: string;
  botId?: string;
  projectOnly?: boolean;
  scope?: Scope;
  category?: MemoryCategory;
  limit?: number;
  tracking?: MemoryRecallTracking;
  readBotTopics?: (botId: string, query: string) => readonly BotTopicSnippet[];
}

/** Build a per-turn deduplicating callback that logs ONLY records actually
 * admitted into the model system prompt after revalidation & budget fitting. */
export function createInjectionRecorder(
  tracking: MemoryRecallTracking | undefined,
  recordUsage: (entries: readonly RecordUsageInput[]) => void
): MemoryInjectedCallback | undefined {
  if (!tracking) return undefined;
  const seen = new Set<string>();
  return (admitted: readonly MemoryBlockRecordMeta[]) => {
    const fresh: RecordUsageInput[] = [];
    for (const item of admitted) {
      const key = `${item.id}:${item.revision}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push({
        memoryId: item.id,
        memoryRevision: item.revision,
        threadKind: tracking.threadKind,
        threadId: tracking.threadId,
        turnId: tracking.turnId,
        action: "recalled",
        scope: item.scope,
        category: item.category,
        reason: "prompt_injected"
      });
    }
    if (fresh.length) {
      try { recordUsage(fresh); } catch { /* usage telemetry never interrupts inference */ }
    }
  };
}

/** Unified active search across authorized structured memories and (when in a
 * private Bot turn) the Bot's Markdown topic files. Records `tool_read` usage. */
export function searchAuthorizedMemories(
  reader: MemoryReader,
  recordUsage: (entries: readonly RecordUsageInput[]) => void,
  input: ActiveMemorySearchInput
): { hits: ActiveMemorySearchHit[]; projectConflict: boolean } {
  const limit = Math.max(1, Math.min(20, input.limit ?? 8));
  const query = input.query.trim();
  const visibility: MemoryContextVisibility = { projectOnly: input.projectOnly };
  const resolvedProject = input.projectPath ? path.resolve(input.projectPath) : undefined;
  const scopedBotId = input.projectOnly ? undefined : input.botId;

  const { optional, required } = selectMemory(reader, resolvedProject, scopedBotId, query, visibility, "route");
  const structuredCandidates: MemoryContextCandidate[] = [
    ...required,
    ...SCOPES.flatMap(scope => optional[scope])
  ];

  const deduped = new Map<string, MemoryContextCandidate>();
  for (const row of structuredCandidates) {
    if (input.scope && row.scope !== input.scope) continue;
    if (input.category && (row.category ?? "general") !== input.category) continue;
    if (!deduped.has(row.id)) deduped.set(row.id, row);
  }

  const hits: ActiveMemorySearchHit[] = [];
  const usageRows: RecordUsageInput[] = [];
  for (const row of deduped.values()) {
    if (hits.length >= limit) break;
    hits.push({
      id: row.id,
      sourceKind: "structured",
      scope: row.scope,
      category: row.category ?? "general",
      content: row.content,
      pinned: row.pinned,
      updatedAt: row.updatedAt
    });
    if (input.tracking) {
      usageRows.push({
        memoryId: row.id,
        memoryRevision: row.updatedAt,
        threadKind: input.tracking.threadKind,
        threadId: input.tracking.threadId,
        turnId: input.tracking.turnId,
        action: "tool_read",
        scope: row.scope,
        category: row.category ?? "general",
        reason: "agent_memory_search"
      });
    }
  }

  if (hits.length < limit && scopedBotId && (!input.scope || input.scope === "bot") && input.readBotTopics && query) {
    try {
      const topics = input.readBotTopics(scopedBotId, query);
      for (const item of topics) {
        if (hits.length >= limit) break;
        const body = [item.title, item.excerpt || item.summary].filter(Boolean).join(" — ").trim();
        if (!body) continue;
        hits.push({
          id: `bot_topic:${item.topic}`,
          sourceKind: "bot_file",
          scope: "bot",
          category: "fact",
          topic: item.topic,
          content: body
        });
      }
    } catch { /* unreadable Bot files never fail structured memory search */ }
  }

  if (usageRows.length) {
    try { recordUsage(usageRows); } catch { /* usage telemetry never interrupts tools */ }
  }

  return { hits, projectConflict: Boolean(optional.projectConflict) };
}
