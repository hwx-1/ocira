import { useRef, useState } from "react";
import { WorkflowSuggestionSchema, type WorkflowControlParams, type WorkflowRevisionParams,
  type WorkflowSuggestionParams } from "@myagent/protocol-sdk";
import { daemonRpc } from "../../lib/daemon-rpc";
import type { VisualNodeItem } from "./agent-visual-model";
import type { WorkflowView } from "./workflow-view";

export type WorkflowCommand =
  | { method: "task.workflow.revise"; params: WorkflowRevisionParams }
  | { method: "task.workflow.control"; params: WorkflowControlParams };

type Control = "pause" | "resume" | "finish";
type Operation = Control | { item: VisualNodeItem; instruction?: string }
  | { item: VisualNodeItem; action: "skip" | "unskip" };

export function workflowCommand(taskId: string, view: WorkflowView, operation: Operation): WorkflowCommand {
  const { active, control } = view;
  if (!active) throw new Error("当前工作流已结束或尚未同步。");
  const identity = { taskId, round: active.round, attemptId: active.attemptId };
  if (typeof operation === "string") {
    if (!control) throw new Error("本轮不支持此操作。");
    return { method: "task.workflow.control", params: { ...identity, expectedVersion: control.version, action: operation } };
  }
  const { item } = operation;
  const action = view.actionFor(item);
  const target = { ...identity, nodeId: item.nodeId, expectedRevision: item.node.revision?.revision ?? 0 };
  if ("action" in operation) {
    if (!control || view.skipFor(item) !== operation.action) throw new Error("这一步的状态已变化，请查看最新进度。");
    return { method: "task.workflow.control", params: { ...target, expectedVersion: control.version, action: operation.action } };
  }
  const { instruction } = operation;
  if (action === "retry" && control) return {
    method: "task.workflow.control",
    params: { ...target, expectedVersion: control.version, action: "retry", ...(instruction && { instruction }) }
  };
  if ((action === "pending" || action === "running") && instruction) {
    return { method: "task.workflow.revise", params: { ...target, instruction } };
  }
  throw new Error("这一步的状态已经变化，未发送修改。");
}

export function useWorkflowCommands(taskId: string, view: WorkflowView) {
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function send(operation: Operation) {
    if (lock.current) return false;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const { method, params } = workflowCommand(taskId, view, operation);
      await daemonRpc.request(method, params);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作未完成，请查看最新执行记录。");
      return false;
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  async function suggest(item: VisualNodeItem) {
    const { active, control } = view;
    if (!active || !control || view.actionFor(item) !== "retry") throw new Error("请先核对最新步骤。");
    const params: WorkflowSuggestionParams = {
      taskId, round: active.round, attemptId: active.attemptId, nodeId: item.nodeId,
      expectedRevision: item.node.revision?.revision ?? 0, expectedVersion: control.version
    };
    return WorkflowSuggestionSchema.parse(await daemonRpc.request("task.workflow.suggest", params)).guidance;
  }
  return { busy, error, clearError: () => setError(""), send, suggest };
}
export type WorkflowCommands = ReturnType<typeof useWorkflowCommands>;
