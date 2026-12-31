import type Database from "better-sqlite3";
import type { ArtifactDeliveryMode, TaskModelChoice, SandboxMode, TurnCollaborationMode } from "@myagent/protocol-sdk";
import type { TaskTurnIntent } from "../../orchestrator/prompt-intent.js";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";

export interface TaskRoundExecution {
  prompt: string;
  /** Daemon-only provenance for resuming a question from the same desktop owner. Never an approval. */
  desktopOwner?: string;
  /** Clean user input for this round (without injected memory/directives/history). */
  rawPrompt?: string;
  /** Retain invocation IDs only. Re-resolve permission and content on edit. */
  skillIds?: string[];
  summonedBotId?: string;
  /** Daemon-owned public message boundary, never derived from model output. */
  groupBeforeMessageId?: number;
  groupBoardMode?: boolean;
  groupRequestId?: number;
  groupStepKind?: import("../groups/plans.js").GroupStepKind;
  groupEnvironment?: { command?: string };
  /** Host-bound obligations only. No live execution authority is persisted. */
  deliveryContract?: import("../../delivery/contract.js").DeliveryContract;
  disableDocumentOutput?: boolean;
  /** Persist the decision made before mixing in memory and history, including across queue recovery. */
  turnIntent?: TaskTurnIntent;
  /** Explicit Codex-aligned collaboration mode requested for this round. */
  turnMode?: TurnCollaborationMode;
  /** Desktop execution view requests an agent-authored workflow for this turn. */
  autoWorkflow?: boolean;
  /** 单任务权限档位：只能在全局档位上收紧，运行时取两者中更严格的一档。 */
  sandboxMode?: SandboxMode;
  /** 单任务产物交付方式（可选）：覆盖全局设置 */
  artifactDeliveryMode?: ArtifactDeliveryMode;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  modelSelection?: TaskModelSelection;
}

export function saveTaskRound(db: Database.Database, id: string, round: number, execution: TaskRoundExecution) {
  db.prepare("INSERT INTO task_rounds (task_id, round, execution) VALUES (?, ?, ?)")
    .run(id, round, JSON.stringify(execution));
}

export function createRoundsRepository(db: Database.Database) {
  function getTaskRound(id: string, round: number): TaskRoundExecution | undefined {
    const row = db.prepare("SELECT execution FROM task_rounds WHERE task_id = ? AND round = ?")
      .get(id, round) as { execution: string } | undefined;
    return row ? JSON.parse(row.execution) as TaskRoundExecution : undefined;
  }

  /** 云端历史同步：读取任务全部轮次；execution 由同步层做字段白名单与脱敏。 */
  function listTaskRoundsForSync(taskId: string): Array<{ round: number; execution: string }> {
    return db
      .prepare("SELECT round, execution FROM task_rounds WHERE task_id = ? ORDER BY round ASC")
      .all(taskId) as Array<{ round: number; execution: string }>;
  }

  return { getTaskRound, listTaskRoundsForSync };
}
