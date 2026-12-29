import type Database from "better-sqlite3";
import {
  type ProjectMemoryProvenance,
  type MemoryCategory,
  type MemoryIndexStatus,
  type MemoryRebuildIndexResult,
  type MemorySummaryInsight,
  type MemoryUsageQuery,
  formatMemorySummaryInsight,
  isMemorySummaryInsight
} from "@myagent/protocol-sdk";
import {
  ACTIVE_MEMORY,
  MEMORY_FROM_IDS,
  MEMORY_SELECT,
  type MemoryRow,
  type StoredMemoryRow,
  type MemoryScopeInput,
  type MemoryIdentity,
  parseMemoryRow,
  memoryIdentity,
  memoryContextIdentities,
  memoryContent,
  memoryContentKey
} from "./records.js";
import { assertNoSecretInMemory, sensitiveMemoryReason } from "../privacy.js";
import { projectMemoryClaim, recordTextClaim } from "./project-claims.js";
import { deleteMemorySet, discardPendingCopies } from "./deletion.js";
import { accessibleSubject, canUseMemoryBot } from "./subject.js";
import { memoryIndexer, MEMORY_SEARCH_INDEX_VERSION, migrateSearchIndex } from "./indexer.js";
import { captureWriter, type CaptureEntry } from "./capture.js";
import { clearMemoryUsage, queryMemoryUsage, recordMemoryUsage, type RecordUsageInput } from "./usage.js";
import { memoryContextCandidates, basicMemoryCandidates } from "./candidates.js";
import type { EmbeddingModel } from "../../rag/vector.js";
import { localModel } from "../../rag/model.js";
import { MemoryWarmup } from "./warmup.js";
import { MemoryPolicyStore } from "./policy.js";
import { vectorTree } from "./vector-tree.js";
import { withBulkCache } from "./vectors.js";

export class MemoryStore {
  constructor(
    private readonly db: Database.Database,
    private readonly embeddings: () => EmbeddingModel | undefined = localModel,
    private readonly resolveOwner: () => string | undefined = () => "desktop",
    private readonly requirePolicy = false
  ) {
    if (requirePolicy) this.warmup = new MemoryWarmup(db, resolveOwner);
  }

  private readonly warmup?: MemoryWarmup;

  onWarmupChanged(listener: () => void) {
    if (this.warmup) this.warmup.onChange = listener;
  }

  stopWarmup() {
    this.warmup?.close();
  }

  currentOwner(): string {
    const owner = this.resolveOwner();
    if (!owner) throw new Error("无法确认当前记忆身份");
    return owner;
  }

  /** The live daemon always requires a policy. Standalone importers and
   * benchmarks supply an encoder directly and have no profile to inherit. */
  private useSemanticSearch() {
    try {
      const policy = new MemoryPolicyStore(this.db).current();
      return policy ? policy.memoryEnabled && policy.memorySemanticSearch : !this.requirePolicy;
    } catch { return false; }
  }

  private model() {
    if (!this.useSemanticSearch()) return;
    try { return this.embeddings(); } catch { return undefined; }
  }

  semanticStatus() {
    if (!this.useSemanticSearch()) return "off";
    if (!this.model()) return "unavailable";
    return this.warmup?.status(this.currentOwner()) ?? "local";
  }

  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE owner_id=? AND quarantined=0 AND ${accessibleSubject(this.db)}`)
      .get(this.currentOwner()) as { n: number }).n;
  }

  hasProjectContent(projectPath: string, content: string): boolean {
    const identity = memoryIdentity({ scope: "project", projectPath }, this.currentOwner());
    const key = memoryContentKey(content);
    return Boolean(this.db.prepare(`SELECT 1 FROM memories WHERE owner_id=? AND scope='project'
      AND project_path=? AND bot_id IS NULL AND content_key=?
      UNION ALL SELECT 1 FROM memory_tombstones WHERE scope='project' AND scope_id=? AND content_key=? LIMIT 1`)
      .get(identity.ownerId, identity.projectPath, key, identity.scopeId, key));
  }

  private assertMemorySubject(identity: MemoryIdentity): void {
    if (identity.botId !== null && !canUseMemoryBot(this.db, identity.botId, identity.ownerId)) {
      throw new Error("机器人级记忆必须指定存在的 botId");
    }
  }

  /** Second gate for a small request-local snapshot. The indexed lookup and
   * the original model ranking are never repeated on a continuation. */
  currentRows(ids: readonly string[]): ReadonlyMap<string, MemoryRow> {
    if (!ids.length) return new Map();
    const rows = this.db.prepare(`${MEMORY_FROM_IDS} WHERE owner_id=? AND ${accessibleSubject(this.db)} AND ${ACTIVE_MEMORY}`)
      .all(JSON.stringify(ids), this.currentOwner()) as StoredMemoryRow[];
    return new Map(rows.map(row => [row.id, parseMemoryRow(row)]));
  }

  public getMemory(id: string): MemoryRow | undefined {
    const row = this.db.prepare(`${MEMORY_SELECT} WHERE owner_id = ? AND quarantined=0 AND id = ? AND ${accessibleSubject(this.db)}`).get(this.currentOwner(), id) as StoredMemoryRow | undefined;
    return row && parseMemoryRow(row);
  }

  public duplicate(row: MemoryScopeInput & { content: string; validUntil?: number | null }, except?: string) {
    const { ownerId, scope, projectPath, botId } = memoryIdentity(row, this.currentOwner());
    const match = this.db.prepare(`${MEMORY_SELECT} WHERE owner_id=? AND scope=? AND project_path IS ? AND bot_id IS ?
      AND content_key=? AND valid_until IS ? AND id IS NOT ? AND ${ACTIVE_MEMORY} AND ${accessibleSubject(this.db)} ORDER BY created_at, id LIMIT 1`)
      .get(ownerId, scope, projectPath, botId, memoryContentKey(row.content), row.validUntil ?? null, except ?? null) as StoredMemoryRow | undefined;
    return match && parseMemoryRow(match);
  }

  public addMemory(row: MemoryScopeInput & {
    id: string;
    content: string;
    pinned?: boolean;
    validUntil?: number | null;
    category?: MemoryCategory;
    importance?: number;
  }): MemoryRow {
    const identity = memoryIdentity(row, this.currentOwner());
    const content = memoryContent(row.content);
    assertNoSecretInMemory(content);
    const category: MemoryCategory = row.category ?? "general";
    const importance = typeof row.importance === "number" && Number.isFinite(row.importance)
      ? Math.max(0, Math.min(1, Math.round(row.importance * 100) / 100))
      : 0.5;
    // Resolve cold model assets before acquiring the SQLite write lock.
    const index = memoryIndexer(this.db, this.model());
    const now = Date.now();
    return this.db.transaction(() => {
      this.assertMemorySubject(identity);
      this.db.prepare(`
        INSERT INTO memories (id, owner_id, scope, project_path, bot_id, content, content_key, pinned,
          category, importance, created_at, updated_at, valid_until)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, identity.ownerId, identity.scope, identity.projectPath, identity.botId, content, memoryContentKey(content),
        row.pinned === true ? 1 : 0, category, importance, now, now, row.validUntil ?? null);
      if (identity.projectPath) recordTextClaim(this.db, row.id, identity.projectPath, content);
      const saved = this.getMemory(row.id)!;
      index.single(saved, identity.ownerId);
      return saved;
    }).immediate();
  }

  private archivePredecessor(current: MemoryRow, replaces: { id: string; updatedAt: number }, owner: string) {
    const { id } = current;
    const prior = this.getMemory(replaces.id);
    if (!prior || prior.id === id || prior.scope !== "project" || prior.projectPath !== current.projectPath ||
        prior.botId !== null || prior.pinned || (prior.state && prior.state !== "active") || prior.updatedAt !== replaces.updatedAt || prior.provenance?.supersededAt !== undefined ||
        this.db.prepare("SELECT 1 FROM project_memory_provenance WHERE memory_id=? AND evidence_owner!=?").get(prior.id, owner)) {
      throw new Error("仅可替代同项目未置顶且仍生效的记忆，请刷新后重试");
    }
    this.db.prepare(`INSERT INTO project_memory_provenance(memory_id,superseded_at,superseded_by) VALUES (?,?,?)
      ON CONFLICT(memory_id) DO UPDATE SET superseded_at=excluded.superseded_at,superseded_by=excluded.superseded_by`)
      .run(prior.id, Date.now(), id);
    this.db.prepare("UPDATE memories SET updated_at=max(updated_at+1,?) WHERE id=?").run(Date.now(), prior.id);
    this.suppressMemoryCapture(prior);
    vectorTree(this.db).repair(memoryIdentity(prior, this.currentOwner()));
  }

  /** Called after recomputing the entire conflict set under the receipt's
   * writer lock. Only the opposing claims are retired. */
  keepProjectConclusion(winner: MemoryRow, alternatives: readonly { id: string; revision: number }[]) {
    if (!this.db.inTransaction || winner.scope !== "project" || !winner.projectPath || !winner.provenance?.conflict ||
        !alternatives.length) throw new Error("项目记忆冲突已更新，请重新核对");
    const owner = this.currentOwner();
    for (const row of alternatives) this.archivePredecessor(winner, { id: row.id, updatedAt: row.revision }, owner);
    this.db.prepare("UPDATE memories SET updated_at=max(updated_at+1,?) WHERE id=? AND owner_id=?")
      .run(Date.now(), winner.id, owner);
    const result = this.getMemory(winner.id);
    if (!result || result.provenance?.conflict || result.state && result.state !== "active") {
      throw new Error("记忆冲突或有效期已变化，请刷新后重试");
    }
    return result;
  }

  /** Atomic with approval: archive only a same-project active, unpinned record.
   * An archived record is still visible locally but never goes back into recall. */
  public attachProjectMemoryProvenance(id: string, owner: string, evidence: ProjectMemoryProvenance, replaces?: { id: string; updatedAt: number }, insight?: MemorySummaryInsight): MemoryRow {
    return this.db.transaction(() => {
      const current = this.getMemory(id);
      if (current?.scope !== "project" || !current.projectPath || current.pinned ||
          this.db.prepare("SELECT 1 FROM project_memory_provenance WHERE memory_id=?").get(id)) {
        throw new Error("该项目记忆不可附加审核来源");
      }
      if (replaces) this.archivePredecessor(current, replaces, owner);
      this.db.prepare("INSERT INTO project_memory_provenance(memory_id,evidence,evidence_owner) VALUES (?,?,?)").run(id, JSON.stringify(evidence), owner);
      const claim = evidence.edited === false && isMemorySummaryInsight(insight) &&
        current.content === formatMemorySummaryInsight(insight) ? projectMemoryClaim(insight) : undefined;
      if (claim) this.db.prepare(`INSERT INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET group_key=excluded.group_key,topic=excluded.topic,
          kind=excluded.kind,value=excluded.value,fact_key=excluded.fact_key`)
        .run(id, current.projectPath, claim.group, claim.topic, claim.kind, claim.value, claim.factKey);
      return this.getMemory(id)!;
    }).immediate();
  }

  /** Consume a synchronous source once, in bounded pages. Dedupe, operation
   * registration, originals and both indexes commit as one transaction. */
  public addAutomaticMemories(row: MemoryScopeInput & {
    contents: Iterable<string>;
    sourceTaskId?: string | null;
    sourceSessionId?: string | null;
    operationId?: string;
  }): number {
    const identity = memoryIdentity(row, this.currentOwner());
    if (typeof row.contents === "string") throw new TypeError("记忆批次必须是多条文本的集合");
    if (Array.isArray(row.contents) && !row.contents.length) return 0;
    const index = memoryIndexer(this.db, this.model());
    const capture = this.db.transaction(() => {
      const writer = captureWriter(this.db, identity, row, rows => {
        if (identity.projectPath) {
          for (const item of rows) recordTextClaim(this.db, item.id, identity.projectPath, item.content);
        }
        index.batch(identity, rows);
      });
      let started = false;
      for (const raw of row.contents) {
        if (!raw.trim() || sensitiveMemoryReason(raw)) continue;
        if (!started) {
          this.assertMemorySubject(identity);
          if (row.operationId) {
            const registered = this.db.prepare(`
              INSERT INTO memory_capture_operations (scope, scope_id, operation_id) VALUES (?, ?, ?)
              ON CONFLICT DO NOTHING
            `).run(identity.scope, identity.scopeId, row.operationId);
            if (!registered.changes) return 0;
          }
          started = true;
        }
        writer.add(memoryContent(raw));
      }
      const count = writer.finish();
      index.finish();
      return count;
    });
    return Array.isArray(row.contents) && row.contents.length < 4096
      ? capture.immediate() : withBulkCache(this.db, () => capture.immediate());
  }

  /** Consume structured extracted facts atomically and return newly inserted rows
   * so the automated pipeline can emit usage telemetry and consolidation logs. */
  public addStructuredAutomaticMemories(row: MemoryScopeInput & {
    entries: Iterable<CaptureEntry>;
    sourceTaskId?: string | null;
    sourceSessionId?: string | null;
    operationId?: string;
  }): MemoryRow[] {
    const identity = memoryIdentity(row, this.currentOwner());
    const list = Array.isArray(row.entries) ? row.entries : [...row.entries];
    if (!list.length) return [];
    const index = memoryIndexer(this.db, this.model());
    return this.db.transaction(() => {
      const writer = captureWriter(this.db, identity, row, rows => {
        if (identity.projectPath) {
          for (const item of rows) recordTextClaim(this.db, item.id, identity.projectPath, item.content);
        }
        index.batch(identity, rows);
      });
      let started = false;
      for (const entry of list) {
        if (!entry.content.trim() || sensitiveMemoryReason(entry.content)) continue;
        if (!started) {
          this.assertMemorySubject(identity);
          if (row.operationId) {
            const registered = this.db.prepare(`
              INSERT INTO memory_capture_operations (scope, scope_id, operation_id) VALUES (?, ?, ?)
              ON CONFLICT DO NOTHING
            `).run(identity.scope, identity.scopeId, row.operationId);
            if (!registered.changes) return [];
          }
          started = true;
        }
        writer.add({ ...entry, content: memoryContent(entry.content) });
      }
      writer.finish();
      index.finish();
      const ids = writer.insertedIds();
      if (!ids.length) return [];
      const rows = this.currentRows(ids);
      return ids.flatMap(id => {
        const found = rows.get(id);
        return found ? [found] : [];
      });
    }).immediate();
  }

  /** Automatically refine an existing unpinned automatic memory while keeping
   * user-curated manual/pinned records strictly immutable to background passes. */
  public updateAutomaticMemory(id: string, patch: {
    content: string;
    category?: MemoryCategory;
    importance?: number;
    sourceTaskId?: string | null;
    sourceSessionId?: string | null;
  }): MemoryRow | undefined {
    const content = memoryContent(patch.content);
    if (sensitiveMemoryReason(content)) return undefined;
    const owner = this.currentOwner();
    const index = memoryIndexer(this.db, this.model());
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before || before.source !== "automatic" || before.pinned
        || (before.state && before.state !== "active") || before.provenance?.supersededAt !== undefined) {
        return undefined;
      }
      const identity = memoryIdentity(before, owner);
      const key = memoryContentKey(content);
      const tombstoned = this.db.prepare("SELECT 1 FROM memory_tombstones WHERE scope=? AND scope_id=? AND content_key=? LIMIT 1")
        .get(identity.scope, identity.scopeId, key);
      if (tombstoned) return undefined;
      const duplicate = this.duplicate({ ...before, content }, before.id);
      if (duplicate) return undefined;
      const nextImportance = typeof patch.importance === "number" && Number.isFinite(patch.importance)
        ? Math.max(0, Math.min(1, Math.round(patch.importance * 100) / 100))
        : (before.importance ?? 0.5);
      const nextCategory = patch.category ?? before.category ?? "general";
      this.db.prepare(`
        UPDATE memories
        SET content = ?, content_key = ?, category = ?, importance = ?,
            source_task_id = COALESCE(?, source_task_id),
            source_session_id = COALESCE(?, source_session_id),
            updated_at = ?
        WHERE id = ? AND owner_id = ?
      `).run(
        content, key, nextCategory, nextImportance,
        patch.sourceTaskId ?? null, patch.sourceSessionId ?? null,
        Math.max(Date.now(), before.updatedAt + 1), id, owner
      );
      if (before.projectPath) {
        this.db.prepare("DELETE FROM project_memory_claims WHERE memory_id=?").run(id);
        recordTextClaim(this.db, id, before.projectPath, content);
      }
      const updated = this.getMemory(id);
      if (updated) index.single(updated, owner);
      index.finish();
      return updated;
    }).immediate();
  }

  /** Reinforce an existing active memory when corroborated by a new turn without
   * altering its optimistic revision token (`updated_at`). */
  public reinforceMemory(id: string, importanceBoost = 0.05): MemoryRow | undefined {
    const owner = this.resolveOwner();
    if (!owner) return undefined;
    const boost = Math.max(0, Math.min(0.25, importanceBoost));
    const now = Date.now();
    this.db.prepare(`
      UPDATE memories
      SET importance = MIN(1.0, ROUND(importance + ?, 2)),
          access_count = access_count + 1,
          last_accessed_at = max(COALESCE(last_accessed_at, 0), ?)
      WHERE id = ? AND owner_id = ? AND quarantined = 0 AND memory_state = 'active'
    `).run(boost, now, id, owner);
    return this.getMemory(id);
  }

  public recordUsage(entries: readonly RecordUsageInput[]): number {
    const owner = this.resolveOwner();
    if (!owner || !entries.length) return 0;
    return recordMemoryUsage(this.db, owner, entries);
  }

  public queryUsage(query: Omit<MemoryUsageQuery, "sessionId">) {
    return queryMemoryUsage(this.db, this.currentOwner(), query);
  }

  public clearUsage(target?: { threadKind?: "chat" | "task"; threadId?: string }) {
    return clearMemoryUsage(this.db, this.currentOwner(), target);
  }

  public indexStatus(): MemoryIndexStatus {
    const owner = this.currentOwner();
    const subject = accessibleSubject(this.db);
    const activeWhere = `memories.owner_id=? AND ${ACTIVE_MEMORY} AND ${subject}`;
    const totalActive = (this.db.prepare(`SELECT COUNT(*) AS n FROM memories WHERE ${activeWhere}`)
      .get(owner) as { n: number }).n;
    const lexicalIndexed = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM memories
      JOIN memory_search_rows s ON s.memory_id = memories.id
      WHERE ${activeWhere} AND s.version = ?
    `).get(owner, MEMORY_SEARCH_INDEX_VERSION) as { n: number }).n;
    const pendingLexical = (this.db.prepare(`
      SELECT COUNT(*) AS n FROM memory_index_pending q
      JOIN memories ON memories.id = q.memory_id
      WHERE ${activeWhere}
    `).get(owner) as { n: number }).n;
    const model = this.model();
    const semanticIndexed = model ? (this.db.prepare(`
      SELECT COUNT(*) AS n FROM memories
      JOIN memory_search_rows s ON s.memory_id = memories.id
      WHERE ${activeWhere} AND s.embedding IS NOT NULL AND s.embedding_model = ?
    `).get(owner, model.version) as { n: number }).n : 0;
    return {
      lexicalVersion: MEMORY_SEARCH_INDEX_VERSION,
      totalActive,
      lexicalIndexed,
      pendingLexical,
      semanticMode: this.semanticStatus() as MemoryIndexStatus["semanticMode"],
      semanticIndexed,
      modelVersion: model?.version ?? null
    };
  }

  public rebuildIndex(includeVectors = false): MemoryRebuildIndexResult {
    const owner = this.currentOwner();
    const subject = accessibleSubject(this.db);
    const activeWhere = `owner_id=? AND ${ACTIVE_MEMORY} AND ${subject}`;
    const partitions = this.db.transaction(() => {
      const ids = (this.db.prepare(`SELECT id FROM memories WHERE ${activeWhere}`).all(owner) as { id: string }[]).map(r => r.id);
      const scopes = this.db.prepare(`SELECT DISTINCT scope, project_path AS projectPath, bot_id AS botId
        FROM memories WHERE ${activeWhere}`).all(owner) as MemoryScopeInput[];
      if (ids.length) {
        const delRow = this.db.prepare("DELETE FROM memory_search_rows WHERE memory_id=?");
        const queue = this.db.prepare("INSERT OR IGNORE INTO memory_index_pending(memory_id) VALUES (?)");
        for (const id of ids) {
          delRow.run(id);
          queue.run(id);
        }
      }
      if (includeVectors) {
        for (const row of scopes) {
          try {
            const { scope, scopeId } = memoryIdentity(row, owner);
            this.db.prepare("DELETE FROM memory_vector_nodes WHERE scope=? AND owner=?").run(scope, scopeId);
            this.db.prepare("DELETE FROM memory_vector_state WHERE scope=? AND owner=?").run(scope, scopeId);
            this.db.prepare("DELETE FROM memory_vector_entries WHERE scope=? AND owner=?").run(scope, scopeId);
          } catch { /* skip malformed legacy row */ }
        }
      }
      return { count: ids.length, scopes };
    }).immediate();
    migrateSearchIndex(this.db, false);
    const model = includeVectors ? this.model() : undefined;
    let semanticQueued = false;
    if (model && partitions.count > 0) {
      // Trigger lazy warmup on active partitions without blocking the RPC.
      for (const row of partitions.scopes) {
        try {
          this.memoryContextCandidates(row.projectPath ?? undefined, row.botId ?? undefined, { query: "warmup" });
          semanticQueued = true;
        } catch { /* best-effort vector warmup */ }
      }
    }
    const status = this.indexStatus();
    return {
      rebuilt: true,
      lexicalIndexed: status.lexicalIndexed,
      semanticQueued
    };
  }

  /** Keep the previous call shape for existing integrations. */
  public updateMemory(id: string, patch: string | {
    content?: string;
    pinned?: boolean;
    state?: MemoryRow["state"];
    validUntil?: number | null;
    category?: MemoryCategory;
    importance?: number;
  }): boolean {
    const changes = typeof patch === "string" ? { content: patch } : patch;
    const content = changes.content === undefined ? undefined : memoryContent(changes.content);
    if (content !== undefined) assertNoSecretInMemory(content);
    const pin = changes.pinned === undefined ? undefined : (changes.pinned ? 1 : 0);
    const category = changes.category;
    const importance = changes.importance === undefined ? undefined
      : Math.max(0, Math.min(1, Math.round(changes.importance * 100) / 100));
    if (content === undefined && pin === undefined && changes.state === undefined
      && changes.validUntil === undefined && category === undefined && importance === undefined) return false;
    const index = memoryIndexer(this.db, this.model());
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before || before.provenance?.supersededAt !== undefined) return false;
      const validUntil = changes.validUntil === undefined ? before.validUntil ?? null : changes.validUntil;
      const state = changes.state ?? before.state ?? "active";
      if (changes.state === "active" && validUntil != null && validUntil <= Date.now()) {
        throw new Error("记忆已到期，复核后请更新或清除有效期");
      }
      if (content !== undefined && content !== before.content) {
        if (memoryContentKey(content) !== memoryContentKey(before.content)) this.suppressMemoryCapture(before);
        this.db.prepare("DELETE FROM project_memory_claims WHERE memory_id=?").run(id);
        if (before.provenance) this.db.prepare(`UPDATE project_memory_provenance SET evidence=json_set(evidence,'$.edited',json('true'))
          WHERE memory_id=? AND evidence IS NOT NULL`).run(id);
      }
      const indexAffected = content !== undefined || pin !== undefined || changes.state !== undefined || changes.validUntil !== undefined;
      const updated = indexAffected
        ? this.db.prepare(`
          UPDATE memories SET content = COALESCE(?, content), content_key = COALESCE(?, content_key),
            pinned = COALESCE(?, pinned), memory_state=?, valid_until=?,
            category = COALESCE(?, category), importance = COALESCE(?, importance),
            updated_at = ? WHERE id = ? AND owner_id = ?
        `).run(
          content ?? null,
          content === undefined ? null : memoryContentKey(content),
          pin ?? null,
          state,
          validUntil,
          category ?? null,
          importance ?? null,
          Math.max(Date.now(), before.updatedAt + 1),
          id,
          this.currentOwner()
        ).changes > 0
        : this.db.prepare(`
          UPDATE memories SET category = COALESCE(?, category), importance = COALESCE(?, importance),
            updated_at = ? WHERE id = ? AND owner_id = ?
        `).run(
          category ?? null,
          importance ?? null,
          Math.max(Date.now(), before.updatedAt + 1),
          id,
          this.currentOwner()
        ).changes > 0;
      if (updated && before.projectPath && content !== undefined && content !== before.content) {
        recordTextClaim(this.db, id, before.projectPath, content);
      }
      if (updated && indexAffected) index.single(this.getMemory(id)!, this.currentOwner());
      return updated;
    }).immediate();
  }

  private suppressMemoryCapture(row: MemoryRow): void {
    let identity: MemoryIdentity;
    try {
      identity = memoryIdentity(row, this.currentOwner());
    } catch {
      // Malformed legacy rows remain manageable, but have no valid automatic capture scope.
      return;
    }
    const key = memoryContentKey(row.content);
    discardPendingCopies(this.db, identity, key);
    this.db.prepare(`
      INSERT INTO memory_tombstones (scope, scope_id, content_key) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(identity.scope, identity.scopeId, key);
  }

  public deleteMemory(id: string): boolean {
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before) {
        // Quarantined originals must stay deletable by their owner, without
        // deserializing the unreadable body, even during a compatibility rollback.
        return this.db.prepare("DELETE FROM memories WHERE id=? AND owner_id=? AND quarantined=1")
          .run(id, this.currentOwner()).changes > 0;
      }
      this.suppressMemoryCapture(before);
      const removed = this.db.prepare("DELETE FROM memories WHERE id = ? AND owner_id = ?").run(id, this.currentOwner()).changes > 0;
      let identity: MemoryIdentity;
      try { identity = memoryIdentity(before, this.currentOwner()); } catch { return removed; }
      vectorTree(this.db).repair(identity);
      return removed;
    }).immediate();
  }

  public deleteMemoriesByBot(botId: string): number {
    return this.db.transaction(() => {
      const { ownerId, scopeId } = memoryIdentity({ scope: "bot", botId }, this.currentOwner());
      // Keep consumed operation IDs and deletion keys. Rebinding the same
      // Bot must not replay outstanding turns from before removal.
      this.db.prepare("DELETE FROM memory_vector_nodes WHERE scope='bot' AND owner=?").run(scopeId);
      this.db.prepare("DELETE FROM memory_vector_state WHERE scope='bot' AND owner=?").run(scopeId);
      return deleteMemorySet(this.db, "owner_id=? AND scope = 'bot' AND bot_id = ?", [ownerId, botId]);
    }).immediate();
  }

  public projectMemoryHasReviewedClaim(projectPath: string, owner: string, insight: MemorySummaryInsight): boolean {
    const claim = projectMemoryClaim(insight);
    if (!claim) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM project_memory_claims c
      JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      JOIN memories m ON m.id=c.memory_id WHERE m.owner_id=? AND c.path=? AND c.group_key=? AND c.fact_key=? AND p.evidence_owner=? LIMIT 1`)
      .get(this.currentOwner(), projectPath, claim.group, claim.factKey, owner));
  }

  public projectMemoryConflicts(projectPath: string, owner: string, insight?: MemorySummaryInsight) {
    const claim = projectMemoryClaim(insight);
    if (!claim) return [];
    return this.db.prepare(`SELECT m.id, m.updated_at AS updatedAt
      FROM project_memory_claims c JOIN memories m ON m.id=c.memory_id
      LEFT JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      WHERE m.owner_id=? AND c.path=? AND c.group_key=? AND m.scope='project' AND m.project_path=c.path AND m.bot_id IS NULL
        AND m.quarantined=0 AND m.memory_state='active' AND (m.valid_until IS NULL OR m.valid_until>unixepoch('subsec')*1000)
        AND COALESCE(p.evidence_owner,m.owner_id)=? AND p.superseded_at IS NULL AND (
          (?='incident' AND c.kind='incident' AND c.value!=?) OR
          (?='decision' AND c.kind='decision' AND c.value!=?) OR
          (?='decision' AND c.kind='ruled-out' AND c.value=?) OR
          (?='ruled-out' AND c.kind='decision' AND c.value=?))
      ORDER BY m.updated_at DESC,m.id LIMIT 4`).all(this.currentOwner(), projectPath, claim.group, owner,
        claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value) as { id: string; updatedAt: number }[];
  }

  public memoryEvidenceOwners(): ReadonlyMap<string, string> {
    const rows = this.db.prepare("SELECT memory_id AS id,evidence_owner AS owner FROM project_memory_provenance p JOIN memories m ON m.id=p.memory_id WHERE m.owner_id=? AND evidence_owner IS NOT NULL")
      .all(this.currentOwner()) as { id: string; owner: string }[];
    return new Map(rows.map(row => [row.id, row.owner]));
  }

  public listMemories(projectPath?: string, botId?: string): MemoryRow[] {
    const owner = this.currentOwner();
    if (projectPath === undefined && botId === undefined) {
      return (this.db.prepare(`${MEMORY_SELECT} WHERE owner_id=? AND quarantined=0 AND ${accessibleSubject(this.db)} ORDER BY created_at, id`).all(owner) as StoredMemoryRow[]).map(parseMemoryRow);
    }
    const list = this.db.prepare(`${MEMORY_SELECT} WHERE owner_id=? AND quarantined=0 AND ${accessibleSubject(this.db)} AND scope = ? AND project_path IS ? AND bot_id IS ? ORDER BY created_at, id`);
    return memoryContextIdentities(projectPath, botId, owner)
      .flatMap((identity) => list.all(owner, identity.scope, identity.projectPath, identity.botId) as StoredMemoryRow[])
      .map(parseMemoryRow)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  public memoryContextCandidates(projectPath?: string, botId?: string, options?: { projectOnly?: boolean; query?: string }) {
    const owner = this.resolveOwner();
    if (!owner || (botId && !options?.projectOnly && !canUseMemoryBot(this.db, botId, owner))) return [];
    const model = options?.query?.trim() ? this.model() : undefined;
    const read = (withModel?: EmbeddingModel) => memoryContextCandidates(this.db, projectPath, botId, options, withModel, owner, this.warmup?.defer);
    // Discard a failed channel's whole result. Retry only within the original
    // owner and scopes, without the damaged optional index.
    if (model) {
      try { return read(model); } catch { /* fall through to lexical lookup */ }
    }
    try { return read(); } catch {
      try { return basicMemoryCandidates(this.db, projectPath, botId, options, owner); }
      catch { return []; } // no authoritative data, no optional memory
    }
  }
}
