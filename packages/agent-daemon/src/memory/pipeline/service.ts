import path from "node:path";
import type { MemoryCategory } from "@myagent/protocol-sdk";
import type { MemoryStore } from "../storage/store.js";
import type { MemoryRow } from "../storage/records.js";
import type { Scope } from "../types.js";
import { selectMemory, type MemoryReader } from "../selection.js";
import {
  extractTurnMemories,
  inferCategory,
  sanitizeExtractedMemory,
  type ExtractedScopeHint,
  type StructuredExtractionRunner
} from "./extractor.js";
import { consolidateMemories, type ConsolidationReport } from "./consolidator.js";
import {
  searchAuthorizedMemories,
  type ActiveMemorySearchHit,
  type BotTopicSnippet,
  type MemoryRecallTracking
} from "./recall.js";
import { searchTerms } from "../../rag/lexical.js";

export interface MemoryPipelineDeps {
  store: MemoryStore;
  isMemoryEnabled: () => boolean;
  isRegisteredProject: (resolvedPath: string) => boolean;
  isEnabledBot: (botId: string) => boolean;
  readBotTopics?: (botId: string, query: string) => readonly BotTopicSnippet[];
  generateStructured?: StructuredExtractionRunner;
  onUpdated?: () => void;
}

export interface AutoCaptureTurnInput {
  threadKind: "chat" | "task";
  threadId: string;
  turnId: string;
  userMessage: string;
  assistantReply?: string;
  projectPath?: string;
  botId?: string;
  useModel?: boolean;
  canSave: () => boolean;
}

export interface AgentSaveMemoryInput {
  content: string;
  category?: MemoryCategory;
  scope?: ExtractedScopeHint;
  importance?: number;
  projectPath?: string;
  botId?: string;
  tracking: MemoryRecallTracking;
  canSave: () => boolean;
}

export interface AgentForgetMemoryInput {
  memoryId?: string;
  query?: string;
  projectPath?: string;
  botId?: string;
  projectOnly?: boolean;
  tracking: MemoryRecallTracking;
  canSave: () => boolean;
}

export interface AgentForgetResult {
  forgotten: Array<{ id: string; scope: Scope; action: "deleted" | "disabled" }>;
  skippedPinned: number;
}

/** Unified end-to-end memory pipeline facade orchestrating automated capture,
 * semantic/heuristic extraction, same-scope consolidation, active search/save/
 * forget tools, and confirmed usage auditing. */
export class MemoryPipelineService {
  private readonly queues = new Map<string, Promise<void>>();
  private activeCount = 0;

  constructor(private readonly deps: MemoryPipelineDeps) {}

  private reader(): MemoryReader {
    return {
      enabled: () => this.deps.isMemoryEnabled(),
      candidates: (...args) => this.deps.store.memoryContextCandidates(...args)
    };
  }

  pendingCount(): number {
    return this.activeCount;
  }

  async flush(threadKey?: string): Promise<void> {
    if (threadKey) {
      await this.queues.get(threadKey);
      return;
    }
    await Promise.allSettled([...this.queues.values()]);
  }

  /** Serialize background auto-extraction per thread so consecutive turns never
   * race or duplicate memories, and never block the user's primary reply. */
  scheduleAutoCapture(input: AutoCaptureTurnInput): Promise<ConsolidationReport> {
    const empty: ConsolidationReport = { added: [], updated: [], reinforced: [], skipped: 0 };
    if (!input.canSave() || !input.userMessage.trim()) return Promise.resolve(empty);

    const key = `${input.threadKind}:${input.threadId}`;
    const prior = this.queues.get(key) ?? Promise.resolve();
    this.activeCount++;

    const job = prior.catch(() => undefined).then(() => this.runAutoCapture(input));
    const tail = job.then(() => undefined, () => undefined).finally(() => {
      this.activeCount = Math.max(0, this.activeCount - 1);
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    this.queues.set(key, tail);
    return job;
  }

  private async runAutoCapture(input: AutoCaptureTurnInput): Promise<ConsolidationReport> {
    const empty: ConsolidationReport = { added: [], updated: [], reinforced: [], skipped: 0 };
    try {
      if (!input.canSave()) return empty;

      const resolvedProject = input.projectPath && path.isAbsolute(input.projectPath)
        ? path.resolve(input.projectPath)
        : undefined;
      const existingRows = this.deps.store.memoryContextCandidates(
        resolvedProject,
        input.botId,
        { query: input.userMessage }
      );
      const existingSnippets = existingRows.slice(0, 12).map(row => row.content);

      const extracted = await extractTurnMemories({
        kind: input.threadKind,
        threadId: input.threadId,
        turnId: input.turnId,
        userMessage: input.userMessage,
        assistantReply: input.assistantReply,
        projectPath: resolvedProject,
        botId: input.botId,
        existingSnippets,
        useModel: input.useModel,
        generateStructured: this.deps.generateStructured
      });
      if (!extracted.length || !input.canSave()) return empty;

      const report = consolidateMemories(this.deps.store, extracted, {
        threadKind: input.threadKind,
        threadId: input.threadId,
        turnId: input.turnId,
        projectPath: resolvedProject,
        botId: input.botId,
        origin: "auto",
        canSave: input.canSave,
        isRegisteredProject: this.deps.isRegisteredProject,
        isEnabledBot: this.deps.isEnabledBot
      });

      if (report.added.length > 0 || report.updated.length > 0) {
        this.deps.onUpdated?.();
      }
      return report;
    } catch {
      // Optional background memory extraction must never disrupt completed turns.
      return empty;
    }
  }

  /** Active scoped search for Agent tools (`memory_search`). */
  search(input: {
    query: string;
    projectPath?: string;
    botId?: string;
    projectOnly?: boolean;
    scope?: Scope;
    category?: MemoryCategory;
    limit?: number;
    tracking?: MemoryRecallTracking;
    canRead: () => boolean;
  }): { hits: ActiveMemorySearchHit[]; projectConflict: boolean } {
    if (!input.canRead() || !this.deps.isMemoryEnabled()) {
      return { hits: [], projectConflict: false };
    }
    return searchAuthorizedMemories(
      this.reader(),
      entries => { this.deps.store.recordUsage(entries); },
      {
        query: input.query,
        projectPath: input.projectPath,
        botId: input.botId,
        projectOnly: input.projectOnly,
        scope: input.scope,
        category: input.category,
        limit: input.limit,
        tracking: input.tracking,
        readBotTopics: this.deps.readBotTopics
      }
    );
  }

  /** Active scoped save/consolidation for Agent tools (`memory_save`). */
  save(input: AgentSaveMemoryInput): { saved?: MemoryRow; status: "added" | "updated" | "reinforced" | "rejected"; reason?: string } {
    if (!input.canSave() || !this.deps.isMemoryEnabled()) {
      return { status: "rejected", reason: "当前会话未开启长期记忆写入权限" };
    }
    const clean = sanitizeExtractedMemory({
      content: input.content,
      category: input.category ?? inferCategory(input.content),
      scopeHint: input.scope ?? "auto",
      importance: input.importance ?? 0.75,
      reason: "agent_memory_save"
    });
    if (!clean) {
      return { status: "rejected", reason: "内容为空、过长、属于临时信息或包含敏感/越权内容，未保存" };
    }

    const report = consolidateMemories(this.deps.store, [clean], {
      threadKind: input.tracking.threadKind,
      threadId: input.tracking.threadId,
      turnId: input.tracking.turnId ?? String(Date.now()),
      projectPath: input.projectPath,
      botId: input.botId,
      origin: "tool",
      canSave: input.canSave,
      isRegisteredProject: this.deps.isRegisteredProject,
      isEnabledBot: this.deps.isEnabledBot
    });

    if (report.added.length > 0) {
      this.deps.onUpdated?.();
      return { saved: report.added[0], status: "added" };
    }
    if (report.updated.length > 0) {
      this.deps.onUpdated?.();
      return { saved: report.updated[0], status: "updated" };
    }
    if (report.reinforced.length > 0) {
      const existing = this.deps.store.getMemory(report.reinforced[0]);
      return { saved: existing, status: "reinforced" };
    }
    return { status: "rejected", reason: "无法匹配授权作用域或已被用户删除屏蔽" };
  }

  /** Active scoped forget/disable for Agent tools (`memory_forget`). */
  forget(input: AgentForgetMemoryInput): AgentForgetResult {
    const result: AgentForgetResult = { forgotten: [], skippedPinned: 0 };
    if (!input.canSave() || !this.deps.isMemoryEnabled()) return result;

    const resolvedProject = input.projectPath && path.isAbsolute(input.projectPath)
      ? path.resolve(input.projectPath) : undefined;
    const scopedBotId = input.projectOnly ? undefined : input.botId;

    const authorizedRow = (row: MemoryRow | undefined): row is MemoryRow => {
      if (!row || (row.state && row.state !== "active") || row.provenance?.supersededAt !== undefined) return false;
      if (input.projectOnly && row.scope !== "project") return false;
      if (row.scope === "global") return row.projectPath === null && row.botId === null;
      if (row.scope === "project") return Boolean(resolvedProject) && row.projectPath === resolvedProject && row.botId === null;
      if (row.scope === "bot") return Boolean(scopedBotId) && row.botId === scopedBotId && row.projectPath === null;
      return false;
    };

    const targets: MemoryRow[] = [];
    if (input.memoryId) {
      const exact = this.deps.store.getMemory(input.memoryId);
      if (authorizedRow(exact)) targets.push(exact);
    } else if (input.query?.trim()) {
      const q = input.query.trim();
      const qTerms = searchTerms(q).words;
      const { optional } = selectMemory(this.reader(), resolvedProject, scopedBotId, q, { projectOnly: input.projectOnly }, "route");
      const all = [...optional.project, ...optional.bot, ...optional.global];
      for (const cand of all) {
        const cTerms = searchTerms(cand.content).words;
        let overlap = 0;
        for (const w of qTerms) if (cTerms.has(w)) overlap++;
        const ratio = qTerms.size > 0 ? overlap / qTerms.size : 0;
        if (ratio >= 0.5 || (cand.similarity !== undefined && !cand.semanticSuppressed && cand.similarity >= 0.72)) {
          const row = this.deps.store.getMemory(cand.id);
          if (authorizedRow(row)) targets.push(row);
        }
        if (targets.length >= 3) break;
      }
    }

    for (const row of targets) {
      if (!input.canSave()) break;
      // Never delete user-pinned rules via fuzzy query; require explicit ID.
      if (row.pinned && !input.memoryId) {
        result.skippedPinned++;
        continue;
      }
      // Automatic memories are deleted (with tombstone guard); manual memories are disabled so user can still recover.
      if (row.source === "automatic") {
        if (this.deps.store.deleteMemory(row.id)) {
          result.forgotten.push({ id: row.id, scope: row.scope, action: "deleted" });
          this.deps.store.recordUsage([{
            memoryId: row.id,
            memoryRevision: row.updatedAt,
            threadKind: input.tracking.threadKind,
            threadId: input.tracking.threadId,
            turnId: input.tracking.turnId,
            action: "tool_forgotten",
            scope: row.scope,
            category: row.category ?? "general",
            reason: "agent_memory_forget_deleted"
          }]);
        }
      } else {
        if (this.deps.store.updateMemory(row.id, { state: "disabled" })) {
          result.forgotten.push({ id: row.id, scope: row.scope, action: "disabled" });
          this.deps.store.recordUsage([{
            memoryId: row.id,
            memoryRevision: row.updatedAt,
            threadKind: input.tracking.threadKind,
            threadId: input.tracking.threadId,
            turnId: input.tracking.turnId,
            action: "tool_forgotten",
            scope: row.scope,
            category: row.category ?? "general",
            reason: "agent_memory_forget_disabled"
          }]);
        }
      }
    }

    if (result.forgotten.length > 0) {
      this.deps.onUpdated?.();
    }
    return result;
  }
}
