import { scopesOverlap } from "../../sandbox/write-scope.js";
import type { RuntimeDagNode } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { resolveDependency } from "./dependencies.js";
import type { WorkflowControl } from "./control.js";

export interface ScheduleOptions {
  nodeMap: Map<string, RuntimeDagNode>;
  abortSignal?: AbortSignal;
  concurrency: number;
  hasWriters: boolean;
  control?: WorkflowControl;
  onBlocked(node: RuntimeDagNode, detail: string): void;
  execute(node: RuntimeDagNode): Promise<void>;
}

// A work-conserving scheduler: awaken on the first settlement, not the
// slowest sibling. Re-read the map after each settlement because a failed
// verification can insert repair + re-verification nodes at runtime.
export async function scheduleNodes(options: ScheduleOptions) {
  const { nodeMap, abortSignal, hasWriters, execute, onBlocked, control } = options;
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const active = new Map<string, Promise<string>>();
  const settledDependency = (id: string) => resolveDependency(nodeMap, id);
  const block = (blocked: RuntimeDagNode, detail: string) => {
    blocked.status = "failed";
    blocked.skipped = true;
    blocked.error = detail;
    onBlocked(blocked, detail);
  };
  try {
    while (true) {
      throwIfAborted(abortSignal);
      const nodes = [...nodeMap.values()];
      // A user question pauses dependent and queued work. Already dispatched
      // siblings must settle before completion reporting or swarm teardown.
      if (nodes.some((n) => n.requestedUserInput)) break;
      const pending = nodes.filter((n) => n.status === "pending" && !active.has(n.id));
      // Mark transitive blockers now, even if independent workers are still
      // finishing. A failed verifier with pending repair is not terminal yet.
      let changed: boolean;
      do {
        changed = false;
        for (const node of pending) {
          if (node.status !== "pending") continue;
          const failed = node.dependsOn.find(id => {
            const dependency = settledDependency(id);
            return dependency?.status === "failed" && !active.has(dependency.id) &&
              !control?.state.retryable.includes(dependency.id);
          });
          if (!failed) continue;
          const predecessor = nodeMap.get(failed);
          block(node, `前置节点「${predecessor?.title ?? failed}」未成功完成，当前节点已跳过`);
          changed = true;
        }
      } while (changed);
      for (const node of pending) {
        if (control?.state.paused || active.size >= concurrency) break;
        if (node.status !== "pending" || !node.dependsOn.every((id) => settledDependency(id)?.status === "completed")) continue;
        if (hasWriters && !node.clarification && node.writePaths?.length !== 0) {
          const writers = [...active.keys()].map((id) => nodeMap.get(id)!.writePaths).filter((s) => s?.length !== 0);
          if (writers.length >= 2 || writers.some((other) => scopesOverlap(node.writePaths, other))) continue;
        }
        throwIfAborted(abortSignal);
        // Reserve before invoking any adapter/hook; a predecessor event can
        // never redispatch a node already reserved in this round.
        const job = Promise.resolve().then(async () => {
          throwIfAborted(abortSignal);
          // Check at dispatch, not when the user marks a future step. Until
          // now its dependencies, pause state and any cancellation still apply.
          if (control?.state.scheduledSkips?.includes(node.id)) {
            node.skippedByUser = true;
            block(node, "已按你的设置跳过这一步，未执行。");
            return node.id;
          }
          await execute(node);
          if (node.status === "pending") throw new Error("步骤未返回执行状态。");
          return node.id;
        });
        active.set(node.id, job);
      }
      if (active.size > 0) {
        if (control?.canYield(active.keys())) {
          await control.idle(abortSignal);
          continue;
        }
        const id = control ? await control.untilChanged(abortSignal, active.values()) : await Promise.race(active.values());
        if (id) {
          active.delete(id);
          control?.settled(nodeMap.get(id)!);
        }
        continue;
      }
      if (control && (control.state.retryable.length > 0 || (control.state.paused && pending.length > 0))) {
        await control.idle(abortSignal);
        continue;
      }
      for (const blocked of pending) {
        if (blocked.status === "pending") block(blocked, "前置依赖无法完成，当前节点已跳过");
      }
      break;
    }
    // If an agent asked a question, still surface errors from active siblings.
    control?.close();
    await Promise.all(active.values());
  } finally {
    // Never orphan filesystem operations or tear down an agent still in use.
    try { control?.close(); }
    finally { await Promise.allSettled(active.values()); }
  }
  throwIfAborted(abortSignal);
}
