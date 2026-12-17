import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DelegatedTaskDetail } from "@myagent/protocol-sdk";
import { delegationActive, hasDelegationStopTarget, mergeDelegationEvents } from "./DelegatedTaskDrawer";
import { delegationSteerReceipt, hasDelegationSteerTarget } from "./DelegatedTaskSteering";
import { EphemeralSwarmCard } from "./EphemeralSwarmCard";
import { DelegatedOverlayAllowed } from "../lib/delegated-overlay";
import type { EphemeralSwarmView } from "../lib/workspace-types";

const item = (seq: number, kind: DelegatedTaskDetail["events"][number]["kind"]): DelegatedTaskDetail["events"][number] =>
  ({ seq, kind, createdAt: seq * 1000 });
const swarm: EphemeralSwarmView = {
  agents: [], destroyed: false, destroyedCount: 0,
  tasks: [{ id: "bt_0", title: "Build check", publisherAgentId: "root", dependsOn: [], status: "claimed", progress: [] }]
};
const render = (allowed: boolean, id?: string) => renderToStaticMarkup(
  <DelegatedOverlayAllowed.Provider value={allowed}>
    <EphemeralSwarmCard swarm={swarm} taskId={id} />
  </DelegatedOverlayAllowed.Provider>
);

describe("delegated task inspection", () => {
  it("offers inspection only for the authenticated parent task", () => {
    expect(render(true, "task_1")).toMatch(/打开子任务记录：Build check|Open delegated task: Build check/);
    expect(render(false, "task_1")).not.toMatch(/打开子任务记录|Open delegated task/);
    expect(render(true)).not.toMatch(/打开子任务记录|Open delegated task/);
  });
  it("merges paged events with refreshed status in order without duplication", () => {
    expect(mergeDelegationEvents([item(9, "progress"), item(11, "finished")], [item(1, "published"), item(9, "progress")]))
      .toEqual([item(1, "published"), item(9, "progress"), item(11, "finished")]);
  });
  it("polls through stopping but not a stopped, unknown or interrupted child", () => {
    expect(delegationActive("claimed")).toBe(true);
    expect(delegationActive("running")).toBe(true);
    expect(delegationActive("stopping")).toBe(true);
    for (const status of ["completed", "failed", "cancelled", "interrupted", "unknown"] as const) {
      expect(delegationActive(status)).toBe(false);
    }
  });
  it("only exposes stop for a live exact attempt authorized by this daemon", () => {
    const live: DelegatedTaskDetail = {
      taskId: "task", boardTaskId: "board", attemptId: "attempt", round: 2, title: null,
      status: "running", agentId: null, agentName: null, events: [], historyIncomplete: false, nextBeforeSeq: null
    };
    expect(hasDelegationStopTarget({ ...live, canStop: true })).toBe(true);
    expect(hasDelegationStopTarget(live)).toBe(false);
    expect(hasDelegationStopTarget({ ...live, attemptId: null, canStop: true })).toBe(false);
    expect(hasDelegationStopTarget({ ...live, status: "stopping", canStop: true })).toBe(false);
    expect(hasDelegationStopTarget({ ...live, status: "completed", canStop: true })).toBe(false);
  });
  it("offers guidance only for the exact running child that the engine authorizes", () => {
    const live: DelegatedTaskDetail = {
      taskId: "task", boardTaskId: "board", attemptId: "attempt", round: 2, title: null,
      status: "running", agentId: null, agentName: null, events: [], historyIncomplete: false, nextBeforeSeq: null
    };
    expect(hasDelegationSteerTarget({ ...live, canSteer: true })).toBe(true);
    expect(hasDelegationSteerTarget(live)).toBe(false);
    expect(hasDelegationSteerTarget({ ...live, attemptId: null, canSteer: true })).toBe(false);
    expect(hasDelegationSteerTarget({ ...live, status: "stopping", canSteer: true })).toBe(false);
  });
  it("tracks only receipts with the same guidance request id", () => {
    const items = [
      { ...item(1, "steer_queued"), requestId: "a" },
      { ...item(2, "steer_queued"), requestId: "b" },
      { ...item(3, "steer_delivered"), requestId: "b" },
      { ...item(4, "steer_dropped"), requestId: "c" }
    ];
    expect(delegationSteerReceipt(items, "a")).toBe("queued");
    expect(delegationSteerReceipt(items, "b")).toBe("delivered");
    expect(delegationSteerReceipt(items, "c")).toBe("dropped");
    expect(delegationSteerReceipt(items, "other")).toBeUndefined();
  });
});
