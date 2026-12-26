import { describe, expect, it } from "vitest";
import { buildGroupTaskSeed, patchExternalTask } from "./group-task-open";
import type { BotInfo, GroupInfo, GroupMemberStatus, GroupMessageView, WorkerInfo } from "./workspace-types";

const bot: BotInfo = {
  id: "bot-fe",
  name: "前端小狐狸",
  avatar: "fox",
  persona: "React 工程师",
  projectPath: "/repo/app",
  preferredModelId: null,
  directory: "/bots/bot-fe",
  approvalMode: "policy",
  createdBy: "user",
  expertId: null,
  enabled: true,
  createdAt: 100,
  updatedAt: 100
};

const group: GroupInfo = {
  id: "grp-1",
  name: "研发协作群",
  projectPath: "/repo/app",
  isolation: "worktree",
  memberIds: ["bot-fe"],
  createdAt: 100,
  updatedAt: 100
};

const worker: WorkerInfo = {
  id: "wk-1",
  agentKind: "builtin",
  agent: null,
  botId: "bot-fe",
  groupId: "grp-1",
  projectPath: "/repo/app",
  taskId: "task-group-1",
  runId: null,
  runTaskId: null,
  state: "running",
  round: 2,
  keepOpen: true,
  paused: false,
  queuedInstructions: 0,
  currentInstructionId: null,
  terminalId: null,
  releasedAt: null,
  worktreePath: "/repo/app/.worktrees/wk-1",
  branchName: "myagent/wk-1",
  baseRef: "main",
  createdAt: 1000,
  updatedAt: 2000
};

describe("group-task-open", () => {
  it("builds a zero-flicker TaskSummary seed from group worker, status, and messages", () => {
    const statuses: Record<string, GroupMemberStatus[]> = {
      "grp-1": [{ botId: "bot-fe", status: "awaiting_approval", taskId: "task-group-1", updatedAt: 2500 }]
    };
    const messages: Record<string, GroupMessageView[]> = {
      "grp-1": [
        {
          id: 1,
          groupId: "grp-1",
          sender: "bot",
          botId: "bot-fe",
          kind: "progress",
          content: "正在重构登录表单",
          taskId: "task-group-1",
          meta: null,
          createdAt: 2400
        }
      ]
    };

    const seed = buildGroupTaskSeed("task-group-1", {
      workers: [worker],
      groups: [group],
      bots: [bot],
      groupStatuses: statuses,
      groupMessages: messages
    });

    expect(seed).toMatchObject({
      id: "task-group-1",
      groupId: "grp-1",
      botId: "bot-fe",
      workerId: "wk-1",
      workspacePath: "/repo/app",
      status: "running",
      isolation: "worktree",
      worktreePath: "/repo/app/.worktrees/wk-1",
      branchName: "myagent/wk-1",
      worktreeState: "active",
      round: 2,
      prompt: "正在重构登录表单",
      title: "前端小狐狸 · 研发协作群"
    });
  });

  it("keeps an old task's failed receipt when the Bot has since moved on to a discussion", () => {
    const seed = buildGroupTaskSeed("task-group-1", {
      workers: [{ ...worker, state: "released", worktreePath: null, branchName: null }],
      groups: [group], bots: [bot],
      groupStatuses: { "grp-1": [{ botId: bot.id, taskId: null, status: "completed", updatedAt: 4000 }] },
      groupMessages: { "grp-1": [{
        id: 2, groupId: group.id, sender: "system", botId: bot.id, taskId: worker.taskId, kind: "result",
        content: "工作树创建失败", meta: { status: "failed" }, createdAt: 3000
      }] }
    });
    expect(seed).toMatchObject({ status: "failed", isolation: "worktree", worktreePath: null });
  });

  it("returns undefined for unrelated task IDs", () => {
    expect(
      buildGroupTaskSeed("task-unknown", {
        workers: [worker],
        groups: [group],
        bots: [bot]
      })
    ).toBeUndefined();
  });

  it("patches an external task immutably and preserves identity on misses", () => {
    const seed = buildGroupTaskSeed("task-group-1", {
      workers: [worker],
      groups: [group],
      bots: [bot]
    })!;
    const initial = { [seed.id]: seed };
    expect(patchExternalTask(initial, "missing", (t) => ({ ...t, status: "completed" }))).toBe(initial);

    const updated = patchExternalTask(initial, seed.id, (t) => ({ ...t, status: "completed", worktreeState: "applied" }));
    expect(updated).not.toBe(initial);
    expect(updated[seed.id]).toMatchObject({ status: "completed", worktreeState: "applied" });
  });
});
