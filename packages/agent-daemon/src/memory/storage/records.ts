import { hash } from "node:crypto";
import path from "node:path";
import { MemoryTextSchema, type MemoryCategory, type ProjectMemoryProvenance } from "@myagent/protocol-sdk";

export const ELIGIBLE_MEMORY = "quarantined=0 AND memory_state='active' AND (valid_until IS NULL OR valid_until>unixepoch('subsec')*1000)";
export const ACTIVE_MEMORY = ELIGIBLE_MEMORY + " AND NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=memories.id AND e.superseded_at IS NOT NULL)";

// Use identical eligibility, scope and incompatibility checks in the
// list, model context and the final resolution transaction.
export const MEMORY_OPPOSITION = `project_memory_claims c LEFT JOIN project_memory_provenance cp ON cp.memory_id=c.memory_id
      JOIN project_memory_claims other ON other.path=c.path AND other.group_key=c.group_key AND other.memory_id!=c.memory_id
      LEFT JOIN project_memory_provenance op ON op.memory_id=other.memory_id
      JOIN memories om ON om.id=other.memory_id AND om.scope='project' AND om.project_path=c.path AND om.bot_id IS NULL AND om.owner_id=memories.owner_id
      WHERE c.memory_id=memories.id AND memories.scope='project' AND memories.project_path=c.path AND memories.bot_id IS NULL
        AND om.quarantined=0 AND om.memory_state='active' AND (om.valid_until IS NULL OR om.valid_until>unixepoch('subsec')*1000)
        AND memories.memory_state='active' AND (memories.valid_until IS NULL OR memories.valid_until>unixepoch('subsec')*1000)
        AND COALESCE(cp.evidence_owner,memories.owner_id)=COALESCE(op.evidence_owner,om.owner_id) AND cp.superseded_at IS NULL AND op.superseded_at IS NULL AND (
          (c.kind='incident' AND other.kind='incident' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='decision' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='ruled-out' AND c.value=other.value) OR
          (c.kind='ruled-out' AND other.kind='decision' AND c.value=other.value))`;
export const MEMORY_CONFLICT = `(SELECT c.topic FROM ${MEMORY_OPPOSITION} LIMIT 1)`;

const memoryProjection = `
  SELECT memories.id, memories.scope, project_path AS projectPath, bot_id AS botId, content,
    created_at AS createdAt, updated_at AS updatedAt, source, pinned, memory_state AS state, valid_until AS validUntil,
    source_task_id AS sourceTaskId, source_session_id AS sourceSessionId,
    category, importance, access_count AS accessCount, last_accessed_at AS lastAccessedAt,
    (SELECT evidence FROM project_memory_provenance WHERE memory_id=memories.id) AS evidenceJson,
    (SELECT superseded_at FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededAt,
    (SELECT superseded_by FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededBy,
    ${MEMORY_CONFLICT} AS conflictTopic`;

export const MEMORY_SELECT = `${memoryProjection} FROM memories`;

// Keep the supplied IDs outermost even on a freshly imported database with
// no sqlite_stat1. With "WHERE id IN (...)" the planner can walk the entire
// owner/scope index before testing each result against a tiny candidate set.
export const MEMORY_BY_ID = `${memoryProjection} FROM requested
  CROSS JOIN memories ON memories.id=requested.memory_id`;
export const MEMORY_FROM_IDS = `WITH requested(memory_id) AS (SELECT value FROM json_each(?)) ${MEMORY_BY_ID}`;

export interface MemoryRow {
  id: string;
  scope: "global" | "project" | "bot";
  projectPath: string | null;
  botId: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
  source: "manual" | "automatic";
  pinned: boolean;
  sourceTaskId: string | null;
  sourceSessionId: string | null;
  provenance?: ProjectMemoryProvenance;
  state?: "active" | "disabled" | "stale";
  validUntil?: number;
  category?: MemoryCategory;
  importance?: number;
  accessCount?: number;
  lastAccessedAt?: number;
}

export type StoredMemoryRow = Omit<MemoryRow, "pinned" | "category" | "importance" | "accessCount" | "lastAccessedAt"> & {
  pinned: number;
  category?: MemoryCategory | null;
  importance?: number | null;
  accessCount?: number | null;
  lastAccessedAt?: number | null;
  evidenceJson: string | null;
  supersededAt: number | null;
  supersededBy: string | null;
  conflictTopic: string | null;
};
export type MemoryScopeInput = Pick<MemoryRow, "scope"> & Partial<Pick<MemoryRow, "projectPath" | "botId">>;
export type MemoryIdentity = Pick<MemoryRow, "scope" | "projectPath" | "botId"> & { scopeId: string; ownerId: string };

export function parseMemoryRow({
  evidenceJson, supersededAt, supersededBy, conflictTopic, state, validUntil,
  category, importance, accessCount, lastAccessedAt, ...row
}: StoredMemoryRow): MemoryRow {
  let provenance: ProjectMemoryProvenance = {};
  if (evidenceJson && row.scope === "project") {
    try {
      const parsed = JSON.parse(evidenceJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) provenance = parsed;
    } catch { /* malformed historical metadata does not affect the memory body */ }
  }
  if (supersededAt !== null) Object.assign(provenance, { supersededAt, supersededBy });
  if (conflictTopic) provenance.conflict = { topic: conflictTopic, state: "unresolved" };
  const effective = validUntil != null && validUntil <= Date.now() ? "stale" : state;
  return {
    ...row,
    ...(effective && effective !== "active" && { state: effective }),
    ...(validUntil != null && { validUntil }),
    ...(category && category !== "general" && { category }),
    ...(typeof importance === "number" && Number.isFinite(importance) && importance !== 0.5 && { importance }),
    ...(typeof accessCount === "number" && accessCount > 0 && { accessCount }),
    ...(lastAccessedAt != null && { lastAccessedAt }),
    pinned: row.pinned === 1,
    ...(Object.keys(provenance).length ? { provenance } : {})
  };
}

// Preserve old device-local partition keys. Account keys cannot collide with
// absolute paths or Bot identifiers (the prefix is reserved below).
export const ACCOUNT_PARTITION_PREFIX = "@ocira/";
export function memoryPartition(ownerId: string, value: string): string {
  return ownerId === "desktop" ? value : ACCOUNT_PARTITION_PREFIX + ownerId + "/" + value;
}

export function memoryIdentity(row: MemoryScopeInput, ownerId = "desktop"): MemoryIdentity {
  if (!ownerId || ownerId.includes("/")) throw new Error("无法确认记忆身份");
  const projectPath = row.projectPath ?? null;
  const botId = row.botId ?? null;
  if (row.scope === "global" && projectPath === null && botId === null) {
    return { scope: "global", projectPath: null, botId: null, ownerId, scopeId: memoryPartition(ownerId, "") };
  }
  if (row.scope === "project" && botId === null && projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) {
    const canonical = path.resolve(projectPath);
    return { scope: "project", projectPath: canonical, botId: null, ownerId, scopeId: memoryPartition(ownerId, canonical) };
  }
  if (row.scope === "bot" && projectPath === null && botId && botId === botId.trim() && !botId.startsWith(ACCOUNT_PARTITION_PREFIX) && !botId.includes("\0")) {
    return { scope: "bot", projectPath: null, botId, ownerId, scopeId: memoryPartition(ownerId, botId) };
  }
  throw new Error("记忆作用域与项目或 Bot 标识不匹配");
}

export function memoryContextIdentities(projectPath?: string, botId?: string, ownerId = "desktop"): MemoryIdentity[] {
  const scopes = [memoryIdentity({ scope: "global" }, ownerId)];
  if (projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) scopes.push(memoryIdentity({ scope: "project", projectPath }, ownerId));
  if (botId && botId === botId.trim() && !botId.startsWith(ACCOUNT_PARTITION_PREFIX) && !botId.includes("\0")) scopes.push(memoryIdentity({ scope: "bot", botId }, ownerId));
  return scopes;
}

export function memoryContent(content: string): string {
  const text = content.trim();
  if (!text) throw new Error("记忆内容不能为空");
  return MemoryTextSchema.parse(text);
}

export function memoryContentKey(content: string): string {
  // No plaintext tombstones. Keep strict scope and punctuation so semantically different facts aren't merged.
  const normalized = content.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
  return hash("sha256", normalized, "hex");
}
