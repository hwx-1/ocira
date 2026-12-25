import type Database from "better-sqlite3";

export interface PersistedEndpointRow {
  endpoint_id: string;
  logical_model_id: string;
  provider_type: "anthropic" | "openai-compatible" | "google" | "azure" | "bedrock" | "local-cli" | "official-cloud";
  base_url: string | null;
  actual_model_name: string;
  api_key: string;
  weight: number;
  enabled: number;
  extra_config: string | null;
  created_at: number;
}

export interface PersistedLogicalModelRow {
  id: string;
  display_name: string;
  capabilities: string;
  context_window: number;
  fallback_ids: string;
  created_at: number;
}

export function createModelsRepository(db: Database.Database) {
  function listLogicalModels(): PersistedLogicalModelRow[] {
    return db.prepare("SELECT * FROM logical_models ORDER BY created_at ASC").all() as PersistedLogicalModelRow[];
  }

  function upsertLogicalModel(row: Omit<PersistedLogicalModelRow, "created_at">) {
    db
      .prepare(
        `INSERT INTO logical_models (id, display_name, capabilities, context_window, fallback_ids, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           display_name = excluded.display_name,
           capabilities = excluded.capabilities,
           context_window = excluded.context_window,
           fallback_ids = excluded.fallback_ids`
      )
      .run(row.id, row.display_name, row.capabilities, row.context_window, row.fallback_ids, Date.now());
  }

  function deleteLogicalModel(id: string) {
    db.prepare("DELETE FROM logical_models WHERE id = ?").run(id);
  }

  function saveModelWithEndpoint(
    model: Omit<PersistedLogicalModelRow, "created_at">,
    endpoint: Omit<PersistedEndpointRow, "created_at">
  ) {
    db.transaction(() => {
      upsertLogicalModel(model);
      upsertEndpoint(endpoint);
    })();
  }

  function listPersistedEndpoints(): PersistedEndpointRow[] {
    return db.prepare("SELECT * FROM model_endpoints ORDER BY created_at ASC").all() as PersistedEndpointRow[];
  }

  function upsertEndpoint(row: Omit<PersistedEndpointRow, "created_at">) {
    const stmt = db.prepare(`
      INSERT INTO model_endpoints (
        endpoint_id, logical_model_id, provider_type, base_url, actual_model_name, api_key, weight, enabled, extra_config, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET
        logical_model_id = excluded.logical_model_id,
        provider_type = excluded.provider_type,
        base_url = excluded.base_url,
        actual_model_name = excluded.actual_model_name,
        api_key = excluded.api_key,
        weight = excluded.weight,
        enabled = excluded.enabled,
        extra_config = excluded.extra_config
    `);
    stmt.run(
      row.endpoint_id,
      row.logical_model_id,
      row.provider_type,
      row.base_url,
      row.actual_model_name,
      row.api_key,
      row.weight,
      row.enabled,
      row.extra_config,
      Date.now()
    );
  }

  function setEndpointEnabled(endpointId: string, enabled: boolean) {
    db.prepare("UPDATE model_endpoints SET enabled = ? WHERE endpoint_id = ?").run(enabled ? 1 : 0, endpointId);
  }

  function deleteEndpoint(endpointId: string) {
    db.prepare("DELETE FROM model_endpoints WHERE endpoint_id = ?").run(endpointId);
  }

  return {
    listLogicalModels, upsertLogicalModel, deleteLogicalModel, saveModelWithEndpoint,
    listPersistedEndpoints, upsertEndpoint, setEndpointEnabled, deleteEndpoint
  };
}
