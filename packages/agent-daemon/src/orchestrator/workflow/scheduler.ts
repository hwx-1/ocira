import { scopesOverlap } from "../../sandbox/write-scope.js";
import type { RuntimeDagNode } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { resolveDependency } from "./dependencies.js";

export interface ScheduleOptions {
  nodeMap: Map<string, RuntimeDagNode>;
  abortSignal?: AbortSignal;
  concurrency: number;
  hasWriters: boolean;
  onBlocked(node: RuntimeDagNode, detail: string): void;
  execute(node: RuntimeDagNode): Promise<void>;
}

// A work-conserving scheduler: awaken on the first settlement, not the
// slowest sibling. Re-read the map after each settlement because a failed
// verification can insert repair + re-verification nodes at runtime.
export async function scheduleNodes(options: ScheduleOptions) {
  const { nodeMap, abortSignal, hasWriters, execute, onBlocked } = options;
  const concurrency = Math.max(1, Math.floor(options.concurrency));
  const active = new Map<string, Promise<string>>();
  const started = new Set<string>();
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
      const pending = nodes.filter((n) => n.status === "pending" && !started.has(n.id));
      // Mark transitive blockers now, even if independent workers are still
      // finishing. A failed verifier with pending repair is not terminal yet.
      let changed: boolean;
      do {
        changed = false;
        for (const node of pending) {
          if (node.status !== "pending") continue;
          const failed = node.dependsOn.find((id) => settledDependency(id)?.status === "failed");
          if (!failed) continue;
          const predecessor = nodeMap.get(failed);
          block(node, `前置节点「${predecessor?.title ?? failed}」未成功完成，当前节点已跳过`);
          changed = true;
        }
      } while (changed);
      for (const node of pending) {
        if (active.size >= concurrency) break;
        if (node.status !== "pending" || !node.dependsOn.every((id) => settledDependency(id)?.status === "completed")) continue;
        if (hasWriters && !node.clarification && node.writePaths?.length !== 0) {
          const writers = [...active.keys()].map((id) => nodeMap.get(id)!.writePaths).filter((s) => s?.length !== 0);
          if (writers.length >= 2 || writers.some((other) => scopesOverlap(node.writePaths, other))) continue;
        }
        throwIfAborted(abortSignal);
        // Reserve before invoking any adapter/hook; a predecessor event can
        // never redispatch a node already reserved in this round.
        started.add(node.id);
        const job = Promise.resolve().then(async () => {
          throwIfAborted(abortSignal);
          await execute(node);
          return node.id;
        });
        active.set(node.id, job);
      }
      if (active.size > 0) {
        active.delete(await Promise.race(active.values()));
        continue;
      }
      for (const blocked of pending) {
        if (blocked.status === "pending") block(blocked, "前置依赖无法完成，当前节点已跳过");
      }
      break;
    }
    // If an agent asked a question, still surface errors from active siblings.
    await Promise.all(active.values());
  } finally {
    // Never orphan filesystem operations or tear down an agent still in use.
    await Promise.allSettled(active.values());
  }
  throwIfAborted(abortSignal);
}
