import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import {
  type ProjectMemoryProvenance,
  type MemorySummaryInsight,
  formatMemorySummaryInsight,
  isMemorySummaryInsight
} from "@myagent/protocol-sdk";
import {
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
import { projectMemoryClaim } from "./project-claims.js";
import { memoryIndexer } from "./indexer.js";
import { memoryContextCandidates } from "./candidates.js";
import type { EmbeddingModel } from "../../rag/vector.js";
import { localModel } from "../../rag/model.js";
import { vectorTree } from "./vector-tree.js";
import { VECTOR_BATCH_SIZE, withBulkCache } from "./vectors.js";

// UUIDv7 keeps adjacent captures on nearby B-tree pages, including the
// per-term posting lists. Keep the random tail and RFC variant of UUIDv4.
function captureId() {
  const ms = Date.now().toString(16).padStart(12, "0");
  return `mem_${ms.slice(0, 8)}-${ms.slice(8)}-7${randomUUID().slice(15)}`;
}

export class MemoryStore {
  constructor(private readonly db: Database.Database, private readonly embeddings: () => EmbeddingModel | undefined = localModel) {}

  private assertMemorySubject(identity: MemoryIdentity): void {
    if (identity.botId !== null && !this.db.prepare("SELECT 1 FROM bots WHERE id = ?").get(identity.botId)) {
      throw new Error("机器人级记忆必须指定存在的 botId");
    }
  }

  public getMemory(id: string): MemoryRow | undefined {
    const row = this.db.prepare(`${MEMORY_SELECT} WHERE id = ?`).get(id) as StoredMemoryRow | undefined;
    return row && parseMemoryRow(row);
  }

  public addMemory(row: MemoryScopeInput & { id: string; content: string; pinned?: boolean }): MemoryRow {
    const identity = memoryIdentity(row);
    const content = memoryContent(row.content);
    // Resolve cold model assets before acquiring the SQLite write lock.
    const index = memoryIndexer(this.db, this.embeddings());
    const now = Date.now();
    return this.db.transaction(() => {
      this.assertMemorySubject(identity);
      this.db.prepare(`
        INSERT INTO memories (id, scope, project_path, bot_id, content, content_key, pinned, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, identity.scope, identity.projectPath, identity.botId, content, memoryContentKey(content), row.pinned === true ? 1 : 0, now, now);
      const saved = this.getMemory(row.id)!;
      index.single(saved);
      return saved;
    }).immediate();
  }

  /** Atomic with approval: archive only a same-project active, unpinned record.
   * An archived record is still visible locally but never goes back into recall. */
  public attachProjectMemoryProvenance(id: string, owner: string, evidence: ProjectMemoryProvenance, replaces?: { id: string; updatedAt: number }, insight?: MemorySummaryInsight): MemoryRow {
    return this.db.transaction(() => {
      const current = this.getMemory(id);
      if (current?.scope !== "project" || !current.projectPath || current.pinned || current.provenance) {
        throw new Error("该项目记忆不可附加审核来源");
      }
      if (replaces) {
        const prior = this.getMemory(replaces.id);
        if (!prior || prior.id === id || prior.scope !== "project" || prior.projectPath !== current.projectPath ||
            prior.botId !== null || prior.pinned || prior.updatedAt !== replaces.updatedAt || prior.provenance?.supersededAt !== undefined ||
            this.db.prepare("SELECT 1 FROM project_memory_provenance WHERE memory_id=? AND evidence_owner!=?").get(prior.id, owner)) {
          throw new Error("仅可替代同项目未置顶且仍生效的记忆，请刷新后重试");
        }
        this.db.prepare(`INSERT INTO project_memory_provenance(memory_id,superseded_at,superseded_by) VALUES (?,?,?)
          ON CONFLICT(memory_id) DO UPDATE SET superseded_at=excluded.superseded_at,superseded_by=excluded.superseded_by`)
          .run(prior.id, Date.now(), id);
        this.suppressMemoryCapture(prior);
        vectorTree(this.db).repair(memoryIdentity(prior));
      }
      this.db.prepare("INSERT INTO project_memory_provenance(memory_id,evidence,evidence_owner) VALUES (?,?,?)").run(id, JSON.stringify(evidence), owner);
      const claim = evidence.edited === false && isMemorySummaryInsight(insight) &&
        current.content === formatMemorySummaryInsight(insight) ? projectMemoryClaim(insight) : undefined;
      if (claim) this.db.prepare("INSERT INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key) VALUES (?,?,?,?,?,?,?)")
        .run(id, current.projectPath, claim.group, claim.topic, claim.kind, claim.value, claim.factKey);
      return this.getMemory(id)!;
    }).immediate();
  }

  /** Automatic capture is best-effort. Dedupe and recording are one write transaction per source. */
  public addAutomaticMemories(row: MemoryScopeInput & {
    contents: readonly string[];
    sourceTaskId?: string | null;
    sourceSessionId?: string | null;
    operationId?: string;
  }): number {
    const identity = memoryIdentity(row);
    if (!row.contents.some(item => item.trim())) return 0;
    const index = memoryIndexer(this.db, this.embeddings());
    const now = Date.now();
    const capture = this.db.transaction(() => {
      this.assertMemorySubject(identity);
      if (row.operationId) {
        const registered = this.db.prepare(`
          INSERT INTO memory_capture_operations (scope, scope_id, operation_id) VALUES (?, ?, ?)
          ON CONFLICT DO NOTHING
        `).run(identity.scope, identity.scopeId, row.operationId);
        if (!registered.changes) return 0;
      }
      const alreadyExists = this.db.prepare(`
        SELECT 1 FROM memories WHERE scope = ? AND project_path IS ? AND bot_id IS ? AND content_key = ?
        UNION ALL
        SELECT 1 FROM memory_tombstones WHERE scope = ? AND scope_id = ? AND content_key = ?
        LIMIT 1
      `);
      const insert = this.db.prepare(`
        INSERT INTO memories (id, scope, project_path, bot_id, content, content_key, source, source_task_id, source_session_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'automatic', ?, ?, ?, ?)
      `);
      let count = 0;
      const batch: MemoryRow[] = [];
      for (const raw of row.contents) {
        if (!raw.trim()) continue;
        const content = memoryContent(raw);
        const key = memoryContentKey(content);
        if (alreadyExists.get(identity.scope, identity.projectPath, identity.botId, key, identity.scope, identity.scopeId, key)) continue;
        const id = captureId();
        insert.run(id, identity.scope, identity.projectPath, identity.botId, content, key, row.sourceTaskId ?? null, row.sourceSessionId ?? null, now, now);
        batch.push({
          id, scope: identity.scope, projectPath: identity.projectPath, botId: identity.botId,
          content, createdAt: now, updatedAt: now, source: "automatic", pinned: false,
          sourceTaskId: row.sourceTaskId ?? null, sourceSessionId: row.sourceSessionId ?? null
        });
        if (batch.length >= VECTOR_BATCH_SIZE) {
          index.batch(identity, batch);
          batch.length = 0;
        }
        count++;
      }
      if (batch.length) index.batch(identity, batch);
      return count;
    });
    return row.contents.length >= 4096 ? withBulkCache(this.db, () => capture.immediate()) : capture.immediate();
  }

  /** Keep the previous call shape for existing integrations. */
  public updateMemory(id: string, patch: string | { content?: string; pinned?: boolean }): boolean {
    const changes = typeof patch === "string" ? { content: patch } : patch;
    const content = changes.content === undefined ? undefined : memoryContent(changes.content);
    const pin = changes.pinned === undefined ? undefined : (changes.pinned ? 1 : 0);
    if (content === undefined && pin === undefined) return false;
    const index = memoryIndexer(this.db, this.embeddings());
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before || before.provenance?.supersededAt !== undefined) return false;
      if (content !== undefined && content !== before.content) {
        if (memoryContentKey(content) !== memoryContentKey(before.content)) this.suppressMemoryCapture(before);
        this.db.prepare("DELETE FROM project_memory_claims WHERE memory_id=?").run(id);
        if (before.provenance) this.db.prepare(`UPDATE project_memory_provenance SET evidence=json_set(evidence,'$.edited',json('true'))
          WHERE memory_id=? AND evidence IS NOT NULL`).run(id);
      }
      const updated = this.db.prepare(`
        UPDATE memories SET content = COALESCE(?, content), content_key = COALESCE(?, content_key),
          pinned = COALESCE(?, pinned), updated_at = ? WHERE id = ?
      `).run(content ?? null, content === undefined ? null : memoryContentKey(content), pin ?? null, Math.max(Date.now(), before.updatedAt + 1), id).changes > 0;
      if (updated) index.single(this.getMemory(id)!);
      return updated;
    }).immediate();
  }

  private suppressMemoryCapture(row: MemoryRow): void {
    let identity: MemoryIdentity;
    try {
      identity = memoryIdentity(row);
    } catch {
      // Malformed legacy rows remain manageable, but have no valid automatic capture scope.
      return;
    }
    this.db.prepare(`
      INSERT INTO memory_tombstones (scope, scope_id, content_key) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(identity.scope, identity.scopeId, memoryContentKey(row.content));
  }

  public deleteMemory(id: string): boolean {
    return this.db.transaction(() => {
      const before = this.getMemory(id);
      if (!before) return false;
      this.suppressMemoryCapture(before);
      const removed = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
      let identity: MemoryIdentity;
      try { identity = memoryIdentity(before); } catch { return removed; }
      vectorTree(this.db).repair(identity);
      return removed;
    }).immediate();
  }

  public deleteMemoriesByBot(botId: string): number {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM memory_tombstones WHERE scope = 'bot' AND scope_id = ?").run(botId);
      this.db.prepare("DELETE FROM memory_capture_operations WHERE scope = 'bot' AND scope_id = ?").run(botId);
      this.db.prepare("DELETE FROM memory_vector_nodes WHERE scope='bot' AND owner=?").run(botId);
      this.db.prepare("DELETE FROM memory_vector_state WHERE scope='bot' AND owner=?").run(botId);
      return this.db.prepare("DELETE FROM memories WHERE scope = 'bot' AND bot_id = ?").run(botId).changes;
    }).immediate();
  }

  public projectMemoryHasReviewedClaim(projectPath: string, owner: string, insight: MemorySummaryInsight): boolean {
    const claim = projectMemoryClaim(insight);
    if (!claim) return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM project_memory_claims c
      JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      WHERE c.path=? AND c.group_key=? AND c.fact_key=? AND p.evidence_owner=? LIMIT 1`)
      .get(projectPath, claim.group, claim.factKey, owner));
  }

  public projectMemoryConflicts(projectPath: string, owner: string, insight?: MemorySummaryInsight) {
    const claim = projectMemoryClaim(insight);
    if (!claim) return [];
    return this.db.prepare(`SELECT m.id, m.updated_at AS updatedAt
      FROM project_memory_claims c JOIN memories m ON m.id=c.memory_id
      JOIN project_memory_provenance p ON p.memory_id=c.memory_id
      WHERE c.path=? AND c.group_key=? AND m.scope='project' AND m.project_path=c.path AND m.bot_id IS NULL
        AND p.evidence_owner=? AND p.superseded_at IS NULL AND (
          (?='incident' AND c.kind='incident' AND c.value!=?) OR
          (?='decision' AND c.kind='decision' AND c.value!=?) OR
          (?='decision' AND c.kind='ruled-out' AND c.value=?) OR
          (?='ruled-out' AND c.kind='decision' AND c.value=?))
      ORDER BY m.updated_at DESC,m.id LIMIT 4`).all(projectPath, claim.group, owner,
        claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value, claim.kind, claim.value) as { id: string; updatedAt: number }[];
  }

  public memoryEvidenceOwners(): ReadonlyMap<string, string> {
    const rows = this.db.prepare("SELECT memory_id AS id,evidence_owner AS owner FROM project_memory_provenance WHERE evidence_owner IS NOT NULL")
      .all() as { id: string; owner: string }[];
    return new Map(rows.map(row => [row.id, row.owner]));
  }

  public listMemories(projectPath?: string, botId?: string): MemoryRow[] {
    if (projectPath === undefined && botId === undefined) {
      return (this.db.prepare(`${MEMORY_SELECT} ORDER BY created_at, id`).all() as StoredMemoryRow[]).map(parseMemoryRow);
    }
    const list = this.db.prepare(`${MEMORY_SELECT} WHERE scope = ? AND project_path IS ? AND bot_id IS ? ORDER BY created_at, id`);
    return memoryContextIdentities(projectPath, botId)
      .flatMap((identity) => list.all(identity.scope, identity.projectPath, identity.botId) as StoredMemoryRow[])
      .map(parseMemoryRow)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  public memoryContextCandidates(projectPath?: string, botId?: string, options?: { projectOnly?: boolean; query?: string }) {
    return memoryContextCandidates(this.db, projectPath, botId, options, options?.query?.trim() ? this.embeddings() : undefined);
  }
}
