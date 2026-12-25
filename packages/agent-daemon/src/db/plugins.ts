import type Database from "better-sqlite3";

export interface PluginRow {
  id: string;
  name: string;
  version: string;
  description: string;
  expert_ids: string;
  files: string;
  source: string;
  enabled: number;
  created_at: number;
}

export function createPluginsRepository(db: Database.Database) {
  function upsertPlugin(row: { id: string; name: string; version: string; description: string; expertIds: string[]; files: string[]; source: string }) {
    db
      .prepare(
        `INSERT INTO plugins (id, name, version, description, expert_ids, files, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name, version = excluded.version, description = excluded.description,
           expert_ids = excluded.expert_ids, files = excluded.files, source = excluded.source`
      )
      .run(row.id, row.name, row.version, row.description, JSON.stringify(row.expertIds), JSON.stringify(row.files), row.source, Date.now());
  }

  function getPlugin(id: string): PluginRow | undefined {
    return db.prepare("SELECT * FROM plugins WHERE id = ?").get(id) as PluginRow | undefined;
  }

  function listPlugins(): PluginRow[] {
    return db.prepare("SELECT * FROM plugins ORDER BY created_at ASC").all() as PluginRow[];
  }

  function setPluginEnabled(id: string, enabled: boolean): boolean {
    return db.prepare("UPDATE plugins SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id).changes > 0;
  }

  function deletePlugin(id: string): boolean {
    return db.prepare("DELETE FROM plugins WHERE id = ?").run(id).changes > 0;
  }

  return { upsertPlugin, getPlugin, listPlugins, setPluginEnabled, deletePlugin };
}
