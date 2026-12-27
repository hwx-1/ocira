import type Database from "better-sqlite3";
import type { ReasoningEffort, BotApprovalMode } from "@myagent/protocol-sdk";
import { botCloudOwner } from "../../system/bot-identity.js";
import { VISIBLE_BOT, BOT_SELECT, type BotRow, clearBotCliSessions } from "./records.js";
import type { MemoryStore } from "../../memory/storage/store.js";

export function createBotsRepository(
  db: Database.Database,
  memory: Pick<MemoryStore, "deleteMemoriesByBot">
) {
  function createBot(row: {
    id: string;
    name: string;
    avatar: string;
    expertId?: string | null;
    legacyExpertId?: string | null;
    persona: string;
    preferredModelId: string | null;
    reasoningEffort?: ReasoningEffort;
    agentRunner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
    directory: string;
    projectPath?: string | null;
    enabled?: boolean;
    approvalMode?: BotApprovalMode;
    createdBy?: string;
    cloudVersion?: string;
  }) {
    const now = Date.now();
    db.transaction(() => {
      const owner = botCloudOwner();
      db.prepare("INSERT INTO bot_cloud_state (bot_id,owner,version) VALUES (?,?,?)")
        .run(row.id, owner ?? "desktop", row.cloudVersion ?? null);
      db.prepare(`INSERT INTO bots
        (id, name, avatar, expert_id, legacy_expert_id, persona, preferred_model_id, reasoning_effort, agent_runner, directory, project_path, enabled, approval_mode, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          row.id, row.name, row.avatar, row.expertId?.trim() || "", row.expertId?.trim() ? null : row.legacyExpertId || null,
          row.persona, row.preferredModelId, row.preferredModelId ? row.reasoningEffort ?? "default" : "default",
          row.agentRunner ?? "builtin",
          row.directory, row.projectPath ?? null, row.enabled === false ? 0 : 1,
          row.approvalMode ?? "manual", row.createdBy ?? "owner", now, now
        );
    })();
  }

  function getBot(id: string): BotRow | undefined {
    return db.prepare(`${BOT_SELECT} WHERE id = ? AND id ${VISIBLE_BOT}`).get(id, botCloudOwner()) as BotRow | undefined;
  }

  function listBots(): BotRow[] {
    return db.prepare(`${BOT_SELECT} WHERE id ${VISIBLE_BOT} ORDER BY created_at ASC`).all(botCloudOwner()) as BotRow[];
  }

  function updateBot(id: string, patch: {
    name?: string;
    avatar?: string;
    expertId?: string | null;
    persona?: string;
    preferredModelId?: string | null;
    reasoningEffort?: ReasoningEffort;
    agentRunner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
    projectPath?: string | null;
    enabled?: boolean;
    approvalMode?: BotApprovalMode;
  }): boolean {
    const cur = getBot(id);
    if (!cur) return false;
    const modelId = patch.preferredModelId === undefined ? cur.preferred_model_id : patch.preferredModelId;
    const effort = modelId
      ? patch.reasoningEffort ?? (modelId === cur.preferred_model_id ? cur.reasoning_effort : undefined)
      : undefined;
    db
      .prepare(`UPDATE bots SET name = ?, avatar = ?, expert_id = ?, legacy_expert_id = ?, persona = ?, preferred_model_id = ?, reasoning_effort = ?, agent_runner = ?,
        project_path = ?, enabled = ?, approval_mode = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.name ?? cur.name,
        patch.avatar ?? cur.avatar,
        (patch.expertId === undefined ? cur.expert_id : patch.expertId?.trim()) || "",
        patch.expertId === undefined ? cur.legacy_expert_id : null,
        patch.persona ?? cur.persona,
        modelId, effort ?? "default",
        patch.agentRunner ?? cur.agent_runner ?? "builtin",
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        patch.approvalMode ?? cur.approval_mode,
        Date.now(),
        id
      );
    if (patch.expertId !== undefined || patch.persona !== undefined || (patch.name && patch.name !== cur.name)) {
      clearBotCliSessions(db, id);
    }
    return true;
  }

  // The inspector watches updatedAt. File contents remain in the Bot home.
  function touchBotFiles(id: string) {
    db.prepare("UPDATE bots SET updated_at = MAX(updated_at + 1, ?) WHERE id = ?").run(Date.now(), id);
  }

  function deleteBot(id: string): boolean {
    return db.transaction(() => {
      if (!getBot(id)) return false;
      db.prepare("UPDATE bot_cloud_state SET deleted=1, version=NULL WHERE bot_id=?").run(id);
      db.prepare("DELETE FROM group_members WHERE bot_id = ?").run(id);
      db.prepare("DELETE FROM bot_automations WHERE bot_id = ?").run(id);
      db.prepare("DELETE FROM chat_messages WHERE session_id IN (SELECT id FROM chat_sessions WHERE bot_id = ?)").run(id);
      db.prepare("DELETE FROM chat_sessions WHERE bot_id = ?").run(id);
      memory.deleteMemoriesByBot(id);
      // bot_runs 是审计记录：删除 Bot 后仍可追溯。
      return db.prepare("DELETE FROM bots WHERE id = ?").run(id).changes > 0;
    })();
  }

  return { createBot, getBot, listBots, updateBot, touchBotFiles, deleteBot };
}
