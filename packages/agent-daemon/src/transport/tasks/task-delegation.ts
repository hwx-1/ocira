import { randomUUID } from "node:crypto";
import {
  DelegatedTaskReadParamsSchema, DelegatedTaskStopParamsSchema, DelegatedTaskSteerParamsSchema,
  type DelegatedTaskSteerResult, type DelegatedTaskStopResult
} from "@myagent/protocol-sdk";
import type { EphemeralAgentSwarm } from "../../orchestrator/ephemeral-swarm.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { pendingAttemptId } from "../../system/task-settlement.js";
import { historySync } from "../../system/history-sync.js";
import { readDelegatedTask } from "../../system/delegated-task-detail.js";
import { inheritedTaskSecurity } from "../../system/bot-runtime.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class TaskDelegation {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast">,
    private readonly tasks: Pick<TaskRuntime, "queue" | "state">
  ) {}

  /** 专家节点派生子任务：入共享队列，优先级默认父任务 +1（子任务先于普通积压获得槽位） */
  spawnSubTask(params: { parentTaskId: string; workspaceRoot: string; prompt: string; expertId?: string; priority?: number }) {
    const childId = `task_${randomUUID().slice(0, 8)}`;
    const parent = daemonDb.getTask(params.parentTaskId);
    const execution = parent ? daemonDb.getTaskRound(parent.id, parent.round) : undefined;
    const priority = Math.max(0, Math.min(10, params.priority ?? Math.min(10, (parent?.priority ?? 0) + 1)));
    daemonDb.createTask({
      id: childId,
      prompt: params.prompt,
      workspacePath: params.workspaceRoot,
      status: "queued",
      priority,
      parentTaskId: params.parentTaskId,
      claimMode: "auto",
      expertId: params.expertId,
      // 子任务不得降低父 Bot 的安全边界：继承 Bot 身份、人工审批要求与不可信事件标记。
      ...inheritedTaskSecurity(parent),
      execution: execution?.modelChoice || execution?.modelSelection ? {
        prompt: params.prompt, expertId: params.expertId, attachmentIds: [],
        modelChoice: execution.modelChoice, modelSelection: execution.modelSelection
      } : undefined
    });
    this.host.broadcast({ type: "task.enqueued", taskId: childId, prompt: params.prompt, priority, claimMode: "auto", parentTaskId: params.parentTaskId });
    this.tasks.queue.pumpQueue();
    return { taskId: childId, status: "queued", priority };
  }

  /** task.query：查指定任务的状态与节点产出节选；缺省列出当前任务派生的子任务 */
  private liveDelegation(task: TaskRow, attemptId: string): EphemeralAgentSwarm | undefined {
    const active = this.tasks.state.activeTasks.get(task.id);
    if (task.status !== "running" || task.archivedAt || !active?.started || active.controller.signal.aborted
      || active.attemptId !== attemptId || pendingAttemptId(task.id) !== attemptId || active.delegationOwner !== namedAgentOwner()
      || !historySync.canUseTask(task.id, task.createdAt)) return;
    return active.delegation;
  }

  queryTaskStatus(currentTaskId: string, targetTaskId?: string): Record<string, unknown> {
    if (!targetTaskId) {
      const children = daemonDb.listChildTasks(currentTaskId).map((t) => ({
        taskId: t.id,
        status: t.status,
        priority: t.priority,
        expertId: t.expertId,
        prompt: t.prompt.slice(0, 100)
      }));
      return { children, hint: children.length === 0 ? "当前任务没有派生过子任务" : "用 taskId 参数查询具体任务的产出" };
    }
    const task = daemonDb.getTask(targetTaskId);
    if (!task) return { error: `任务不存在: ${targetTaskId}` };
    // 已完成节点的产出节选（每节点末 600 字符，总量 4000 封顶）
    const rows = daemonDb.getAllTaskEvents(targetTaskId);
    const outputs = new Map<string, { title: string; text: string }>();
    for (const row of rows) {
      const e = row.event;
      if (e.type !== "dag.node_update" || e.status !== "completed") continue;
      const nodeId = String(e.nodeId ?? "");
      const prev = outputs.get(nodeId) ?? { title: String(e.title ?? nodeId), text: "" };
      prev.text += typeof e.outputChunk === "string" ? e.outputChunk : "";
      outputs.set(nodeId, prev);
    }
    const nodeOutputs = [...outputs.values()]
      .map((o) => `- ${o.title}: ${o.text.slice(-600)}`)
      .join("\n")
      .slice(-4000);
    return {
      taskId: task.id,
      status: task.status,
      priority: task.priority,
      claimedBy: task.claimedBy,
      parentTaskId: task.parentTaskId,
      round: task.round,
      nodeOutputs: nodeOutputs || "(暂无已完成节点产出)"
    };
  }

  readonly routes: TaskRoutes = {
    "task.delegation.read": ({ params, remote, stdio, reply }) => {
      if (!stdio || remote) {
        throw new Error("子 Agent 活动仅在本机桌面端可查看");
      }
      const input = DelegatedTaskReadParamsSchema.parse(params);
      const task = daemonDb.getTask(input.taskId);
      const result = task && historySync.canUseTask(task.id, task.createdAt)
        ? readDelegatedTask(daemonDb, task, input) : null;
      if (result && task && result.attemptId) {
        const delegation = this.liveDelegation(task, result.attemptId);
        result.canStop = delegation?.canStopTask(input.boardTaskId) ?? false;
        result.canSteer = delegation?.canSteerTask(input.boardTaskId) ?? false;
      }
      reply(result);
    },
    "task.delegation.stop": ({ params, remote, stdio, reply }) => {
      if (!stdio || remote) {
        throw new Error("子 Agent 停止操作仅限本机桌面端");
      }
      const input = DelegatedTaskStopParamsSchema.parse(params);
      const task = daemonDb.getTask(input.taskId);
      const result: DelegatedTaskStopResult =
        (task && this.liveDelegation(task, input.attemptId)?.stopTask(input.boardTaskId)) ?? { status: "not_active" };
      reply(result);
    },
    "task.delegation.steer": ({ params, remote, stdio, reply }) => {
      if (!stdio || remote) {
        throw new Error("子 Agent 追加指令仅限本机桌面端");
      }
      const input = DelegatedTaskSteerParamsSchema.parse(params);
      const task = daemonDb.getTask(input.taskId);
      const result: DelegatedTaskSteerResult =
        (task && this.liveDelegation(task, input.attemptId)?.steerTask(input.boardTaskId, input.requestId, input.text))
        ?? { status: "not_active" };
      reply(result);
    }
  };
}
