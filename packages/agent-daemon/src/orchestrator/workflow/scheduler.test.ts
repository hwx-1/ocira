import { expect, it, vi } from "vitest";
import type { RuntimeDagNode } from "./contracts.js";
import { scheduleNodes } from "./scheduler.js";

function node(id: string, ...dependsOn: string[]): RuntimeDagNode {
  return {
    id, title: id, expertId: "worker", instruction: id, isVerificationStep: false,
    status: "pending", retryCount: 0, dependsOn
  };
}

it("waits for a dynamically inserted repair and verification before releasing dependants", async () => {
  const nodes = [node("verify"), node("deliver", "verify")];
  const nodeMap = new Map(nodes.map(n => [n.id, n]));
  const order: string[] = [];
  const onBlocked = vi.fn();
  await scheduleNodes({
    nodeMap, onBlocked, concurrency: 2, hasWriters: false,
    async execute(current) {
      order.push(current.id);
      if (current.id === "verify") {
        current.status = "failed";
        current.recoveredBy = "reverify";
        nodeMap.set("repair", node("repair"));
        nodeMap.set("reverify", node("reverify", "repair"));
      } else {
        current.status = "completed";
      }
    }
  });
  expect(order).toEqual(["verify", "repair", "reverify", "deliver"]);
  expect(onBlocked).not.toHaveBeenCalled();
});

it("propagates a failure transitively without blocking an independent branch", async () => {
  const nodes = [node("leaf", "middle"), node("middle", "root"), node("root"), node("other")];
  const executed: string[] = [];
  const blocked: string[] = [];
  await scheduleNodes({
    nodeMap: new Map(nodes.map(n => [n.id, n])), concurrency: 2, hasWriters: false,
    onBlocked: n => blocked.push(n.id),
    async execute(n) {
      executed.push(n.id);
      n.status = n.id === "root" ? "failed" : "completed";
    }
  });
  expect(executed).toEqual(["root", "other"]);
  expect(blocked).toEqual(["middle", "leaf"]);
});
