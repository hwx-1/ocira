import type { ProjectMemoryProvenance, MemorySummarySource } from "@myagent/protocol-sdk";
import type { MemoryRow } from "../memory/storage/records.js";
import { daemonDb } from "../db/sqlite.js";
import { historySync } from "./history-sync.js";

function visibleTask(row: MemoryRow, id: string) {
  const task = daemonDb.getTask(id);
  return !!task && !task.archivedAt && !task.untrustedEvent && !task.groupId && !task.workerId && !task.parentTaskId
    && (row.scope === "project" ? task.workspacePath === row.projectPath : row.scope === "bot" && task.botId === row.botId)
    && historySync.canUseTask(id, task.createdAt);
}

function visibleChat(row: MemoryRow, id: string) {
  const chat = daemonDb.getChatSession(id);
  return !!chat && !chat.archivedAt && !chat.groupId && (row.scope === "bot" ? chat.botId === row.botId
    : !chat.botId && (chat.projectPath ?? null) === row.projectPath) && historySync.canUseConversation(id, chat.createdAt);
}

function source(row: MemoryRow, ref: MemorySummarySource): MemorySummarySource[] {
  if (!ref || typeof ref.id !== "string" || !Number.isSafeInteger(ref.turn) || ref.turn < 1 ||
      !Number.isSafeInteger(ref.completedAt) || ref.completedAt < 1) return [];
  const { id, turn, kind, completedAt } = ref;
  if (kind === "task") {
    if (!visibleTask(row, id) || !daemonDb.db.prepare("SELECT 1 FROM task_checkpoints WHERE task_id=? AND round=?").get(id, turn)) return [];
  } else if (kind !== "chat" || !visibleChat(row, id) ||
    !daemonDb.db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id=? AND role='user'").get(id, turn)) return [];
  const verifiedRevision = kind === "task" && row.provenance?.edited === false && row.provenance.historicalCheck
    && typeof ref.verifiedRevision === "string" && /^[a-f0-9]{40}$/iu.test(ref.verifiedRevision) ? ref.verifiedRevision : undefined;
  return [{ kind, id, turn, completedAt, ...(verifiedRevision && { verifiedRevision }) }];
}

/** Evidence is less durable than an explicitly accepted record. Never return
 * an unfiltered source identifier, proof for an edit, or an opaque JSON field. */
export function projectMemoryView(row: MemoryRow, owner: string, evidenceOwner?: string): MemoryRow {
  const { provenance: evidence, ...base } = row;
  const allowed = !evidenceOwner || evidenceOwner === owner;
  if (base.sourceTaskId && (!allowed || !visibleTask(row, base.sourceTaskId))) base.sourceTaskId = null;
  if (base.sourceSessionId && (!allowed || !visibleChat(row, base.sourceSessionId))) base.sourceSessionId = null;
  if (!evidence) return base;
  const provenance: ProjectMemoryProvenance = {};
  if (evidence.supersededAt != null) {
    provenance.supersededAt = evidence.supersededAt;
    provenance.supersededBy = evidence.supersededBy;
  }
  if (evidence.conflict) provenance.conflict = evidence.conflict;
  if (allowed) {
    if (typeof evidence.edited === "boolean") provenance.edited = evidence.edited;
    if (Array.isArray(evidence.sources)) {
      provenance.sources = evidence.sources.flatMap(ref => source(row, ref));
      if (base.sourceTaskId && !provenance.sources.some(ref => ref.kind === "task" && ref.id === base.sourceTaskId)) {
        base.sourceTaskId = null;
      }
    }
    if (!evidence.edited && evidence.historicalCheck) provenance.historicalCheck = evidence.historicalCheck;
  }
  return { ...base, ...(Object.keys(provenance).length ? { provenance } : {}) };
}
