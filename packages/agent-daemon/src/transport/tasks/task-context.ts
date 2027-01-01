import type { TaskModelChoice, TurnCollaborationMode } from "@myagent/protocol-sdk";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { environmentRequirement } from "../../group-plan/environment.js";
import { daemonDb, type TaskRow, type TaskRoundExecution } from "../../db/sqlite.js";
import { modelPool } from "../../model-pool/gateway.js";
import type { DagEngineHooks, TaskModelSelection } from "../../orchestrator/dag-engine.js";
import { buildFollowUpTurn, buildVisionContext, stripRecordedHistory } from "../../orchestrator/turn-context.js";
import { buildTurnConversationMessages } from "../../orchestrator/turn-history.js";
import { settledCheckpoint } from "../../system/task-history-reader.js";
import { boardFor } from "../../system/task-outcomes.js";
import { taskToolRestrictions } from "../../orchestrator/tool-policy.js";
import { resumeContext } from "../../system/task-checkpoint.js";
import { priorWorkflow } from "../../system/workflow-checkpoint.js";
import { isImageAttachment, requireAttachments } from "../../system/attachments.js";
import { historySync } from "../../system/history-sync.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

/** Auto re-evaluates on each turn, except when a Bot pinned the effective route.
 * An explicit new choice always supersedes a previous pin. Persisted selections
 * contain route IDs and effort only, never credentials. */
export async function followUpRoute(
  previous: TaskRoundExecution | undefined, attachmentIds: string[],
  choice?: TaskModelChoice, override?: TaskModelSelection, gitCommand = false
) {
  if (gitCommand) return { modelChoice: choice ?? previous?.modelChoice, modelSelection: previous?.modelSelection };
  if (override) return { modelChoice: choice, modelSelection: override };
  const modelChoice = choice ?? previous?.modelChoice;
  if (!choice && previous?.modelSelection?.strict && modelChoice?.mode !== "manual") {
    return { modelChoice, modelSelection: previous.modelSelection };
  }
  const modelSelection = modelChoice
    ? await modelPool.selectTaskModel(modelChoice, requireAttachments(attachmentIds).some(isImageAttachment))
    : previous?.modelSelection;
  return { modelChoice, modelSelection };
}

/** 普通、排队和 Worker 追问共用。Skill 只在本次显式选中时注入。 */
export function buildFollowUpContext(
  task: TaskRow, newPrompt: string, round: number,
  current?: { botPrompt?: string; skillPrompt?: string; mode?: TurnCollaborationMode; explicitInputReply?: boolean }
) {
  const { context, intent } = buildFollowUpTurn(
    task.prompt, daemonDb.getAllTaskEvents(task.id), newPrompt, round, current?.skillPrompt, daemonDb.listTaskTranscript(task.id),
    { mode: current?.mode, explicitInputReply: current?.explicitInputReply }
  );
  // 图片分析跨轮持久化：把此前轮次的视觉结论放在历史上下文之前，切到新模型/新轮次后仍可引用。
  const vision = buildVisionContext(daemonDb.listTaskVision(task.id), round);
  // Re-bind only a still-active step owned by this task's Bot. A short
  // answer to a worker question must not turn a review into a writer, or
  // lose the delivery contract of the pending edit.
  const board = boardFor(task);
  const groupStepKind = board?.planKind;
  const step = groupStepKind && { groupStepKind, groupEnvironment: environmentRequirement(board), deliveryContract: board.deliveryContract };
  const readOnly = groupStepKind === "analysis" || groupStepKind === "verify";
  const resumeEdit = groupStepKind === "edit" && !taskToolRestrictions(newPrompt).noWrite &&
    !taskToolRestrictions(task.prompt).noWrite;
  const prompt = [
    vision,
    board?.planKind && `【当前群组步骤，仍受原权限和本轮限制】${board.instruction}`,
    current?.botPrompt, current?.skillPrompt, context
  ].filter(Boolean).join("\n\n");
  const turnIntent: typeof intent = intent === "clarify" ? intent : readOnly ? "default" : resumeEdit ? "resume_edit" : intent;
  return { prompt, turnIntent, step };
}

export class TaskContext {
  constructor(
    private readonly host: Pick<TaskHost, "projectGuidance">,
    private readonly tasks: Pick<TaskRuntime, "state">
  ) {}

  private taskContinuation(taskId: string, round: number) {
    if (round < 2) return;
    const active = this.tasks.state.activeTasks.get(taskId);
    const owner = active?.guidanceOwner;
    if (!active || !owner || active.controller.signal.aborted || owner !== namedAgentOwner()) return;
    const task = daemonDb.getTask(taskId);
    if (task && historySync.canUseTask(taskId, task.createdAt)) {
      return resumeContext(taskId, round, { owner, attemptId: active.attemptId });
    }
  }

  readonly getPriorWorkflow: NonNullable<DagEngineHooks["getPriorWorkflow"]> = (taskId, round, signal) => {
    const active = this.tasks.state.activeTasks.get(taskId);
    const task = daemonDb.getTask(taskId);
    if (task && active?.localWorkspace && active.controller.signal === signal && !signal.aborted &&
        active.guidanceOwner && active.guidanceOwner === namedAgentOwner() && historySync.canUseTask(taskId, task.createdAt)) {
      return priorWorkflow(taskId, round, { owner: active.guidanceOwner, attemptId: active.attemptId });
    }
  };

  hooks(): Pick<DagEngineHooks, "getProjectGuidance" | "getTurnIntent" | "getResumeContext" | "getConversationMessages" | "getPriorWorkflow"> {
    return {
      getProjectGuidance: (taskId, round, cwd) => {
        const owner = this.tasks.state.activeTasks.get(taskId)?.guidanceOwner;
        if (!owner) return [];
        const task = daemonDb.getTask(taskId);
        if (!task || task.groupId || task.workerId || task.parentTaskId || task.untrustedEvent || task.archivedAt
            || task.round !== round || (task.worktreePath ?? task.workspacePath) !== cwd
            || daemonDb.getTaskRound(taskId, round)?.disableDocumentOutput) return [];
        return this.host.projectGuidance.sources(owner, task.workspacePath, () =>
          this.tasks.state.activeTasks.get(taskId)?.guidanceOwner === owner && owner === namedAgentOwner()
          && historySync.canUseTask(task.id, task.createdAt), task);
      },
      getTurnIntent: (taskId, round) => daemonDb.getTaskRound(taskId, round)?.turnIntent,
      getResumeContext: (taskId, round) => this.taskContinuation(taskId, round),
      getPriorWorkflow: this.getPriorWorkflow,
      getConversationMessages: (taskId, round, currentTurnPrompt) => {
        if (round <= 1) return undefined;
        const task = daemonDb.getTask(taskId);
        if (!task) return undefined;
        const execution = daemonDb.getTaskRound(taskId, round);
        const stripped = stripRecordedHistory(currentTurnPrompt, execution, round);
        return buildTurnConversationMessages({
          originalPrompt: task.prompt,
          transcript: daemonDb.listTaskTranscript(taskId),
          events: daemonDb.getAllTaskEvents(taskId),
          currentRound: round,
          currentRequest: execution?.rawPrompt,
          checkpoint: prior => settledCheckpoint(taskId, round, prior),
          currentTurnPrefix: this.taskContinuation(taskId, round) ?? resumeContext(taskId, round),
          currentPrompt: stripped
        });
      },
    };
  }
}
