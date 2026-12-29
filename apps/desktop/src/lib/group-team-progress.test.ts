import { describe, expect, it } from "vitest";
import { deriveTeamProgress, runningThreadMembers, summarizeTeam } from "./group-team-progress";
import type { GroupMemberStatus, WorkerInfo } from "./workspace-types";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";

const bots = ["design", "build", "review", "docs"].map((id) => ({ id, enabled: true }));
const state = (botId: string, status: GroupMemberStatus["status"], taskId: string | null = null): GroupMemberStatus =>
  ({ botId, status, taskId, updatedAt: 1 });
const worker = (id: string, botId: string, taskId: string, state: WorkerInfo["state"]): WorkerInfo =>
  ({ id, botId, taskId, state, updatedAt: 1 } as WorkerInfo);
const stream = (botId: string): GroupChatStreamItem =>
  ({ botId, streamId: botId, thinking: "", content: "回复", thinkingStartedAt: null, startedAt: 1 });

describe("群聊全员进度", () => {
  it("separates discussion, queued work, approvals and completed work without counting a Bot twice", () => {
    const rows = deriveTeamProgress(bots, [
      state("design", "completed", "old"),
      state("build", "queued", "new"),
      state("review", "awaiting_approval"),
      state("docs", "completed")
    ], [], [stream("design")], {});
    expect(rows.map((row) => row.label)).toEqual(["讨论回复中", "排队中", "待审批", "已完成"]);
    expect(summarizeTeam(rows)).toEqual({ running: 2, attention: 1, done: 1, failed: 0 });
  });

  it("does not attach old task steps or a released worker to a live discussion", () => {
    const rows = deriveTeamProgress(bots, [state("design", "failed", "old"), state("build", "running")],
      [worker("released", "design", "old", "released")], [stream("design"), stream("build")],
      { old: { taskId: "old", status: "failed", thinking: "", thinkingStartedAt: null, output: "",
        steps: [{ id: "git", title: "工作树", status: "failed" }] } });
    for (const row of rows.slice(0, 2)) {
      expect(row).toMatchObject({ label: "讨论回复中", status: "running", worker: undefined, steps: 0 });
    }
  });

  it("prefers a real running worker over a stale completion and only counts observed steps", () => {
    const taskStream: GroupTaskStreamItem = {
      taskId: "running", status: "running", thinking: "", thinkingStartedAt: null, output: "",
      phase: "运行回归", steps: [{ id: "a", status: "completed", title: "编辑" }, { id: "b", status: "running", title: "测试" }]
    };
    const [row] = deriveTeamProgress(bots, [state("design", "completed", "old")], [
      worker("active-worker", "design", "running", "running"),
      worker("old-worker", "design", "old", "completed")
    ], [], { running: taskStream });
    expect(row).toMatchObject({ label: "执行中", phase: "运行回归", done: 1, steps: 2, worker: { id: "active-worker" } });
  });
});

it("counts only steerable workers in this conversation, once per member", () => {
  const workers = [
    { ...worker("wa", "design", "ta", "running"), groupThreadId: "a" },
    { ...worker("wb", "build", "tb", "running"), groupThreadId: "b" },
    { ...worker("wc", "docs", "tc", "completed"), groupThreadId: "a" }
  ];
  const statuses = [state("design", "running", "ta"), state("build", "running", "tb"),
    state("docs", "running", "tc"), state("chat", "running"), { ...state("review", "queued", "td"), threadId: "b" }];
  expect(runningThreadMembers(statuses, workers, "a")).toEqual(["design"]);
  expect(runningThreadMembers(statuses, workers, "b")).toEqual(["build", "review"]);
  expect(runningThreadMembers(statuses, workers, "other")).toEqual([]);
});
