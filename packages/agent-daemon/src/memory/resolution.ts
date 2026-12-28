import { createHash } from "node:crypto";
import { MemoryConflictPreviewSchema, MemoryResolveConflictSchema, MemorySavedSchema } from "@myagent/protocol-sdk";
import type { DaemonDatabase } from "../db/sqlite.js";
import { MEMORY_OPPOSITION } from "./storage/records.js";
import { memoryWrite } from "./storage/receipts.js";

type OpposingRow = { id: string; revision: number; content: string; pinned: number };

function compare(storage: DaemonDatabase, id: string, revision: number) {
  const winner = storage.getMemory(id);
  if (!winner?.provenance?.conflict || winner.updatedAt !== revision || !winner.projectPath
      || !storage.getProject(winner.projectPath)) throw new Error("记忆或冲突已更新，请刷新后重新核对");
  const owner = storage.memory.currentOwner();
  const rows = storage.db.prepare(`SELECT om.id,om.updated_at AS revision,om.content,om.pinned
    FROM memories CROSS JOIN ${MEMORY_OPPOSITION}
    AND memories.id=? AND memories.owner_id=? AND memories.quarantined=0
    ORDER BY om.id LIMIT 101`).all(id, owner) as OpposingRow[];
  // Never present a truncated decision as a preview of the full change.
  if (rows.length > 100) throw new Error("冲突记录超过 100 条，请先逐条核对或限定适用范围");
  const alternatives = rows.map(row => ({ ...row, pinned: Boolean(row.pinned) }));
  const digest = createHash("sha256").update(JSON.stringify([
    owner, winner.projectPath, id, revision, winner.content, alternatives
  ])).digest("hex");
  return { winner, preview: MemoryConflictPreviewSchema.parse({ revision: digest, alternatives }) };
}

export function resolveMemoryConflict(storage: DaemonDatabase, params: unknown, sessionId?: string) {
  const input = MemoryResolveConflictSchema.parse(params);
  if (input.sessionId !== sessionId) throw new Error("账号已变化，请重新打开记忆管理");
  const group = () => compare(storage, input.id, input.expectedRevision);
  if (input.action === "preview") return storage.transaction(() => group().preview);
  const saved = memoryWrite(storage, "memory.v2.resolveConflict", input, () => {
    const { winner, preview } = group();
    if (preview.revision !== input.expectedGroupRevision) throw new Error("冲突组已更新，请刷新后重新核对");
    if (preview.alternatives.some(row => row.pinned)) throw new Error("已置顶记忆不能直接替代，请先核对并取消置顶");
    return storage.memory.keepProjectConclusion(winner, preview.alternatives);
  });
  if (!("id" in saved)) throw new Error("未能确认冲突处理结果");
  return MemorySavedSchema.parse({ id: saved.id, revision: saved.updatedAt });
}
