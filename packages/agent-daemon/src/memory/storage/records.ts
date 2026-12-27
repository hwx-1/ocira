import { createHash } from "node:crypto";
import path from "node:path";
import type { ProjectMemoryProvenance } from "@myagent/protocol-sdk";

export const ACTIVE_MEMORY = "NOT EXISTS (SELECT 1 FROM project_memory_provenance e WHERE e.memory_id=memories.id AND e.superseded_at IS NOT NULL)";

export const MEMORY_SELECT = `
  SELECT id, scope, project_path AS projectPath, bot_id AS botId, content,
    created_at AS createdAt, updated_at AS updatedAt, source, pinned,
    source_task_id AS sourceTaskId, source_session_id AS sourceSessionId,
    (SELECT evidence FROM project_memory_provenance WHERE memory_id=memories.id) AS evidenceJson,
    (SELECT superseded_at FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededAt,
    (SELECT superseded_by FROM project_memory_provenance WHERE memory_id=memories.id) AS supersededBy,
    (SELECT c.topic FROM project_memory_claims c JOIN project_memory_provenance cp ON cp.memory_id=c.memory_id
      JOIN project_memory_claims other ON other.path=c.path AND other.group_key=c.group_key AND other.memory_id!=c.memory_id
      JOIN project_memory_provenance op ON op.memory_id=other.memory_id
      JOIN memories om ON om.id=other.memory_id AND om.scope='project' AND om.project_path=c.path AND om.bot_id IS NULL
      WHERE c.memory_id=memories.id AND memories.scope='project' AND memories.project_path=c.path AND memories.bot_id IS NULL
        AND cp.superseded_at IS NULL AND op.superseded_at IS NULL AND (
          (c.kind='incident' AND other.kind='incident' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='decision' AND c.value!=other.value) OR
          (c.kind='decision' AND other.kind='ruled-out' AND c.value=other.value) OR
          (c.kind='ruled-out' AND other.kind='decision' AND c.value=other.value)) LIMIT 1) AS conflictTopic
  FROM memories`;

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
}

export type StoredMemoryRow = Omit<MemoryRow, "pinned"> & { pinned: number; evidenceJson: string | null; supersededAt: number | null; supersededBy: string | null; conflictTopic: string | null };
export type MemoryScopeInput = Pick<MemoryRow, "scope"> & Partial<Pick<MemoryRow, "projectPath" | "botId">>;
export type MemoryIdentity = Pick<MemoryRow, "scope" | "projectPath" | "botId"> & { scopeId: string };

export function parseMemoryRow({ evidenceJson, supersededAt, supersededBy, conflictTopic, ...row }: StoredMemoryRow): MemoryRow {
  let provenance: ProjectMemoryProvenance = {};
  if (evidenceJson && row.scope === "project") {
    try {
      const parsed = JSON.parse(evidenceJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) provenance = parsed;
    } catch { /* malformed historical metadata does not affect the memory body */ }
  }
  if (supersededAt !== null) Object.assign(provenance, { supersededAt, supersededBy });
  if (conflictTopic) provenance.conflict = { topic: conflictTopic, state: "unresolved" };
  return { ...row, pinned: row.pinned === 1, ...(Object.keys(provenance).length ? { provenance } : {}) };
}

export function memoryIdentity(row: MemoryScopeInput): MemoryIdentity {
  const projectPath = row.projectPath ?? null;
  const botId = row.botId ?? null;
  if (row.scope === "global" && projectPath === null && botId === null) {
    return { scope: "global", projectPath: null, botId: null, scopeId: "" };
  }
  if (row.scope === "project" && botId === null && projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) {
    const canonical = path.resolve(projectPath);
    return { scope: "project", projectPath: canonical, botId: null, scopeId: canonical };
  }
  if (row.scope === "bot" && projectPath === null && botId && botId === botId.trim() && !botId.includes("\0")) {
    return { scope: "bot", projectPath: null, botId, scopeId: botId };
  }
  throw new Error("记忆作用域与项目或 Bot 标识不匹配");
}

export function memoryContextIdentities(projectPath?: string, botId?: string): MemoryIdentity[] {
  const scopes = [memoryIdentity({ scope: "global" })];
  if (projectPath && !projectPath.includes("\0") && path.isAbsolute(projectPath)) scopes.push(memoryIdentity({ scope: "project", projectPath }));
  if (botId && botId === botId.trim() && !botId.includes("\0")) scopes.push(memoryIdentity({ scope: "bot", botId }));
  return scopes;
}

export function memoryContent(content: string): string {
  const clipped = Array.from(content.trim()).slice(0, 500).join("");
  if (!clipped) throw new Error("记忆内容不能为空");
  return clipped;
}

export function memoryContentKey(content: string): string {
  // No plaintext tombstones. Keep strict scope and punctuation so semantically different facts aren't merged.
  const normalized = content.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
  return createHash("sha256").update(normalized).digest("hex");
}
