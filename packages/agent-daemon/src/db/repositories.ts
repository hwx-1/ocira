import type Database from "better-sqlite3";
import type { MemoryStore } from "../memory/storage/store.js";
import { createModelsRepository } from "./models.js";
import { createUsageRepository } from "./usage.js";
import { createDagRepository } from "./tasks/dag.js";
import { createApprovalsRepository } from "./approvals.js";
import { createRoundsRepository } from "./tasks/rounds.js";
import { createTasksRepository } from "./tasks/tasks.js";
import { createTranscriptRepository } from "./tasks/transcript.js";
import { createLeasesRepository } from "./tasks/leases.js";
import { createEventsRepository } from "./tasks/events.js";
import { createFollowUpsRepository } from "./tasks/follow-ups.js";
import { createAuthRepository } from "./auth.js";
import { createJobsRepository } from "./jobs.js";
import { createProjectsRepository } from "./projects.js";
import { createProjectConversationsRepository } from "./project-conversations.js";
import { createAttachmentsRepository } from "./attachments.js";
import { createPluginsRepository } from "./plugins.js";
import { createMessagesRepository } from "./chat/messages.js";
import { createChatsRepository } from "./chat/sessions.js";
import { createBotOwnershipRepository } from "./bots/ownership.js";
import { createBotsRepository } from "./bots/profiles.js";
import { createAutomationsRepository } from "./bots/automations.js";
import { createBotChatsRepository } from "./bots/chats.js";
import { createBotRunsRepository } from "./bots/runs.js";
import { createWebhooksRepository } from "./bots/webhooks.js";
import { createGroupPlansRepository } from "./groups/plans.js";
import { createGroupRequestsRepository } from "./groups/requests.js";
import { createGroupsRepository } from "./groups/groups.js";
import { createGroupThreadsRepository } from "./groups/threads.js";
import { createGroupChangesRepository } from "./groups/message-changes.js";
import { createGroupMessagesRepository } from "./groups/messages.js";
import { createBoardRepository } from "./groups/board.js";
import { createBoardRecoveryRepository } from "./groups/recovery.js";
import { createProposalsRepository } from "./groups/proposals.js";
import { createDecisionsRepository } from "./groups/decisions.js";
import { createTaskEditsRepository } from "./tasks/edits.js";
import { createWorkersRepository } from "./workers/workers.js";
import { createInstructionsRepository } from "./workers/instructions.js";
import { createMailboxRepository } from "./workers/mailbox.js";
import { createWorkerAuditRepository } from "./workers/audit.js";
import { createRunsRepository } from "./runs/runs.js";
import { createRunTasksRepository } from "./runs/tasks.js";
import { createGitWorkspaceRepository } from "./git-workspace.js";

/** Every repository closes over the same connection. Only pass the operations needed by another domain. */
export function createRepositories(db: Database.Database, memory: MemoryStore) {
  const models = createModelsRepository(db);
  const usage = createUsageRepository(db);
  const dag = createDagRepository(db);
  const approvals = createApprovalsRepository(db);
  const rounds = createRoundsRepository(db);
  const tasks = createTasksRepository(db);
  const gitWorkspace = createGitWorkspaceRepository(db);
  const transcript = createTranscriptRepository(db);
  const leases = createLeasesRepository(db, tasks);
  const events = createEventsRepository(db, tasks);
  const followUps = createFollowUpsRepository(db, transcript);
  const auth = createAuthRepository(db);
  const jobs = createJobsRepository(db);
  const projects = createProjectsRepository(db);
  const projectConversations = createProjectConversationsRepository(db, projects);
  const attachments = createAttachmentsRepository(db);
  const plugins = createPluginsRepository(db);
  const messages = createMessagesRepository(db);
  const chats = createChatsRepository(db, projects, messages);
  const botOwnership = createBotOwnershipRepository(db);
  const bots = createBotsRepository(db, memory);
  const automations = createAutomationsRepository(db);
  const botChats = createBotChatsRepository(db);
  const botRuns = createBotRunsRepository(db);
  const webhooks = createWebhooksRepository(db);
  const groups = createGroupsRepository(db);
  const groupThreads = createGroupThreadsRepository(db);
  const groupRequests = createGroupRequestsRepository(db);
  const groupMessages = createGroupMessagesRepository(db, groupThreads);
  const groupChanges = createGroupChangesRepository(db);
  const board = createBoardRepository(db, groups, bots);
  const groupPlans = createGroupPlansRepository(db, groupMessages, board);
  const boardRecovery = createBoardRecoveryRepository(db, dag, board);
  const proposals = createProposalsRepository(db, board);
  const decisions = createDecisionsRepository(db);
  const taskEdits = createTaskEditsRepository(db, transcript, tasks, events, board);
  const workers = createWorkersRepository(db);
  const instructions = createInstructionsRepository(db);
  const mailbox = createMailboxRepository(db);
  const workerAudit = createWorkerAuditRepository(db);
  const runs = createRunsRepository(db);
  const runTasks = createRunTasksRepository(db);

  return {
    memory, models, usage, dag, approvals, rounds, tasks, transcript, leases, events, followUps,
    auth, jobs, projects, projectConversations, attachments, plugins, messages, chats, botOwnership,
    bots, automations, botChats, botRuns, webhooks, groups, groupThreads, groupPlans, groupRequests, groupMessages, groupChanges, board, boardRecovery,
    proposals, decisions, taskEdits, workers, instructions, mailbox, workerAudit, runs, runTasks,
    gitWorkspace
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
