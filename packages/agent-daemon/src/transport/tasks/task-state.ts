import type { BotMcpSession } from "../../mcp/bot-session.js";
import type { DagFailure, TaskInput, TaskCheckReceipt } from "@myagent/protocol-sdk";
import type { ExecutionStopSummary, ExecutionTelemetry } from "../../orchestrator/agent/governor.js";
import type { EphemeralAgentSwarm } from "../../orchestrator/ephemeral-swarm.js";
import type { WorktreeRevision } from "../../sandbox/git-worktree.js";
import type { WorkspaceChecks } from "../../orchestrator/workspace-checks.js";
import { Semaphore } from "../../system/semaphore.js";
import type { createDocumentOutput } from "../../documents/document-tools.js";
import { engineSettings } from "../../system/settings.js";

export interface ActiveTask {
  controller: AbortController;
  attemptId: string;
  started: boolean;
  preparationStarted?: boolean;
  /** History/log-only turns have no project setup, tools or automatic commit. */
  contextOnly?: boolean;
  fileBaseline?: import("../../delivery/evidence.js").FileBaseline;
  restoredDraft?: { before: import("../../orchestrator/workspace-evidence.js").Snapshot; needsRecheck: boolean; count: number };
  input?: TaskInput;
  remember?: { round: number; text: string; revision?: number };
  guidanceOwner?: string;
  memoryCandidate?: { revision: number; owner: string; projectCreatedAt: number };
  summaryOwner?: string;
  canSettleMemory?: () => boolean;
  canSaveExplicit?: () => boolean;
  delegationOwner: string;
  collaboratorOwner?: string;
  /** An interactive desktop dispatch for this round, including Bot/group workspaces. */
  localWorkspace?: boolean;
  finishReview?: Awaited<ReturnType<typeof import("../../git/turn-review.js").startTurnReview>>;
  externalOutput?: boolean;
  /** Only IDs live here. SQLite owns the editable pending text until consumption. */
  steeringIds?: Set<number>;
  /** Mid-run steering messages pushed from group chat into an active worker task. */
  groupSteering?: string[];
  botMcp?: BotMcpSession;
  delegation?: EphemeralAgentSwarm;
  workflow?: import("../../orchestrator/workflow/revisions.js").WorkflowEdits;
  workflowIdle?: (wait: () => Promise<void>) => Promise<void>;
  workflowParked?: boolean;
  transcript?: import("../../system/task-settlement.js").TurnTranscript;
  failure?: DagFailure;
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
  reported?: "completed" | "waiting_input" | "failed";
  checks?: WorkspaceChecks;
  verified?: TaskCheckReceipt[];
  checkedRevision?: WorktreeRevision;
  checksForMemoryOnly?: boolean;
  postFailed?: boolean;
}

export class TaskState {
  readonly delegatedSignals = new WeakMap<AbortSignal, AbortSignal>();
  /** 全局任务并发上限；超出的任务排队等待槽位（随设置页「速度」动态调整） */
  readonly taskSemaphore = new Semaphore(engineSettings.get().execution.maxConcurrentTasks);
  readonly taskDocuments: Map<string, ReturnType<typeof createDocumentOutput>> = new Map();
  readonly activeTasks = new Map<string, ActiveTask>();
  readonly resumingFollowUps = new Map<string, { cancelled: boolean }>();

  get busy() {
    return this.activeTasks.size > 0 || this.resumingFollowUps.size > 0;
  }

  isActive(taskId: string) {
    return this.activeTasks.has(taskId);
  }

  isBusy(taskId: string) {
    return this.isActive(taskId) || this.resumingFollowUps.has(taskId);
  }

  clearMemoryCandidates() {
    for (const entry of this.activeTasks.values()) entry.memoryCandidate = undefined;
  }
}
