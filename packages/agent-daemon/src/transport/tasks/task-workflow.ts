import {
  WorkflowControlParamsSchema, WorkflowRevisionParamsSchema, WorkflowSuggestionParamsSchema,
  type WorkflowControlState, type WorkflowRetry
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import type { DagEngineHooks, RuntimeDagNode } from "../../orchestrator/dag-engine.js";
import { WorkflowEdits } from "../../orchestrator/workflow/revisions.js";
import { botRequiresManualApproval } from "../../system/bot-runtime.js";
import { historySync } from "../../system/history-sync.js";
import { pendingAttemptId } from "../../system/task-settlement.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import type { TaskHost } from "./task-host.js";
import type { TaskState } from "./task-state.js";
import type { TaskRoutes, TaskRpcContext } from "./rpc.js";

/** Never acquire authority from a replayed event or a task ID supplied by the renderer. */
function live(state: TaskState, taskId: string, round: number) {
  const active = state.activeTasks.get(taskId);
  if (!active?.localWorkspace || !active.started || active.reported || active.controller.signal.aborted ||
      active.delegationOwner !== namedAgentOwner()) return;
  const task = daemonDb.getTask(taskId);
  if (task?.status !== "running" || task.round !== round || task.archivedAt || task.groupId ||
      task.untrustedEvent || task.parentTaskId || task.requirePlanApproval || botRequiresManualApproval(task) ||
      !historySync.canUseTask(taskId, task.createdAt)) return;
  if (task.workerId) {
    // Bot chat shares a worker implementation with automations and protected
    // runs. A user label alone is insufficient: bind to the current instruction.
    const worker = daemonDb.getWorker(task.workerId);
    const instruction = daemonDb.getRunningWorkerRound(task.workerId, round);
    if (!task.botId || worker?.bot_id !== task.botId || worker.task_id !== task.id ||
        worker.group_id || worker.run_id || worker.run_task_id || worker.released_at || worker.agent_kind !== "builtin" ||
        !daemonDb.getTaskRound(taskId, round)?.autoWorkflow || !daemonDb.botVisibleToAccount(task.botId) ||
        instruction?.source !== "user" || instruction.desktop_owner !== active.delegationOwner ||
        pendingAttemptId(taskId, instruction.id) !== active.attemptId) return;
  } else if (pendingAttemptId(taskId) !== active.attemptId) return;
  return active;
}

function writeInput(taskId: string, node: RuntimeDagNode, instruction: string, status = node.status) {
  const { id, title, expertId, dependsOn, writePaths, isVerificationStep, verificationKind } = node;
  daemonDb.upsertDagNode({
    id: taskId + ":" + id, taskId, expertId, status,
    inputPayload: JSON.stringify({ id, title, expertId, dependsOn, writePaths, isVerificationStep, verificationKind, instruction })
  });
}

export function registerWorkflow(state: TaskState, host: Pick<TaskHost, "broadcast">): NonNullable<DagEngineHooks["registerWorkflow"]> {
  return (taskId, signal, round, nodes, { generated, suggest }) => {
    const active = live(state, taskId, round);
    if (!active || active.controller.signal !== signal) return;
    const { attemptId } = active;
    const identity = { taskId, round, attemptId };
    const publish = (payload: Record<string, unknown>, write?: () => void) => {
      const event = { ...payload, ...identity, timestamp: Date.now() };
      const seq = daemonDb.transaction(() => {
        write?.();
        return daemonDb.appendTaskEvent(taskId, event);
      });
      host.broadcast(event, seq);
    };
    const interactive = daemonDb.getTaskRound(taskId, round)?.autoWorkflow === true;
    const edits = new WorkflowEdits(nodes, (node, change) => {
      publish({ type: "dag.node_revised", nodeId: node.id, change }, () => {
        if (change.state === "applied") writeInput(taskId, node, change.instruction);
      });
    }, interactive ? {
      // Only interactive Bot workflows wait for manual recovery. Projects
      // settle failures immediately so the next runnable step or turn can start.
      mode: !daemonDb.getTask(taskId)?.workerId ? "project" : generated || nodes.size > 1 ? "manual" : "direct",
      suggest,
      idle: active.workflowIdle,
      record(control: WorkflowControlState, retry?: WorkflowRetry) {
        publish({ type: "dag.workflow_state", control, retry }, () => {
          if (!retry) return;
          const node = nodes.get(retry.nodeId)!;
          writeInput(taskId, node, retry.change?.instruction ?? node.instruction, "pending");
        });
      }
    } : undefined);
    active.workflow = edits;
    host.broadcast({ type: "dag.workflow_ready", ...identity, control: edits.control?.state, timestamp: Date.now() });
    return edits;
  };
}

export function workflowRoutes(state: TaskState): TaskRoutes {
  function requireWorkflow(ctx: TaskRpcContext, input: { taskId: string; attemptId: string; round: number }) {
    if (!ctx.stdio || ctx.remote) throw new Error("仅可在本机桌面端操作工作流。");
    const active = live(state, input.taskId, input.round);
    if (!active?.workflow || active.attemptId !== input.attemptId || ctx.clientOwner() !== active.delegationOwner) {
      throw new Error("当前执行已变化或不允许修改，请重新查看工作流。");
    }
    return { workflow: active.workflow, signal: active.controller.signal };
  }
  return {
    "task.workflow.revise": ctx => {
      const input = WorkflowRevisionParamsSchema.parse(ctx.params);
      ctx.reply(requireWorkflow(ctx, input).workflow.revise(input));
    },
    "task.workflow.suggest": async ctx => {
      const input = WorkflowSuggestionParamsSchema.parse(ctx.params);
      const { workflow, signal } = requireWorkflow(ctx, input);
      if (!workflow.control) throw new Error("本轮未开启工作流控制。");
      const advice = await workflow.control.suggest(input, signal);
      if (requireWorkflow(ctx, input).workflow !== workflow) throw new Error("执行已变化，请刷新后重试。");
      ctx.reply(advice);
    },
    "task.workflow.control": ctx => {
      const input = WorkflowControlParamsSchema.parse(ctx.params);
      const control = requireWorkflow(ctx, input).workflow.control;
      if (!control) throw new Error("本轮未开启工作流控制。");
      ctx.reply(control.dispatch(input));
    }
  };
}
