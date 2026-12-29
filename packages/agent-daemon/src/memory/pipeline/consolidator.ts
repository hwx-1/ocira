import os from "node:os";
import path from "node:path";
import type { MemoryCategory, MemoryUsageAction } from "@myagent/protocol-sdk";
import type { MemoryStore } from "../storage/store.js";
import type { MemoryRow, MemoryScopeInput } from "../storage/records.js";
import type { ExtractedMemoryItem } from "./extractor.js";
import { searchTerms } from "../../rag/lexical.js";
import { sensitiveMemoryReason } from "../privacy.js";

export interface ConsolidationContext {
  threadKind: "chat" | "task";
  threadId: string;
  turnId: string;
  projectPath?: string;
  botId?: string;
  /** Distinguish background auto-pipeline vs active agent tool writes. */
  origin: "auto" | "tool";
  /** Checked immediately before any DB mutation so mid-flight revocations take effect. */
  canSave: () => boolean;
  /** Validate registered project existence in the live database. */
  isRegisteredProject: (resolvedPath: string) => boolean;
  /** Validate enabled Bot existence in the live database. */
  isEnabledBot: (botId: string) => boolean;
}

export interface ConsolidationReport {
  added: MemoryRow[];
  updated: MemoryRow[];
  reinforced: string[];
  skipped: number;
}

function lexicalSimilarity(a: string, b: string): number {
  const termsA = searchTerms(a).words;
  const termsB = searchTerms(b).words;
  if (!termsA.size || !termsB.size) return 0;
  let overlap = 0;
  for (const w of termsA) if (termsB.has(w)) overlap++;
  const union = termsA.size + termsB.size - overlap;
  const jaccard = union > 0 ? overlap / union : 0;
  const containment = overlap / Math.min(termsA.size, termsB.size);
  return Math.max(jaccard, containment * 0.85);
}

function validRegisteredProject(input: string | undefined, isRegistered: (p: string) => boolean): string | undefined {
  if (!input || !path.isAbsolute(input)) return undefined;
  const resolved = path.resolve(input);
  if (resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir())) return undefined;
  return isRegistered(resolved) ? resolved : undefined;
}

function resolveTargetScope(
  item: ExtractedMemoryItem,
  ctx: ConsolidationContext
): (MemoryScopeInput & { scope: "global" | "project" | "bot" }) | undefined {
  const registeredProject = validRegisteredProject(ctx.projectPath, ctx.isRegisteredProject);
  const botActive = ctx.botId ? ctx.isEnabledBot(ctx.botId) : false;

  if (ctx.botId) {
    if (!botActive) return undefined;
    if (item.scopeHint === "project" && registeredProject) {
      return { scope: "project", projectPath: registeredProject, botId: null };
    }
    if (item.scopeHint === "global" && (item.category === "preference" || ctx.origin === "tool")) {
      return { scope: "global", projectPath: null, botId: null };
    }
    return { scope: "bot", projectPath: null, botId: ctx.botId };
  }

  if (item.scopeHint === "global") {
    // Allow global preference/profile facts, or global facts in an unscoped chat.
    if (!registeredProject || item.category === "preference" || item.reason === "explicit_directive" || item.reason === "explicit_remember") {
      return { scope: "global", projectPath: null, botId: null };
    }
    return { scope: "project", projectPath: registeredProject, botId: null };
  }

  if (registeredProject) {
    return { scope: "project", projectPath: registeredProject, botId: null };
  }

  // Unscoped chat (no project, no bot): never silently promote a plain
  // "记住：..." directive without explicit global intent. Explicit agent tool
  // saves (and explicit global scopeHints handled above) may target global.
  if (!ctx.projectPath && ctx.origin === "tool") {
    return { scope: "global", projectPath: null, botId: null };
  }
  return undefined;
}

/** Consolidate extracted memories against existing records in the exact same
 * authorized scope: ADD new facts, UPDATE/refine existing unpinned automatic
 * records, REINFORCE corroborated entries, and SKIP tombstoned or duplicate items. */
export function consolidateMemories(
  store: MemoryStore,
  items: readonly ExtractedMemoryItem[],
  ctx: ConsolidationContext
): ConsolidationReport {
  const report: ConsolidationReport = { added: [], updated: [], reinforced: [], skipped: 0 };
  if (!items.length || !ctx.canSave()) return report;

  const sourceTaskId = ctx.threadKind === "task" ? ctx.threadId : null;
  const sourceSessionId = ctx.threadKind === "chat" ? ctx.threadId : null;
  const addAction: MemoryUsageAction = ctx.origin === "tool" ? "tool_saved" : "auto_saved";
  const updateAction: MemoryUsageAction = ctx.origin === "tool" ? "tool_saved" : "auto_updated";

  for (let idx = 0; idx < items.length; idx++) {
    if (!ctx.canSave()) break;
    const item = items[idx];
    if (!item.content.trim() || sensitiveMemoryReason(item.content)) {
      report.skipped++;
      continue;
    }
    const target = resolveTargetScope(item, ctx);
    if (!target) {
      report.skipped++;
      continue;
    }

    // 1. Exact duplicate check in the same scope -> reinforce without duplicating.
    const exact = store.duplicate({ ...target, content: item.content });
    if (exact) {
      store.reinforceMemory(exact.id, 0.05);
      report.reinforced.push(exact.id);
      continue;
    }

    // 2. Semantic / lexical neighbor search inside the exact same scope for consolidation.
    const candidates = store.memoryContextCandidates(
      target.projectPath ?? undefined,
      target.botId ?? undefined,
      { projectOnly: target.scope === "project", query: item.content }
    ).filter(row =>
      row.scope === target.scope
      && row.projectPath === (target.projectPath ?? null)
      && row.botId === (target.botId ?? null)
      && row.provenance?.supersededAt === undefined
      && (!row.state || row.state === "active")
    );

    let bestMatch: { row: (typeof candidates)[number]; score: number } | undefined;
    for (const candidate of candidates) {
      const lex = lexicalSimilarity(item.content, candidate.content);
      const sem = "semanticSuppressed" in candidate && candidate.semanticSuppressed ? 0 : (candidate.similarity ?? 0);
      const score = Math.max(lex, sem);
      if (score >= 0.72 && (!bestMatch || score > bestMatch.score)) {
        bestMatch = { row: candidate, score };
      }
    }

    if (bestMatch) {
      const existing = bestMatch.row;
      // Never auto-overwrite user-pinned or manual memories; corroborate them instead.
      if (existing.pinned || existing.source === "manual") {
        if (bestMatch.score >= 0.8) {
          store.reinforceMemory(existing.id, 0.05);
          report.reinforced.push(existing.id);
          continue;
        }
      } else {
        // Automatic memory with high similarity: refine if the new version is
        // more informative or updates the same category; otherwise reinforce.
        const shouldRefine = item.content.length > existing.content.length + 4
          || (bestMatch.score >= 0.78 && (existing.category ?? "general") === item.category && item.content !== existing.content);
        if (shouldRefine) {
          const updated = store.updateAutomaticMemory(existing.id, {
            content: item.content,
            category: item.category,
            importance: Math.max(existing.importance ?? 0.5, item.importance),
            sourceTaskId,
            sourceSessionId
          });
          if (updated) {
            report.updated.push(updated);
            store.recordUsage([{
              memoryId: updated.id,
              memoryRevision: updated.updatedAt,
              threadKind: ctx.threadKind,
              threadId: ctx.threadId,
              turnId: ctx.turnId,
              action: updateAction,
              scope: updated.scope,
              category: updated.category ?? item.category,
              reason: item.reason,
              score: bestMatch.score
            }]);
            continue;
          }
        }
        store.reinforceMemory(existing.id, 0.05);
        report.reinforced.push(existing.id);
        continue;
      }
    }

    // 3. ADD new structured automatic memory with operation-level idempotency & tombstone guards.
    const operationId = `${ctx.origin}:${ctx.threadKind}:${ctx.threadId}:${ctx.turnId}:${idx}`;
    const inserted = store.addStructuredAutomaticMemories({
      ...target,
      entries: [{ content: item.content, category: item.category, importance: item.importance }],
      sourceTaskId,
      sourceSessionId,
      operationId
    });
    if (inserted.length > 0) {
      const saved = inserted[0];
      report.added.push(saved);
      store.recordUsage([{
        memoryId: saved.id,
        memoryRevision: saved.updatedAt,
        threadKind: ctx.threadKind,
        threadId: ctx.threadId,
        turnId: ctx.turnId,
        action: addAction,
        scope: saved.scope,
        category: saved.category ?? item.category,
        reason: item.reason,
        score: item.importance
      }]);
    } else {
      report.skipped++;
    }
  }

  return report;
}
