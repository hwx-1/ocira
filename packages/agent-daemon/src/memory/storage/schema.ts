import type Database from "better-sqlite3";
import { initializeEligibility } from "./eligibility.js";
import { initializePostings } from "./postings.js";
import { initializePriorities } from "./priorities.js";
import { initializeDeletionGuards } from "./deletion.js";
import { initializeUsageLog } from "./usage.js";
import { ACCOUNT_PARTITION_PREFIX } from "./records.js";
import { initializeTextClaims, projectMemoryVocabulary, projectMemoryClaim } from "./project-claims.js";
import { MEMORY_SEARCH_INDEX_VERSION, READABLE_MEMORY_INDEX_VERSIONS, migrateSearchIndex } from "./indexer.js";

/** Run inside the daemon migration transaction on the same connection. */
export function initializeMemory(db: Database.Database, progress?: () => void) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS memory_policy_state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        auto_save INTEGER NOT NULL CHECK(auto_save IN (0,1)),
        read_epoch INTEGER NOT NULL DEFAULT 0 CHECK(read_epoch>=0),
        save_epoch INTEGER NOT NULL DEFAULT 0 CHECK(save_epoch>=0),
        revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
        projection_state TEXT NOT NULL CHECK(projection_state IN ('pending','in_sync','failed'))
      );

      CREATE TABLE IF NOT EXISTS task_memory_policy (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        read_memory INTEGER NOT NULL DEFAULT 1 CHECK(read_memory IN (0,1)),
        contribute INTEGER CHECK(contribute IN (0,1)),
        contribution_version INTEGER NOT NULL DEFAULT 0 CHECK(contribution_version >= 0)
      );

      CREATE TABLE IF NOT EXISTS chat_memory_policy (
        session_id TEXT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
        read_memory INTEGER NOT NULL DEFAULT 1 CHECK(read_memory IN (0,1)),
        contribute INTEGER CHECK(contribute IN (0,1)),
        contribution_version INTEGER NOT NULL DEFAULT 0 CHECK(contribution_version >= 0)
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global',
        project_path TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
  `);
  const policyFields = db.prepare("PRAGMA table_info(memory_policy_state)").all() as { name: string }[];
  if (!policyFields.some(col => col.name === "semantic_search")) {
    db.exec("ALTER TABLE memory_policy_state ADD COLUMN semantic_search INTEGER NOT NULL DEFAULT 0 CHECK(semantic_search IN (0,1))");
  }
  for (const [table, id] of [["task_memory_policy", "task_id"], ["chat_memory_policy", "session_id"]]) {
    const columns = db.prepare("PRAGMA table_info(" + table + ")").all() as { name: string }[];
    if (!columns.some(col => col.name === "read_version")) {
      db.exec("ALTER TABLE " + table + " ADD COLUMN read_version INTEGER NOT NULL DEFAULT 0 CHECK(read_version>=0)");
    }
    // Covers the legacy UPSERT too. A 1 -> 0 -> 1 sequence must invalidate
    // previously assembled contexts even though the final boolean is true.
    db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_read_epoch AFTER UPDATE OF read_memory ON ${table}
      WHEN NEW.read_memory!=OLD.read_memory BEGIN
        UPDATE ${table} SET read_version=OLD.read_version+1 WHERE ${id}=NEW.${id};
      END;
      CREATE TRIGGER IF NOT EXISTS ${table}_read_initial AFTER INSERT ON ${table}
      WHEN NEW.read_memory=0 BEGIN
        UPDATE ${table} SET read_version=1 WHERE ${id}=NEW.${id};
      END;`);
  }
  // 老记录的来源不可可靠回溯，按手工记录保留原文与时间，不将其当成自动生成。
  const memoryColumns = new Set((db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name));
  const memoryMigrations: [string, string][] = [
    ["quarantined", "INTEGER NOT NULL DEFAULT 0 CHECK(quarantined IN (0,1))"],
    ["memory_state", "TEXT NOT NULL DEFAULT 'active' CHECK(memory_state IN ('active','disabled','stale'))"],
    ["valid_until", "INTEGER"],
    ["owner_id", "TEXT NOT NULL DEFAULT 'desktop'"],
    ["bot_id", "TEXT"],
    ["source", "TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automatic'))"],
    ["pinned", "INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))"],
    ["source_task_id", "TEXT"],
    ["source_session_id", "TEXT"],
    ["content_key", "TEXT"],
    ["category", "TEXT NOT NULL DEFAULT 'general' CHECK (category IN ('general','preference','fact','decision','troubleshooting','workflow'))"],
    ["importance", "REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0 AND importance <= 1)"],
    ["access_count", "INTEGER NOT NULL DEFAULT 0 CHECK (access_count >= 0)"],
    ["last_accessed_at", "INTEGER"]
  ];
  for (const [name, declaration] of memoryMigrations) {
    if (memoryColumns.has(name)) continue;
    db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${declaration}`);
    progress?.();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_tombstones (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      content_key TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id, content_key)
    );
    CREATE TABLE IF NOT EXISTS memory_write_receipts (
      owner TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
      record TEXT, version INTEGER, outcome TEXT NOT NULL CHECK(outcome IN ('saved','rejected','deleted')),
      PRIMARY KEY(owner,request_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_capture_operations (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id, operation_id)
    );
  `);
  const upgradeOwners = !memoryColumns.has("owner_id");
  if (upgradeOwners) db.exec(`
    DROP INDEX IF EXISTS idx_memories_pinned;
    DROP INDEX IF EXISTS idx_memories_context_source;
    DROP INDEX IF EXISTS idx_memories_scope_content;
    DROP INDEX IF EXISTS idx_memories_vector_order;
    DROP TRIGGER IF EXISTS vector_entry_insert;
    DROP TRIGGER IF EXISTS vector_entry_change;
  `);
  initializeDeletionGuards(db);
  initializeUsageLog(db);
  initMemorySearch(db, upgradeOwners, !memoryColumns.has("quarantined"), progress);
  // A long run of disabled records must not force every recent-window
  // lookup to read those originals. Replace the former unfiltered pair
  // once. The management list still needs to include disabled records.
  if (!upgradeOwners && db.prepare(`SELECT 1 FROM pragma_index_list('memories')
      WHERE name='idx_memories_context_source' AND partial=0`).get()) {
    db.exec("DROP INDEX IF EXISTS idx_memories_pinned; DROP INDEX idx_memories_context_source");
  }
  // Build secondary indexes after filling missing keys. SQLite can sort
  // contiguous runs once instead of moving every historical row twice.
  const indexes = [
    `CREATE INDEX IF NOT EXISTS idx_memories_browse
      ON memories(owner_id, pinned DESC, updated_at DESC, id) WHERE quarantined=0`,
    `CREATE INDEX IF NOT EXISTS idx_memories_pinned
      ON memories(owner_id, scope, project_path, bot_id, updated_at DESC, id)
      WHERE pinned=1 AND quarantined=0 AND memory_state='active'`,
    `DROP INDEX IF EXISTS idx_memories_context_pinned`,
    `CREATE INDEX IF NOT EXISTS idx_memories_context_source
      ON memories(owner_id, scope, project_path, bot_id, source, updated_at DESC, id)
      WHERE pinned=0 AND quarantined=0 AND memory_state='active'`,
    `CREATE INDEX IF NOT EXISTS idx_memories_scope_content
      ON memories(owner_id, scope, project_path, bot_id, content_key)`,
    `CREATE INDEX IF NOT EXISTS idx_memories_vector_order
      ON memories(owner_id, scope, project_path, bot_id)`,
    `DROP INDEX IF EXISTS idx_memories_vector_scope`,
    `CREATE INDEX IF NOT EXISTS idx_memories_missing_key
      ON memories(content_key) WHERE content_key IS NULL`,
    `CREATE INDEX IF NOT EXISTS idx_memories_category
      ON memories(owner_id, category, updated_at DESC) WHERE quarantined=0`
  ];
  for (const sql of indexes) {
    db.exec(sql);
    progress?.();
  }
}

function initMemorySearch(db: Database.Database, upgradeOwners: boolean, checkLegacy: boolean, progress?: () => void) {
  // Standard SQLite (including the packaged Bun driver); SQL never needs to
  // understand CJK or special characters. Index keys are versioned separately
  // from original rows and are derived, not another copy of memory prose.
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_memory_provenance (
      memory_id TEXT PRIMARY KEY, evidence TEXT, evidence_owner TEXT, superseded_at INTEGER, superseded_by TEXT
    );
    CREATE TABLE IF NOT EXISTS project_memory_claims (
      memory_id TEXT PRIMARY KEY, path TEXT NOT NULL, group_key TEXT NOT NULL, topic TEXT NOT NULL,
      kind TEXT NOT NULL, value TEXT NOT NULL, fact_key TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS project_memory_claims_migrations (version INTEGER PRIMARY KEY);
    CREATE INDEX IF NOT EXISTS idx_project_memory_claims_scope ON project_memory_claims(path, group_key, kind, value);
    CREATE TRIGGER IF NOT EXISTS project_memory_claims_delete AFTER DELETE ON memories BEGIN
      DELETE FROM project_memory_claims WHERE memory_id=OLD.id;
    END;
    DROP TRIGGER IF EXISTS project_memory_claims_project_remove;
    -- The path may later point to an unrelated checkout. Keep records for
    -- explicit review, including their mutually exclusive claim keys, but
    -- revoke their eligibility and fence pending edits immediately.
    CREATE TRIGGER IF NOT EXISTS project_memory_unbind AFTER DELETE ON projects BEGIN
      UPDATE memories SET memory_state=CASE WHEN memory_state='active' THEN 'stale' ELSE memory_state END,
        updated_at=max(updated_at+1,CAST(unixepoch('subsec')*1000 AS INTEGER)),
        source_task_id=NULL,source_session_id=NULL
      WHERE scope='project' AND project_path=OLD.path AND quarantined=0;
    END;
    CREATE INDEX IF NOT EXISTS idx_project_memory_successor ON project_memory_provenance(superseded_by) WHERE superseded_by IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS project_memory_provenance_delete AFTER DELETE ON memories BEGIN
      DELETE FROM project_memory_provenance WHERE memory_id=OLD.id;
      UPDATE project_memory_provenance SET superseded_by=NULL WHERE superseded_by=OLD.id;
    END;
    DROP TRIGGER IF EXISTS project_memory_provenance_project_remove;
    CREATE TRIGGER IF NOT EXISTS project_memory_detach_evidence AFTER DELETE ON projects BEGIN
      UPDATE memories SET source_task_id=NULL
      WHERE scope='project' AND project_path=OLD.path AND id IN (SELECT memory_id FROM project_memory_provenance);
      UPDATE project_memory_provenance SET evidence=CASE WHEN NOT json_valid(evidence) THEN evidence
        WHEN json_extract(evidence,'$.historicalCheck') IS NOT NULL THEN json_remove(evidence,'$.sources') END, evidence_owner=NULL
      WHERE memory_id IN (SELECT id FROM memories WHERE scope='project' AND project_path=OLD.path);
    END;
    CREATE TABLE IF NOT EXISTS memory_search_terms (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      term TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id, term, memory_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_memory_search_row ON memory_search_terms(memory_id);
    CREATE TABLE IF NOT EXISTS memory_search_rows (
      memory_id TEXT PRIMARY KEY, version INTEGER NOT NULL, embedding_model TEXT, embedding BLOB
    );

    CREATE TRIGGER IF NOT EXISTS memory_search_delete AFTER DELETE ON memories BEGIN
      DELETE FROM memory_search_terms WHERE memory_id = OLD.id;
      DELETE FROM memory_search_rows WHERE memory_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_search_invalidate
      AFTER UPDATE OF id, scope, project_path, bot_id, content, source, pinned ON memories BEGIN
      DELETE FROM memory_search_terms WHERE memory_id = OLD.id;
      DELETE FROM memory_search_rows WHERE memory_id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_search_owner_change
      AFTER UPDATE OF owner_id ON memories WHEN OLD.owner_id IS NOT NEW.owner_id BEGIN
      DELETE FROM memory_search_rows WHERE memory_id = OLD.id;
    END;
  `);
  // Keep both indexes on the same lifecycle. Existing edit/delete triggers
  // invalidate the entire search row, including on older installations.
  const columns = new Set((db.prepare("PRAGMA table_info(memory_search_rows)").all() as { name: string }[]).map(c => c.name));
  if (!columns.has("embedding_model")) db.exec("ALTER TABLE memory_search_rows ADD COLUMN embedding_model TEXT");
  if (!columns.has("embedding")) db.exec("ALTER TABLE memory_search_rows ADD COLUMN embedding BLOB");
  initializePostings(db, progress);
  initializePriorities(db, progress);
  initIndexQueue(db);
  initVectorPartitions(db);
  if (!columns.has("embedding") || !columns.has("embedding_model")) db.exec("DELETE FROM memory_vector_state");
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memory_vector_archive_insert AFTER INSERT ON project_memory_provenance
      WHEN NEW.superseded_at IS NOT NULL BEGIN
      UPDATE memory_search_rows SET embedding=NULL, embedding_model=NULL WHERE memory_id=NEW.memory_id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_vector_archive_update AFTER UPDATE OF superseded_at ON project_memory_provenance
      WHEN NEW.superseded_at IS NOT NULL BEGIN
      UPDATE memory_search_rows SET embedding=NULL, embedding_model=NULL WHERE memory_id=NEW.memory_id;
    END;
  `);
  initializeEligibility(db, checkLegacy);
  progress?.();
  if (upgradeOwners) migrateMemoryOwners(db);
  backfillProjectMemoryClaims(db, progress);
  initializeTextClaims(db, progress);
  progress?.();
  migrateSearchIndex(db, upgradeOwners, progress);
}

/** Unattributed records stay local. Only an existing verified source owner
 * establishes a cloud namespace. Do not assign history to whoever upgrades. */
function migrateMemoryOwners(db: Database.Database) {
  db.exec(`
    UPDATE memories SET owner_id=(SELECT evidence_owner FROM project_memory_provenance WHERE memory_id=memories.id)
    WHERE id IN (SELECT memory_id FROM project_memory_provenance WHERE length(evidence_owner)=64
      AND evidence_owner NOT GLOB '*[^a-f0-9]*');
  `);
}

function initIndexQueue(db: Database.Database) {
  // v2 has the same features in the original wide key format. Read it
  // directly and convert records only when their content changes.
  const accepted = READABLE_MEMORY_INDEX_VERSIONS.join(",");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_index_migrations (version INTEGER PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS memory_index_pending (memory_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS memory_index_created AFTER INSERT ON memories BEGIN
      -- REPLACE may skip DELETE triggers. Never carry the replaced record's
      -- embedding or lexical membership over to its new content.
      DELETE FROM memory_search_rows WHERE memory_id=NEW.id;
      INSERT INTO memory_index_pending VALUES(NEW.id) ON CONFLICT DO NOTHING;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_moved AFTER UPDATE OF id ON memories BEGIN
      DELETE FROM memory_index_pending WHERE memory_id=OLD.id;
      INSERT OR IGNORE INTO memory_index_pending VALUES(NEW.id);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_removed AFTER DELETE ON memories BEGIN
      DELETE FROM memory_index_pending WHERE memory_id=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_invalidated AFTER DELETE ON memory_search_rows BEGIN
      DELETE FROM memory_search_terms WHERE memory_id=OLD.memory_id;
      DELETE FROM memory_documents WHERE memory_id=OLD.memory_id;
      INSERT OR IGNORE INTO memory_index_pending SELECT id FROM memories WHERE id=OLD.memory_id;
    END;
    -- A compatible old index is readable, but the old writer could not
    -- check current eligibility, sensitivity or automatic replay rules.
    DROP TRIGGER IF EXISTS memory_index_registered;
    DROP TRIGGER IF EXISTS memory_index_version;
    CREATE TRIGGER IF NOT EXISTS memory_index_publish AFTER INSERT ON memory_search_rows
      WHEN NEW.version=${MEMORY_SEARCH_INDEX_VERSION} BEGIN
      DELETE FROM memory_index_pending WHERE memory_id=NEW.memory_id;
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_legacy_insert AFTER INSERT ON memory_search_rows
      WHEN NEW.version!=${MEMORY_SEARCH_INDEX_VERSION} BEGIN
      -- A legacy REPLACE can skip both the delete and the version update.
      DELETE FROM memory_documents WHERE memory_id=NEW.memory_id;
      INSERT OR IGNORE INTO memory_index_pending SELECT NEW.memory_id WHERE NEW.version NOT IN (${accepted});
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_audit_legacy AFTER INSERT ON memory_search_rows
      WHEN NEW.version!=${MEMORY_SEARCH_INDEX_VERSION} AND NEW.version IN (${accepted}) BEGIN
      INSERT OR IGNORE INTO memory_index_pending VALUES(NEW.memory_id);
    END;
    CREATE TRIGGER IF NOT EXISTS memory_index_republish AFTER UPDATE OF version ON memory_search_rows BEGIN
      DELETE FROM memory_documents WHERE memory_id=OLD.memory_id AND NEW.version!=${MEMORY_SEARCH_INDEX_VERSION};
      DELETE FROM memory_index_pending WHERE memory_id=NEW.memory_id AND NEW.version=${MEMORY_SEARCH_INDEX_VERSION};
      INSERT OR IGNORE INTO memory_index_pending SELECT NEW.memory_id WHERE NEW.version!=${MEMORY_SEARCH_INDEX_VERSION};
    END;
  `);
}

function initVectorPartitions(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM memory_index_migrations WHERE version=?").get(MEMORY_SEARCH_INDEX_VERSION)) {
    db.exec(`DROP TRIGGER IF EXISTS vector_entry_insert;
      DROP TRIGGER IF EXISTS vector_entry_change;
      DROP TRIGGER IF EXISTS vector_entry_delete`);
  }
  // A NULL leaf is the durable work queue. The trigger runs on direct SQL
  // edits and on writes by older daemons that know only the lexical index.
  // Write only the non-null constant. The default ABORT on this nested
  // UPDATE otherwise forces a per-statement rollback journal for *every*
  // outer insert, including when no previous membership exists. The writer
  // rolls back the whole transaction if a statement fails.
  const invalidate = (row: "OLD" | "NEW") => `
    UPDATE OR FAIL memory_vector_nodes SET dirty=1
      WHERE id=(SELECT leaf FROM memory_vector_entries WHERE memory_id=${row}.memory_id);
    DELETE FROM memory_vector_entries WHERE memory_id=${row}.memory_id;`;
  // A fresh database has no consumers of the change queue. Skip the
  // original-row join, but still invalidate an existing membership on
  // REPLACE or while the bulk writer has temporarily withdrawn its marker.
  const tracked = (row: "OLD" | "NEW") => `
    WHEN EXISTS (SELECT 1 FROM memory_vector_state)
      OR EXISTS (SELECT 1 FROM memory_vector_entries WHERE memory_id=${row}.memory_id)`;
  const partition = `(CASE WHEN owner_id='desktop' THEN '' ELSE '${ACCOUNT_PARTITION_PREFIX}'||owner_id||'/' END)||COALESCE(project_path,bot_id,'')`;
  const enqueue = `
    INSERT INTO memory_vector_entries(memory_id,scope,owner)
      SELECT id,scope,${partition} FROM memories WHERE id=NEW.memory_id
        AND EXISTS (SELECT 1 FROM memory_vector_state v WHERE v.scope=memories.scope AND v.owner=${partition})
        AND NOT EXISTS (SELECT 1 FROM project_memory_provenance WHERE memory_id=NEW.memory_id AND superseded_at IS NOT NULL)
      ON CONFLICT(memory_id) DO NOTHING;`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_vector_state (
      scope TEXT NOT NULL, owner TEXT NOT NULL, generation TEXT NOT NULL, PRIMARY KEY(scope,owner)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS memory_vector_nodes (
      id INTEGER PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, bucket TEXT NOT NULL,
      parent INTEGER NOT NULL, leaf INTEGER NOT NULL, size INTEGER NOT NULL, total BLOB NOT NULL,
      dirty INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_memory_vector_children ON memory_vector_nodes(scope,owner,parent,bucket);
    CREATE INDEX IF NOT EXISTS idx_memory_vector_dirty ON memory_vector_nodes(scope,owner) WHERE dirty=1;
    -- A derived read of a branch must disappear as soon as a child
    -- changes. Older daemons may only know how to update the node table.
    CREATE TABLE IF NOT EXISTS memory_vector_routes (
      parent INTEGER PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL,
      leaf INTEGER NOT NULL, data BLOB NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS vector_route_added AFTER INSERT ON memory_vector_nodes
      WHEN NEW.parent>0 BEGIN
      DELETE FROM memory_vector_routes WHERE parent=NEW.parent;
    END;
    CREATE TRIGGER IF NOT EXISTS vector_route_removed AFTER DELETE ON memory_vector_nodes BEGIN
      DELETE FROM memory_vector_routes WHERE parent=OLD.id;
      DELETE FROM memory_vector_routes WHERE parent=OLD.parent;
    END;
    CREATE TRIGGER IF NOT EXISTS vector_route_changed AFTER UPDATE ON memory_vector_nodes BEGIN
      DELETE FROM memory_vector_routes WHERE parent=OLD.parent;
      DELETE FROM memory_vector_routes WHERE parent=NEW.parent AND NEW.parent!=OLD.parent;
    END;
    CREATE TABLE IF NOT EXISTS memory_vector_blocks (
      leaf INTEGER PRIMARY KEY, ids TEXT NOT NULL, codes BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_vector_outliers (
      leaf INTEGER NOT NULL, memory_id TEXT NOT NULL, scope TEXT NOT NULL, owner TEXT NOT NULL,
      bucket TEXT NOT NULL, similarity REAL NOT NULL, PRIMARY KEY(leaf,memory_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_memory_vector_outliers
      ON memory_vector_outliers(scope,owner,bucket,similarity,memory_id);
    CREATE TRIGGER IF NOT EXISTS vector_outlier_delete AFTER DELETE ON memory_vector_blocks BEGIN
      DELETE FROM memory_vector_outliers WHERE leaf=OLD.leaf;
    END;
    CREATE TRIGGER IF NOT EXISTS vector_block_delete AFTER DELETE ON memory_vector_nodes WHEN OLD.leaf=1 BEGIN
      DELETE FROM memory_vector_blocks WHERE leaf=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS vector_block_dirty AFTER UPDATE OF dirty ON memory_vector_nodes WHEN NEW.dirty=1 BEGIN
      DELETE FROM memory_vector_blocks WHERE leaf=NEW.id;
    END;
    CREATE TABLE IF NOT EXISTS memory_vector_entries (
      memory_id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, leaf INTEGER
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_memory_vector_pending ON memory_vector_entries(scope,owner,memory_id) WHERE leaf IS NULL;
    CREATE INDEX IF NOT EXISTS idx_memory_vector_leaf ON memory_vector_entries(leaf,memory_id);
    CREATE TRIGGER IF NOT EXISTS vector_entry_insert AFTER INSERT ON memory_search_rows ${tracked("NEW")} BEGIN
      ${invalidate("NEW")}
      ${enqueue}
    END;
    CREATE TRIGGER IF NOT EXISTS vector_entry_change AFTER UPDATE OF embedding,embedding_model ON memory_search_rows ${tracked("OLD")} BEGIN
      ${invalidate("OLD")}
      ${enqueue}
    END;
    CREATE TRIGGER IF NOT EXISTS vector_entry_delete AFTER DELETE ON memory_search_rows BEGIN
      ${invalidate("OLD")}
    END;
  `);
}

/** Upgrade already-reviewed entries only. An exact canonical generated
 * sentence, approved provenance and no user edits are all required. */
function backfillProjectMemoryClaims(db: Database.Database, progress?: () => void) {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM project_memory_claims_migrations WHERE version=1").get()) return;
    const vocabulary = projectMemoryVocabulary();
    const rows = db.prepare(`SELECT m.id,m.project_path AS path,m.content
      FROM project_memory_provenance p JOIN memories m ON m.id=p.memory_id
      JOIN projects pr ON pr.path=m.project_path
      WHERE m.quarantined=0 AND m.scope='project' AND m.bot_id IS NULL AND p.evidence_owner IS NOT NULL
        AND CASE WHEN json_valid(p.evidence) THEN
          json_type(p.evidence,'$.edited')='false' AND json_array_length(p.evidence,'$.sources')>0
          AND json_type(p.evidence,'$.historicalCheck') IS NULL ELSE 0 END AND p.memory_id>?
      ORDER BY p.memory_id LIMIT 128`);
    const insert = db.prepare("INSERT OR IGNORE INTO project_memory_claims(memory_id,path,group_key,topic,kind,value,fact_key) VALUES (?,?,?,?,?,?,?)");
    // Only local generated facts; never inspect conversations or logs here.
    let cursor = "";
    for (;;) {
      const batch = rows.all(cursor) as { id: string; path: string; content: string }[];
      if (!batch.length) break;
      for (const row of batch) {
        const insight = vocabulary.get(row.content);
        if (!insight) continue;
        const claim = projectMemoryClaim(insight)!;
        insert.run(row.id, row.path, claim.group, claim.topic, claim.kind, claim.value, claim.factKey);
      }
      cursor = batch[batch.length - 1].id;
      progress?.();
    }
    db.prepare("INSERT INTO project_memory_claims_migrations(version) VALUES (1)").run();
  }).immediate();
}
