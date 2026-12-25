import type Database from "better-sqlite3";
import type { ReasoningEffort, BotApprovalMode } from "@myagent/protocol-sdk";

// Unlinked local profiles stay local. An account-bound profile is visible only
// while that exact relay and user are active, including after token expiry.
export const VISIBLE_BOT = "NOT IN (SELECT bot_id FROM bot_cloud_state WHERE owner <> 'desktop' AND owner IS NOT ?)";
// 旧表 expert_id 有 NOT NULL 约束。空串仅存在于 SQLite，业务层统一使用 null。
export const BOT_SELECT = `SELECT id, name, avatar, NULLIF(expert_id, '') AS expert_id, legacy_expert_id, persona,
  preferred_model_id, reasoning_effort, COALESCE(NULLIF(agent_runner, ''), 'builtin') AS agent_runner,
  directory, project_path, enabled, approval_mode, created_by, created_at, updated_at FROM bots`;

export interface BotRow {
  id: string;
  name: string;
  avatar: string;
  expert_id: string | null;
  legacy_expert_id?: string | null;
  persona: string;
  preferred_model_id: string | null;
  reasoning_effort?: ReasoningEffort;
  agent_runner?: "builtin" | "codex" | "claude" | "gemini" | "kimi";
  directory: string;
  project_path: string | null;
  enabled: number;
  approval_mode: BotApprovalMode;
  created_by: string;
  created_at: number;
  updated_at: number;
}

/** 部分本机 CLI 续聊只接收新消息。身份变更后用本地聊天记录重新建立上下文。 */
export function clearBotCliSessions(db: Database.Database, id: string) {
  db.prepare("UPDATE chat_sessions SET cli_sessions = NULL WHERE bot_id = ?").run(id);
}
