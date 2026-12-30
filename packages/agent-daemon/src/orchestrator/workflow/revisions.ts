import type { WorkflowRevision, WorkflowRevisionParams } from "@myagent/protocol-sdk";
import type { RuntimeDagNode } from "./contracts.js";
import type { ToolPolicy } from "../tool-policy.js";
import { WorkflowControl, type WorkflowControlHooks } from "./control.js";

type RecordChange = (node: RuntimeDagNode, change: WorkflowRevision) => void;

/**
 * Local to one execution attempt. Only the target runner may consume its
 * pending change. Never put a node edit on the task-wide follow-up queue.
 */
export class WorkflowEdits {
  readonly control?: WorkflowControl;
  private readonly changes = new Map<string, WorkflowRevision>();
  private readonly closed = new Set<string>();
  private readonly policies = new Map<string, ToolPolicy>();
  private readonly beforeDispatch = new Map<string, string[]>();

  constructor(
    private readonly nodes: ReadonlyMap<string, RuntimeDagNode>,
    private readonly record: RecordChange,
    hooks?: WorkflowControlHooks
  ) {
    if (hooks) this.control = new WorkflowControl(nodes, this, hooks);
  }

  private apply(node: RuntimeDagNode, instruction: string) {
    node.instruction = instruction;
    delete node.requestedCommand;
    const policy = this.policies.get(node.id);
    if (policy) policy.restrict([instruction]);
    else this.beforeDispatch.set(node.id, [...this.beforeDispatch.get(node.id) ?? [], instruction]);
  }

  private commit(node: RuntimeDagNode, change: WorkflowRevision) {
    // Durable event + node input are committed before changing the live graph.
    this.record(node, change);
    this.changes.set(node.id, change);
    if (change.state === "applied") this.apply(node, change.instruction);
    return change;
  }

  revise({ nodeId, expectedRevision, instruction }: WorkflowRevisionParams): WorkflowRevision {
    const node = this.nodes.get(nodeId);
    if (!node || this.control?.state.closed || this.closed.has(nodeId) || node.requestedUserInput || node.clarification ||
        (node.status !== "pending" && node.status !== "running")) {
      throw new Error("这一步已结束或正在等待确认，无法修改。");
    }
    if (this.control?.state.scheduledSkips?.includes(nodeId)) throw new Error("请先取消跳过，再修改这一步。");
    const prior = this.changes.get(nodeId);
    if ((prior?.revision ?? 0) !== expectedRevision || prior?.state === "queued") {
      throw new Error("步骤指令已更新，请核对最新内容后重新提交。");
    }
    if (instruction === node.instruction.trim()) throw new Error("指令没有变化。");
    return this.commit(node, {
      revision: expectedRevision + 1, instruction,
      state: node.status === "pending" ? "applied" : "queued"
    });
  }

  current(node: RuntimeDagNode) {
    return this.changes.get(node.id);
  }

  get hasChanges() { return this.changes.size > 0 || !!this.control?.state.scheduledSkips?.length; }

  /** A generated repair and its retest inherit the verifier's effective
   * restrictions. Each may subsequently narrow only its own tools. */
  inherit(source: RuntimeDagNode, targets: RuntimeDagNode[]) {
    const policy = this.policies.get(source.id);
    const pending = this.beforeDispatch.get(source.id);
    for (const target of targets) {
      if (policy) this.policies.set(target.id, policy.forStep());
      else if (pending) this.beforeDispatch.set(target.id, [...pending]);
    }
  }

  /** Once narrowed, a step keeps the same ceiling on all retries. */
  policyFor(node: RuntimeDagNode, parent: ToolPolicy) {
    let policy = this.policies.get(node.id);
    if (!policy) {
      this.policies.set(node.id, policy = parent.forStep());
      policy.restrict(this.beforeDispatch.get(node.id) ?? []);
      this.beforeDispatch.delete(node.id);
    }
    return policy;
  }

  /** Called only after the retry and optional edit are durable in one event. */
  reopen(node: RuntimeDagNode, change?: WorkflowRevision) {
    this.closed.delete(node.id);
    if (change) {
      this.changes.set(node.id, change);
      this.apply(node, change.instruction);
    }
  }

  take(node: RuntimeDagNode) {
    const change = this.current(node);
    if (change?.state !== "queued" || node.requestedUserInput || node.status !== "running") return;
    return this.commit(node, { ...change, state: "applied" }).instruction;
  }

  close(node: RuntimeDagNode) {
    this.closed.add(node.id);
    const change = this.current(node);
    if (change?.state === "queued") this.commit(node, { ...change, state: "missed" });
  }
}
