import path from "node:path";
import { MAX_PROJECT_MEMORY_RULES, isExplicitProjectMemoryRule, searchableMemory } from "./search.js";
import type { MemoryContextCandidate, MemoryContextVisibility } from "./types.js";
import { authorizedScope, rankMemoryContext } from "./ranking.js";

export interface MemoryReader {
  enabled(): boolean;
  candidates(projectPath: string | undefined, botId: string | undefined,
    options: MemoryContextVisibility & { query?: string }): readonly MemoryContextCandidate[];
}

export function selectMemory(reader: MemoryReader, projectPath?: string, botId?: string, query?: string,
  visibility?: MemoryContextVisibility, budget: "route" | "legacy" = "legacy") {
  const empty = { global: [], project: [], bot: [] } as ReturnType<typeof rankMemoryContext>;
  if (!reader.enabled()) return { optional: empty, required: [] };
  const resolved = projectPath ? path.resolve(projectPath) : undefined;
  const scopedBotId = visibility?.projectOnly ? undefined : botId;
  if (visibility?.projectOnly && !resolved) return { optional: empty, required: [] };
  const options = { projectPath: resolved, botId: scopedBotId, query, projectOnly: visibility?.projectOnly, routeBudget: budget === "route" };
  const rows = reader.candidates(resolved, scopedBotId, { projectOnly: visibility?.projectOnly, query });
  const required = rows.filter(row => row.provenance?.supersededAt === undefined && !row.provenance?.historicalCheck
    && row.provenance?.conflict?.state !== "unresolved" && row.scope === "project" && row.pinned && row.source === "manual"
    && authorizedScope(row, options) && searchableMemory(row.content.trim()) && isExplicitProjectMemoryRule(row.content));
  const rules = new Set(required.map(row => row.id));
  if (required.length > MAX_PROJECT_MEMORY_RULES) {
    throw new Error(`此项目的显式置顶规则超过 ${MAX_PROJECT_MEMORY_RULES} 条。请合并或取消多余规则的置顶后重新发送；未省略任何规则。`);
  }
  return { optional: rankMemoryContext(rows.filter(row => !rules.has(row.id)), options), required };
}
