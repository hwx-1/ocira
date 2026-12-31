import type { GroupBoardTaskView, MailboxMessage, TaskModelChoice, WorkerInfo, WorkerInstruction } from "@myagent/protocol-sdk";
import type { BotRow, GroupBoardTaskRow, MailboxMessageRow, WorkerRow } from "../../db/sqlite.js";
import type { TurnTiming } from "../../context/turn-timing.js";
import type { PtySandboxRunner } from "../../sandbox/pty-runner.js";
import type { WorkerCliRuntime } from "../../workers/cli-runtime.js";
import type { BackgroundJobManager } from "../../sandbox/background-jobs.js";
import type { KeepAwake } from "../../system/keep-awake.js";
import type { ProjectGuidanceStore } from "../../system/project-guidance.js";
import type { LocalSkillScanOptions } from "../../skills/local-skills.js";
import type { MemoryCandidateStore } from "../../memory/candidates.js";
import type { AutoCaptureTurnInput } from "../../memory/pipeline/service.js";
import type { CreateMemoryToolsOptions, MemoryToolBundle } from "../../memory/tools.js";
import type { MemorySummaries } from "../../system/memory-summaries.js";
import type { SnapshotStore } from "../../system/remote-sync.js";

export interface MailboxInput {
  fromWorkerId?: string | null;
  to: string;
  type: string;
  subject?: string;
  body?: string;
  priority?: number;
  delivery?: "queue" | "immediate";
  requestId?: string | null;
}

export interface InstructionInput {
  admission?: import("../../db/command-receipts.js").Admission;
  desktopOwner?: string;
  prompt: string;
  followUpTaskId?: string;
  returnAttemptId?: string;
  source?: "user" | "coordinator" | "run";
  requestId?: string | null;
  expertId?: string;
  attachmentIds?: string[];
  modelChoice?: TaskModelChoice;
  actor?: string;
}

export interface BoardMessage {
  groupId: string;
  threadId?: string | null;
  sender: "bot" | "system";
  botId: string | null;
  content: string;
  taskId: string | null;
  meta: Record<string, unknown>;
}

/** Daemon integrations used by tasks. Each module selects just the operations it needs. */
export interface TaskHost {
  readonly collab?: import("../../git/collab-intent.js").CollabTurns;
  readonly appendGroupBoardMessage: (row: BoardMessage) => void;
  readonly askFromTask: (taskId: string, question: string, subject?: string) => { messageId: number; delivered: boolean; hint: string };
  readonly boardTaskView: (row: GroupBoardTaskRow) => GroupBoardTaskView;
  readonly broadcast: (event: Record<string, unknown>, recordedSeq?: number) => void;
  readonly desktopBrowser: (owner: string, taskId: string) => { active(): boolean; openUrl(url: string): void } | undefined;
  readonly openMcpOAuth?: (owner: string, info: { serverName: string; url: string; endpoint: string }) => void;
  readonly closeMcpOAuth?: (owner: string, info: { serverName: string; endpoint: string }) => void;
  readonly busyGroupBotIds: (groupId: string) => Set<string>;
  readonly cliRuntime: WorkerCliRuntime;
  readonly completeMemoryCapture: (capture: () => number) => void;
  readonly createMemoryTools?: (options: CreateMemoryToolsOptions) => MemoryToolBundle | undefined;
  readonly scheduleAutoCapture?: (input: AutoCaptureTurnInput) => void;
  readonly emit: (event: Record<string, unknown>) => void;
  readonly emitBoardUpdated: (task: GroupBoardTaskRow) => void;
  readonly emitWorkerStatus: (workerId: string) => void;
  readonly groupTasks: Map<string, { groupId: string; threadId?: string | null; botId: string }>;
  readonly groupTaskStartedNodes: Map<string, Set<string>>;
  readonly hasOnlineClients: () => boolean;
  readonly instructWorker: (workerId: string, input: InstructionInput) => Promise<{
    instruction: WorkerInstruction;
    position: number;
    duplicated: boolean;
  }>;
  readonly isGroupBoardTask: (taskId: string) => boolean;
  readonly jobManager: BackgroundJobManager;
  readonly keepAwake: KeepAwake;
  readonly localSkillScanOptions: (extra?: { workspacePath?: string; bot?: BotRow }) => LocalSkillScanOptions;
  readonly mailboxView: (row: MailboxMessageRow) => MailboxMessage;
  readonly memoryCandidatesForOwner: () => MemoryCandidateStore;
  readonly parseSkillIds: (raw: unknown) => string[];
  readonly pluginRuntimeReady: Promise<{ started: string[]; errors: Array<{ pluginId: string; error: string }> } | { error: string }>;
  readonly projectGuidance: ProjectGuidanceStore;
  readonly ptyRunner: PtySandboxRunner;
  readonly publishTiming: (kind: "task" | "group", sample: TurnTiming, status: "done" | "cancelled" | "error" | "waiting") => void;
  readonly requireBot: (botId: string) => BotRow;
  readonly requireWorker: (workerId: string) => WorkerRow;
  readonly resolveWorkerWaiters: (workerId: string, outcome: "turn_complete" | "exit") => void;
  readonly scheduleBoardAutoDispatch: (groupId: string, reason: string, delayMs?: number) => void;
  readonly scheduleRowsChanged: (taskId?: string, removed?: boolean) => void;
  readonly sendMailbox: (input: MailboxInput) => { messages: MailboxMessage[]; duplicated: boolean };
  readonly summaries: MemorySummaries | undefined;
  readonly dispatchQuestion: (mailId: number) => Promise<{ queued: boolean; taskId?: string }>;
  readonly taskSnapshots: SnapshotStore;
  readonly waitForWorker: (workerId: string, kind: "turn_complete" | "exit", timeoutMs: number) => Promise<"turn_complete" | "exit" | "timed_out">;
  readonly workerCurrentInstruction: Map<string, number>;
  readonly workerStarting: Set<string>;
  readonly workerView: (row: WorkerRow) => WorkerInfo;
}
