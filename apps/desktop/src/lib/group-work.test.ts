import { describe, expect, it } from "vitest";
import type { GroupTaskStreamItem } from "../hooks/useCollab";
import type { GroupBoardTaskView } from "./workspace-types";
import { boardOwner, currentStep, reportedPercent, workIndex, workTone } from "./group-work";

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

  it("names the blocking task once, excluding finished dependencies", () => {
    const tasks = [job("a", { title: "确认交互", status: "completed" }),
      job("b", { title: "实现搜索", status: "failed" }),
      job("c", { title: "测试", status: "waiting_dependency", prerequisiteId: "b", dependencyIds: ["a", "b"] })];
    expect(workIndex(tasks, {}).get(tasks[2]).detail).toBe("实现搜索 · 失败");
  });
});
