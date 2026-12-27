import type Database from "better-sqlite3";
import { MEMORY_SELECT, type StoredMemoryRow, parseMemoryRow, memoryContentKey } from "./records.js";
import { projectMemoryVocabulary, projectMemoryClaim } from "./project-claims.js";
import { MEMORY_SEARCH_INDEX_VERSION, memoryIndexer } from "./indexer.js";

/** Run inside the daemon migration transaction on the same connection. */
export function initializeMemory(db: Database.Database) {
  db.exec(`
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
  // 老记录的来源不可可靠回溯，按手工记录保留原文与时间，不将其当成自动生成。
  const memoryColumns = new Set((db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]).map((c) => c.name));
  const memoryMigrations: [string, string][] = [
    ["bot_id", "TEXT"],
    ["source", "TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'automatic'))"],
    ["pinned", "INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1))"],
    ["source_task_id", "TEXT"],
    ["source_session_id", "TEXT"],
    ["content_key", "TEXT"]
  ];
  for (const [name, declaration] of memoryMigrations) {
    if (!memoryColumns.has(name)) db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${declaration}`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_memories_context_pinned
      ON memories(scope, project_path, bot_id, pinned, updated_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_memories_context_source
      ON memories(scope, project_path, bot_id, pinned, source, updated_at DESC, id);
    CREATE INDEX IF NOT EXISTS idx_memories_scope_content
      ON memories(scope, project_path, bot_id, content_key);
    CREATE INDEX IF NOT EXISTS idx_memories_vector_scope
      ON memories(scope, project_path, bot_id, id);

    CREATE TABLE IF NOT EXISTS memory_tombstones (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      content_key TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id, content_key)
    );
    CREATE TABLE IF NOT EXISTS memory_capture_operations (
      scope TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      PRIMARY KEY (scope, scope_id, operation_id)
    );
  `);
  const legacyMemories = db.prepare("SELECT id, content FROM memories WHERE content_key IS NULL").all() as { id: string; content: string }[];
  const setContentKey = db.prepare("UPDATE memories SET content_key = ? WHERE id = ?");
  for (const row of legacyMemories) setContentKey.run(memoryContentKey(row.content), row.id);
  initMemorySearch(db);
}

function initMemorySearch(db: Database.Database) {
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
    CREATE TRIGGER IF NOT EXISTS project_memory_claims_project_remove AFTER DELETE ON projects BEGIN
      DELETE FROM project_memory_claims WHERE path=OLD.path;
    END;
    CREATE INDEX IF NOT EXISTS idx_project_memory_successor ON project_memory_provenance(superseded_by) WHERE superseded_by IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS project_memory_provenance_delete AFTER DELETE ON memories BEGIN
      DELETE FROM project_memory_provenance WHERE memory_id=OLD.id;
      UPDATE project_memory_provenance SET superseded_by=NULL WHERE superseded_by=OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS project_memory_provenance_project_remove AFTER DELETE ON projects BEGIN
      UPDATE memories SET source_task_id=NULL
      WHERE scope='project' AND project_path=OLD.path AND id IN (SELECT memory_id FROM project_memory_provenance);
      UPDATE project_memory_provenance SET evidence=CASE WHEN json_extract(evidence,'$.historicalCheck') IS NOT NULL
        THEN json_remove(evidence,'$.sources') END, evidence_owner=NULL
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
  `);
  // Keep both indexes on the same lifecycle. Existing edit/delete triggers
  // invalidate the entire search row, including on older installations.
  const columns = new Set((db.prepare("PRAGMA table_info(memory_search_rows)").all() as { name: string }[]).map(c => c.name));
  if (!columns.has("embedding_model")) db.exec("ALTER TABLE memory_search_rows ADD COLUMN embedding_model TEXT");
  if (!columns.has("embedding")) db.exec("ALTER TABLE memory_search_rows ADD COLUMN embedding BLOB");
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
  backfillProjectMemoryClaims(db);
  const unindexed = "NOT EXISTS (SELECT 1 FROM memory_search_rows s WHERE s.memory_id = memories.id AND s.version = ?)";
  const first = db.prepare(`${MEMORY_SELECT} WHERE ${unindexed} ORDER BY id LIMIT 128`);
  const next = db.prepare(`${MEMORY_SELECT} WHERE id > ? AND ${unindexed} ORDER BY id LIMIT 128`);
  const index = memoryIndexer(db);
  let cursor: string | null = null;
  while (true) {
    const batch = (cursor === null
      ? first.all(MEMORY_SEARCH_INDEX_VERSION)
      : next.all(cursor, MEMORY_SEARCH_INDEX_VERSION)) as StoredMemoryRow[];
    if (!batch.length) break;
    for (const row of batch) index.single(parseMemoryRow(row));
    cursor = batch[batch.length - 1].id;
  }
}

function initVectorPartitions(db: Database.Database) {
  // A NULL leaf is the durable work queue. The trigger runs on direct SQL
  // edits and on writes by older daemons that know only the lexical index.
  const invalidate = `
    UPDATE memory_vector_nodes SET dirty=1
      WHERE id=(SELECT leaf FROM memory_vector_entries WHERE memory_id=OLD.memory_id);
    DELETE FROM memory_vector_entries WHERE memory_id=OLD.memory_id;`;
  const enqueue = `
    INSERT INTO memory_vector_entries(memory_id,scope,owner)
      SELECT id,scope,COALESCE(project_path,bot_id,'') FROM memories WHERE id=NEW.memory_id
        AND NOT EXISTS (SELECT 1 FROM project_memory_provenance WHERE memory_id=NEW.memory_id AND superseded_at IS NOT NULL)
      ON CONFLICT(memory_id) DO UPDATE SET scope=excluded.scope,owner=excluded.owner,leaf=NULL;`;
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
    CREATE TRIGGER IF NOT EXISTS vector_entry_insert AFTER INSERT ON memory_search_rows BEGIN
      ${enqueue}
    END;
    CREATE TRIGGER IF NOT EXISTS vector_entry_change AFTER UPDATE OF embedding,embedding_model ON memory_search_rows BEGIN
      ${invalidate}
      ${enqueue}
    END;
    CREATE TRIGGER IF NOT EXISTS vector_entry_delete AFTER DELETE ON memory_search_rows BEGIN
      ${invalidate}
    END;
  `);
}

/** Upgrade already-reviewed entries only. An exact canonical generated
 * sentence, approved provenance and no user edits are all required. */
function backfillProjectMemoryClaims(db: Database.Database) {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM project_memory_claims_migrations WHERE version=1").get()) return;
    const vocabulary = projectMemoryVocabulary();
    const rows = db.prepare(`SELECT m.id,m.project_path AS path,m.content
      FROM project_memory_provenance p JOIN memories m ON m.id=p.memory_id
      JOIN projects pr ON pr.path=m.project_path
      WHERE m.scope='project' AND m.bot_id IS NULL AND p.evidence_owner IS NOT NULL
        AND json_type(p.evidence,'$.edited')='false' AND json_array_length(p.evidence,'$.sources')>0
        AND json_type(p.evidence,'$.historicalCheck') IS NULL AND p.memory_id>?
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
    }
    db.prepare("INSERT INTO project_memory_claims_migrations(version) VALUES (1)").run();
  }).immediate();
}
