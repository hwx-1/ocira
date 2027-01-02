import { describe, expect, it } from "vitest";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import type { GroupTaskStreamItem } from "../hooks/useCollab";
import type { GroupBoardTaskView, GroupMemberStatus, WorkerInfo } from "./workspace-types";
import {
  boardOwner, currentStep, filterThreadBoardTasks, filterThreadStatuses, filterThreadWorkers,
  reportedPercent, scopeGroupVisualWork, workIndex, workTone
} from "./group-work";
import { deriveTeamProgress, summarizeTeam } from "./group-team-progress";

function job(id: string, patch: Partial<GroupBoardTaskView> = {}): GroupBoardTaskView {
  return { id, groupId: "g", status: "running", publisher: "coordinator", title: "处理键盘输入",
    instruction: "支持方向键", claimedByBotId: "developer", taskId: id, progress: [], output: null,
    error: null, createdAt: 1, updatedAt: 2, completedAt: null, ...patch };
}

const live: GroupTaskStreamItem = {
  status: "running", taskId: "a", phase: "tool_execution", thinkingStartedAt: 1,
  thinking: "private", output: "partial", steps: [
    { id: "1", status: "completed", title: "找到相关文件" },
    { id: "2", status: "running", title: "添加回车事件" }
  ]
};

describe("shared activity for the member list and task board", () => {
  it("uses the actual assignee, without treating a publisher as the assignee", () => {
    expect(boardOwner(job("a", { claimedByBotId: null }))).toBeNull();
    const assigned = job("a", { assigneeBotId: "tester", claimedByBotId: null });
    const accepted = job("b", { assigneeBotId: "tester" });
    const work = workIndex([assigned, accepted], {});
    expect(work.owned.get("developer")).toEqual([accepted]);
    expect(work.owned.get("tester")).toEqual([assigned]);
    expect(work.owned.has("coordinator")).toBe(false);
  });

  it("prioritizes approvals, keeps them separate from active work and ignores stale signals", () => {
    const tasks = [job("a"), job("b"), job("c", { status: "completed" })];
    const work = workIndex(tasks, {
      statuses: [{ botId: "tester", taskId: "a", status: "waiting_input", updatedAt: 7 }],
      approvalTaskIds: new Set(["b", "c"]), streams: { a: live }
    });
    expect(work.owned.get("developer")?.map(item => item.id)).toEqual(["b", "a", "c"]);
    expect(work.get(tasks[0])).toMatchObject({ state: "running", detail: "添加回车事件", steps: "1 / 2 步" });
    expect(work.get(tasks[1])).toMatchObject({ state: "awaiting_approval", percent: undefined });
    expect(work.get(tasks[2]).state).toBe("completed");
  });

  it("shows public progress only and does not invent percentages", () => {
    expect(currentStep({ ...live, steps: [] })).toBe("");
    expect(currentStep({ ...live, status: "failed" })).toBe("");
    expect(reportedPercent(0)).toBe(0);
    for (const n of [undefined, -1, NaN, 101]) expect(reportedPercent(n)).toBeUndefined();
    const progress = [{ summary: "## 添加测试\n调试记录", timestamp: 6, phase: "patch", percent: 65 }];
    const tasks = [job("a", { progress }), job("b", { progress, status: "failed", error: "缺少环境变量" })];
    const work = workIndex(tasks, {});
    expect(work.get(tasks[0])).toMatchObject({ percent: 65, detail: "添加测试" });
    expect(work.get(tasks[1])).toMatchObject({ percent: undefined, detail: "缺少环境变量" });
    expect(workTone(work.get(tasks[1]).state)).toBe("danger");
  });

  it("keeps the latest report visible while a claim is waiting for its live stream", () => {
    const progress = [
      { summary: "定位快捷键", phase: "read", timestamp: 3 },
      { summary: "## 核对回车处理\n详细记录", phase: "running", timestamp: 6, percent: 46 }
    ];
    const claim = job("a", { status: "claimed", taskId: null, progress });
    const initial = job("b", { status: "claimed" });
    const work = workIndex([claim, initial], {});
    expect(work.get(claim)).toMatchObject({ state: "claimed", detail: "核对回车处理", percent: undefined });
    expect(work.get(initial).detail).toBe(initial.instruction);
    const started = { ...claim, taskId: "a" };
    expect(workIndex([started], { streams: { a: live } }).get(started)).toMatchObject({
      state: "running", detail: "添加回车事件", percent: 46
    });
  });

  it("names the blocking task once, excluding finished dependencies", () => {
    const tasks = [job("a", { title: "确认交互", status: "completed" }),
      job("b", { title: "实现搜索", status: "failed" }),
      job("c", { title: "测试", status: "waiting_dependency", prerequisiteId: "b", dependencyIds: ["a", "b"] })];
    expect(workIndex(tasks, {}).get(tasks[2]).detail).toBe("实现搜索 · 失败");
  });

  it("isolates thread board tasks, statuses and workers and drops superseded plan failures for unassigned bots", () => {
    const main = defaultGroupThreadId("g");
    const topic = "gth_topic";
    const oldFailed = job("old", {
      planSourceId: 10, planThreadId: main, assigneeBotId: "designer", claimedByBotId: "designer",
      taskId: "t_old", status: "failed", error: "未取得本步骤要求的文件变更", createdAt: 10, updatedAt: 20
    });
    const orphan = job("orphan", {
      planSourceId: 9, planThreadId: null, assigneeBotId: "designer", claimedByBotId: "designer",
      status: "failed", createdAt: 5, updatedAt: 5
    });
    const manual = job("manual", {
      planSourceId: undefined, planThreadId: null, assigneeBotId: null, claimedByBotId: null, status: "open"
    });
    const current = job("cur", {
      planSourceId: 50, planThreadId: topic, assigneeBotId: "developer", claimedByBotId: "developer",
      taskId: "t_cur", status: "running", createdAt: 100, updatedAt: 105
    });

    expect(filterThreadBoardTasks([oldFailed, orphan, manual, current], "g", topic).map(t => t.id)).toEqual(["manual", "cur"]);
    expect(filterThreadBoardTasks([oldFailed, orphan, manual, current], "g", main).map(t => t.id)).toEqual(["old", "manual"]);

    const workers: WorkerInfo[] = [
      { id: "w_old", groupId: "g", botId: "designer", taskId: "t_old", state: "failed", groupThreadId: main, updatedAt: 20 } as WorkerInfo,
      { id: "w_cur", groupId: "g", botId: "developer", taskId: "t_cur", state: "running", groupThreadId: topic, updatedAt: 105 } as WorkerInfo
    ];
    const statuses: GroupMemberStatus[] = [
      { botId: "designer", taskId: "t_old", status: "failed", threadId: main, updatedAt: 20 },
      { botId: "pm", taskId: null, status: "failed", updatedAt: 15 },
      { botId: "developer", taskId: "t_cur", status: "running", threadId: topic, updatedAt: 105 }
    ];
    expect(filterThreadWorkers(workers, "g", topic).map(w => w.id)).toEqual(["w_cur"]);
    expect(filterThreadStatuses(statuses, workers, "g", topic).map(s => s.botId)).toEqual(["developer"]);

    const scoped = scopeGroupVisualWork({
      groupId: "g", threadId: topic, boardTasks: [oldFailed, orphan, current],
      statuses, workers, messages: [], currentPlanId: 50
    });
    const team = deriveTeamProgress(
      [{ id: "designer", enabled: true }, { id: "pm", enabled: true }, { id: "developer", enabled: true }],
      scoped.statuses, scoped.workers, [], {}
    );
    expect(summarizeTeam(team)).toEqual({ running: 1, attention: 0, done: 0, failed: 0 });
    expect(team.find(r => r.bot.id === "designer")?.status).toBe("idle");
  });

  it("keeps live work from an older plan visible while dropping closed or failed steps from superseded plans", () => {
    const thread = "gth_same";
    const stillRunningOld = job("old_live", {
      planSourceId: 10, planThreadId: thread, assigneeBotId: "backend", claimedByBotId: "backend",
      taskId: "t_live", status: "running", createdAt: 10, updatedAt: 20
    });
    const failedOld = job("old_fail", {
      planSourceId: 10, planThreadId: thread, assigneeBotId: "designer", claimedByBotId: "designer",
      taskId: "t_fail", status: "failed", createdAt: 10, updatedAt: 20
    });
    const currentStep = job("new_step", {
      planSourceId: 50, planThreadId: thread, assigneeBotId: "developer", claimedByBotId: "developer",
      taskId: "t_new", status: "queued", createdAt: 100, updatedAt: 100
    });
    const scoped = scopeGroupVisualWork({
      groupId: "g", threadId: thread, boardTasks: [stillRunningOld, failedOld, currentStep],
      statuses: [
        { botId: "backend", taskId: "t_live", status: "running", threadId: thread, updatedAt: 20 },
        { botId: "designer", taskId: "t_fail", status: "failed", threadId: thread, updatedAt: 20 },
        { botId: "developer", taskId: "t_new", status: "queued", threadId: thread, updatedAt: 100 }
      ],
      workers: [
        { id: "w_live", groupId: "g", botId: "backend", taskId: "t_live", state: "running", groupThreadId: thread, updatedAt: 20 } as WorkerInfo,
        { id: "w_fail", groupId: "g", botId: "designer", taskId: "t_fail", state: "failed", groupThreadId: thread, updatedAt: 20 } as WorkerInfo
      ],
      messages: [], currentPlanId: 50
    });
    expect(scoped.boardTasks.map(t => t.id)).toEqual(["old_live", "new_step"]);
    expect(scoped.statuses.map(s => s.botId)).toEqual(["backend", "developer"]);
    expect(scoped.workers.map(w => w.id)).toEqual(["w_live"]);
  });

  it("isolates parallel sibling topic threads from each other and from default thread (AC-12)", () => {
    const main = defaultGroupThreadId("g");
    const s1 = "gth_s1";
    const s2 = "gth_s2";
    const tMain = job("t_main", { planSourceId: 1, planThreadId: main, taskId: "task_main", status: "running" });
    const tS1 = job("t_s1", { planSourceId: 2, planThreadId: s1, taskId: "task_s1", status: "running" });
    const tS2 = job("t_s2", { planSourceId: 3, planThreadId: s2, taskId: "task_s2", status: "completed" });
    const tasks = [tMain, tS1, tS2];

    const workers: WorkerInfo[] = [
      { id: "w_main", groupId: "g", botId: "b1", taskId: "task_main", state: "running", groupThreadId: main, updatedAt: 10 } as WorkerInfo,
      { id: "w_s1", groupId: "g", botId: "b2", taskId: "task_s1", state: "running", groupThreadId: s1, updatedAt: 20 } as WorkerInfo,
      { id: "w_s2", groupId: "g", botId: "b3", taskId: "task_s2", state: "completed", groupThreadId: s2, updatedAt: 30 } as WorkerInfo
    ];
    const statuses: GroupMemberStatus[] = [
      { botId: "b1", taskId: "task_main", status: "running", threadId: main, updatedAt: 10 },
      { botId: "b2", taskId: "task_s1", status: "running", threadId: s1, updatedAt: 20 },
      { botId: "b3", taskId: "task_s2", status: "completed", threadId: s2, updatedAt: 30 }
    ];

    expect(filterThreadBoardTasks(tasks, "g", s1).map((t) => t.id)).toEqual(["t_s1"]);
    expect(filterThreadBoardTasks(tasks, "g", s2).map((t) => t.id)).toEqual(["t_s2"]);
    expect(filterThreadWorkers(workers, "g", s1).map((w) => w.id)).toEqual(["w_s1"]);
    expect(filterThreadWorkers(workers, "g", s2).map((w) => w.id)).toEqual(["w_s2"]);
    expect(filterThreadStatuses(statuses, workers, "g", s1).map((s) => s.botId)).toEqual(["b2"]);
    expect(filterThreadStatuses(statuses, workers, "g", s2).map((s) => s.botId)).toEqual(["b3"]);
  });
});
