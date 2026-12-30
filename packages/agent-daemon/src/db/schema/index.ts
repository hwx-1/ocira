import type Database from "better-sqlite3";
import { initializeMemory } from "../../memory/storage/schema.js";
import { memoryMigrationProgress } from "../../system/startup-diagnostic.js";
import { PluginRegistryStore } from "../../plugin-registry/store.js";
import { communicationTables, historyTables } from "./communication.js";
import { conversationApprovalTables, executionTables } from "./execution.js";
import { usageTables, toolCallTables, migrateUsage } from "./usage.js";
import { modelTables, migrateModels } from "./models.js";
import { taskTables, migrateTaskExecution, migrateTaskArchive, migrateTaskOptions } from "./tasks.js";
import { authTables } from "./auth.js";
import { jobTables } from "./jobs.js";
import { projectTables } from "./projects.js";
import { attachmentTables } from "./attachments.js";
import { pluginTables, migratePlugins } from "./plugins.js";
import { chatTables, migrateChatSessions, migrateChatMessages } from "./chat.js";
import { botTables, migrateBotRunner, migrateBotProfiles, backfillBotProfiles } from "./bots.js";
import { groupTables, migrateGroups } from "./groups.js";
import { boardTables } from "./board.js";
import { followUpTables, migrateFollowUps } from "./follow-ups.js";
import { workerTables, workerAuditTables, migrateWorkers } from "./workers.js";
import { mailboxTables, migrateMailbox } from "./mailbox.js";
import { runTables, migrateRuns } from "./runs.js";
import { automationTables, migrateAutomationSchedule, migrateAutomationGroup } from "./automations.js";
import { botRunTables, migrateBotRuns } from "./bot-runs.js";
import { botAlertTables, migrateBotAlerts } from "./bot-alerts.js";
import { webhookTables, migrateWebhooks } from "./webhooks.js";
import { migrateReferences } from "./references.js";
import { initializeProjectConversations } from "./project-conversations.js";

/** Called inside one transaction. Legacy tables need their new columns before related indexes and backfills. */
export function initializeSchema(db: Database.Database, homeDir: string) {
  db.exec([
    communicationTables, executionTables, usageTables, modelTables, taskTables,
    authTables, jobTables, projectTables, attachmentTables,
    pluginTables, chatTables, botTables, groupTables,
    boardTables, followUpTables, toolCallTables, workerTables,
    mailboxTables, workerAuditTables, runTables, automationTables,
    botRunTables, botAlertTables, webhookTables, conversationApprovalTables,
  ].join("\n"));

  migrateReferences(db);
  migrateModels(db);
  migrateTaskExecution(db);
  initializeMemory(db, memoryMigrationProgress());
  migrateUsage(db);
  migrateTaskArchive(db);
  migrateChatSessions(db);
  migrateGroups(db);
  migrateAutomationSchedule(db);
  migrateBotRunner(db);
  initializeProjectConversations(db);
  migrateChatMessages(db);
  migratePlugins(db);
  migrateFollowUps(db);
  migrateTaskOptions(db);
  migrateWorkers(db);
  migrateRuns(db);
  const botCols = migrateBotProfiles(db);
  migrateBotAlerts(db);
  migrateBotRuns(db);
  migrateAutomationGroup(db);
  migrateWebhooks(db);
  backfillBotProfiles(db, homeDir, botCols);
  migrateMailbox(db);
  db.exec(historyTables);

  // The plugin registry creates its tables on this same connection.
  return new PluginRegistryStore(db);
}
