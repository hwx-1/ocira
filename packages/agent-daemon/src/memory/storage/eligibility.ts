import type Database from "better-sqlite3";
import { ACCOUNT_PARTITION_PREFIX } from "./records.js";

// Keep originals byte-for-byte when a previous or newer engine left a scope
// or evidence structure that this version cannot authorize. Only trusted SQL
// fragments are interpolated. An invalid JSON blob never reaches json_each.
const unknownScope = (row: string) => `NOT (
  (${row}.scope='global' AND ${row}.project_path IS NULL AND ${row}.bot_id IS NULL)
  OR (${row}.scope='project' AND ${row}.bot_id IS NULL AND ${row}.project_path IS NOT NULL
    AND instr(${row}.project_path,char(0))=0 AND ${process.platform === "win32"
      ? `(${row}.project_path GLOB '[a-zA-Z]:[\\/]*' OR substr(${row}.project_path,1,2)='\\\\')`
      : `substr(${row}.project_path,1,1)='/'`})
  OR (${row}.scope='bot' AND ${row}.project_path IS NULL AND ${row}.bot_id IS NOT NULL
    AND length(trim(${row}.bot_id))>0 AND ${row}.bot_id=trim(${row}.bot_id)
    AND instr(${row}.bot_id,char(0))=0 AND ${row}.bot_id NOT GLOB '${ACCOUNT_PARTITION_PREFIX}*')
) OR ${row}.source NOT IN ('manual','automatic')`;

const unknownEvidence = (value: string) => `CASE
  WHEN ${value} IS NULL THEN 0
  WHEN NOT json_valid(${value}) THEN 1
  WHEN json_type(${value})!='object' THEN 1
  WHEN json_type(${value},'$.edited') NOT IN ('true','false') THEN 1
  WHEN json_type(${value},'$.sources')!='array' THEN 1
  WHEN json_type(${value},'$.historicalCheck')!='text' THEN 1
  ELSE EXISTS(SELECT 1 FROM json_each(${value}) WHERE key NOT IN ('edited','sources','historicalCheck')) END`;

export function initializeEligibility(db: Database.Database, first: boolean) {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memory_unknown_scope_insert AFTER INSERT ON memories
      WHEN ${unknownScope("NEW")} BEGIN UPDATE memories SET quarantined=1 WHERE id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS memory_unknown_scope_update AFTER UPDATE OF scope,project_path,bot_id,source ON memories
      WHEN ${unknownScope("NEW")} BEGIN UPDATE memories SET quarantined=1 WHERE id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS memory_unknown_evidence_insert AFTER INSERT ON project_memory_provenance
      WHEN ${unknownEvidence("NEW.evidence")} BEGIN UPDATE memories SET quarantined=1 WHERE id=NEW.memory_id; END;
    CREATE TRIGGER IF NOT EXISTS memory_unknown_evidence_update AFTER UPDATE OF evidence ON project_memory_provenance
      WHEN ${unknownEvidence("NEW.evidence")} BEGIN UPDATE memories SET quarantined=1 WHERE id=NEW.memory_id; END;
    CREATE TRIGGER IF NOT EXISTS memory_eligibility_change AFTER UPDATE OF quarantined,memory_state,valid_until ON memories BEGIN
      DELETE FROM memory_search_rows WHERE memory_id=NEW.id;
      INSERT OR IGNORE INTO memory_index_pending(memory_id) VALUES(NEW.id);
    END;
  `);
  if (first) {
    db.exec(`UPDATE memories SET quarantined=1 WHERE ${unknownScope("memories")};
      UPDATE memories SET quarantined=1 WHERE id IN (
        SELECT memory_id FROM project_memory_provenance WHERE ${unknownEvidence("evidence")}
      );`);
  }
}
