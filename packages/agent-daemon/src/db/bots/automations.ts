import type Database from "better-sqlite3";
import type { BotRunStatus, BotTriggerType, BotWebhookFilter } from "@myagent/protocol-sdk";
import { botCloudOwner } from "../../system/bot-identity.js";
import { VISIBLE_BOT } from "./records.js";

export interface BotAutomationRow {
  id: string;
  bot_id: string;
  name: string;
  prompt: string;
  enabled: number;
  trigger_type: BotTriggerType;
  project_path: string | null;
  group_id: string | null;
  isolation: "worktree" | "local";
  schedule: string | null;
  timezone: string;
  run_at?: number | null;
  precheck_command?: string | null;
  precheck_timeout_sec?: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_run_status: BotRunStatus | null;
  webhook_token: string | null;
  webhook_signing_key: string | null;
  webhook_filter: string;
  require_signature: number;
  created_at: number;
  updated_at: number;
}

export function createAutomationsRepository(db: Database.Database) {
  function createBotAutomation(row: {
    id: string;
    botId: string;
    name: string;
    prompt: string;
    enabled: boolean;
    triggerType: BotTriggerType;
    projectPath: string | null;
    groupId?: string | null;
    isolation: "worktree" | "local";
    schedule: string | null;
    timezone: string;
    runAt?: number | null;
    precheckCommand?: string | null;
    precheckTimeoutSec?: number;
    nextRunAt: number | null;
    webhookToken: string | null;
    webhookSigningKey: string | null;
    webhookFilter: BotWebhookFilter;
    requireSignature: boolean;
  }): BotAutomationRow {
    const now = Date.now();
    db.prepare(`INSERT INTO bot_automations
      (id, bot_id, name, prompt, enabled, trigger_type, project_path, group_id, isolation, schedule, timezone,
       run_at, precheck_command, precheck_timeout_sec, next_run_at, webhook_token, webhook_signing_key, webhook_filter, require_signature, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.id, row.botId, row.name, row.prompt, row.enabled ? 1 : 0, row.triggerType,
        row.projectPath, row.groupId ?? null, row.isolation, row.schedule, row.timezone,
        row.runAt ?? null, row.precheckCommand ?? null, row.precheckTimeoutSec ?? 60, row.nextRunAt,
        row.webhookToken, row.webhookSigningKey, JSON.stringify(row.webhookFilter),
        row.requireSignature ? 1 : 0, now, now
      );
    return getBotAutomation(row.id)!;
  }

  function getBotAutomation(id: string): BotAutomationRow | undefined {
    return db.prepare("SELECT * FROM bot_automations WHERE id = ?").get(id) as BotAutomationRow | undefined;
  }

  function getBotAutomationByToken(token: string): BotAutomationRow | undefined {
    return db.prepare("SELECT * FROM bot_automations WHERE webhook_token = ?").get(token) as BotAutomationRow | undefined;
  }

  function listBotAutomations(botId?: string): BotAutomationRow[] {
    return db.prepare(`SELECT * FROM bot_automations WHERE bot_id ${VISIBLE_BOT}
      AND (? IS NULL OR bot_id = ?) ORDER BY created_at ASC`).all(botCloudOwner(), botId ?? null, botId ?? null) as BotAutomationRow[];
  }

  function listDueBotAutomations(now: number): BotAutomationRow[] {
    return db.prepare(`SELECT * FROM bot_automations
      WHERE bot_id ${VISIBLE_BOT} AND enabled = 1 AND (
        (trigger_type = 'schedule' AND next_run_at IS NOT NULL AND next_run_at <= ?)
        OR (trigger_type = 'once' AND run_at IS NOT NULL AND run_at <= ?)
      )
      ORDER BY COALESCE(next_run_at, run_at) ASC LIMIT 50`).all(botCloudOwner(), now, now) as BotAutomationRow[];
  }

  function updateBotAutomation(id: string, patch: {
    name?: string;
    prompt?: string;
    enabled?: boolean;
    projectPath?: string | null;
    groupId?: string | null;
    isolation?: "worktree" | "local";
    schedule?: string | null;
    timezone?: string;
    runAt?: number | null;
    precheckCommand?: string | null;
    precheckTimeoutSec?: number;
    nextRunAt?: number | null;
    webhookToken?: string | null;
    webhookSigningKey?: string | null;
    webhookFilter?: BotWebhookFilter;
    requireSignature?: boolean;
    lastRunAt?: number | null;
    lastRunStatus?: BotRunStatus | null;
  }): boolean {
    const cur = getBotAutomation(id);
    if (!cur) return false;
    db.prepare(`UPDATE bot_automations SET
      name = ?, prompt = ?, enabled = ?, project_path = ?, group_id = ?, isolation = ?, schedule = ?, timezone = ?,
      run_at = ?, precheck_command = ?, precheck_timeout_sec = ?,
      next_run_at = ?, webhook_token = ?, webhook_signing_key = ?, webhook_filter = ?, require_signature = ?,
      last_run_at = ?, last_run_status = ?, updated_at = ? WHERE id = ?`)
      .run(
        patch.name ?? cur.name,
        patch.prompt ?? cur.prompt,
        patch.enabled === undefined ? cur.enabled : patch.enabled ? 1 : 0,
        patch.projectPath === undefined ? cur.project_path : patch.projectPath,
        patch.groupId === undefined ? cur.group_id : patch.groupId,
        patch.isolation ?? cur.isolation,
        patch.schedule === undefined ? cur.schedule : patch.schedule,
        patch.timezone ?? cur.timezone,
        patch.runAt === undefined ? (cur.run_at ?? null) : patch.runAt,
        patch.precheckCommand === undefined ? (cur.precheck_command ?? null) : patch.precheckCommand,
        patch.precheckTimeoutSec === undefined ? (cur.precheck_timeout_sec ?? 60) : patch.precheckTimeoutSec,
        patch.nextRunAt === undefined ? cur.next_run_at : patch.nextRunAt,
        patch.webhookToken === undefined ? cur.webhook_token : patch.webhookToken,
        patch.webhookSigningKey === undefined ? cur.webhook_signing_key : patch.webhookSigningKey,
        patch.webhookFilter === undefined ? cur.webhook_filter : JSON.stringify(patch.webhookFilter),
        patch.requireSignature === undefined ? cur.require_signature : patch.requireSignature ? 1 : 0,
        patch.lastRunAt === undefined ? cur.last_run_at : patch.lastRunAt,
        patch.lastRunStatus === undefined ? cur.last_run_status : patch.lastRunStatus,
        Date.now(), id
      );
    return true;
  }

  function deleteBotAutomation(id: string): boolean {
    return db.prepare("DELETE FROM bot_automations WHERE id = ?").run(id).changes > 0;
  }

  return {
    createBotAutomation, getBotAutomation, getBotAutomationByToken, listBotAutomations,
    listDueBotAutomations, updateBotAutomation, deleteBotAutomation
  };
}
