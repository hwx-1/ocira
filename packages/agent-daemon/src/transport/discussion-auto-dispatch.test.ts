import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GROUP_AUTO_DISPATCH_MAX_PER_WINDOW } from "../system/group-auto-dispatch.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-discussion-auto-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
let engineSettings: typeof import("../system/settings.js").engineSettings;

interface Hub {
  discussionAutoDispatchState: Map<string, { lastDispatchedAt?: number; dispatchedAt: number[] }>;
  dispatchGroupWork: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  maybeAutoDispatchFromDiscussion(params: {
    groupId: string;
    projectPath: string;
    sourceMessageId: number;
    replies: { messageId: number; botId: string; botName: string; content: string }[];
  }): Promise<void>;
}

const conclusion = (goal: string, suggested?: string) => [
  "结论：",
  `任务目标：${goal}`,
  "具体工作：实现讨论完成后按结论自动派发任务并补齐检查",
  "交付物：可运行的代码与测试",
  "验收要求：相关单测与类型检查通过",
  ...(suggested ? [`建议执行机器人：${suggested}`] : [])
].join("\n");

let hub: Hub;

function createHub() {
  const runtime = createTestRuntime();
  const object: Hub = {
    discussionAutoDispatchState: new Map(),
    maybeAutoDispatchFromDiscussion: runtime.autoDispatch.maybeAutoDispatchFromDiscussion.bind(runtime.autoDispatch),
    dispatchGroupWork: vi.fn((params: { targets: { id: string; name: string }[] }) => params.targets.map((bot) => ({
      botId: bot.id, botName: bot.name, workerId: "worker_" + bot.id, taskId: "task_" + bot.id, status: "accepted"
    }))),
    emit: vi.fn()
  };
  const busy = new Set<string>();
  Object.assign(runtime.dispatch, { busyGroupBotIds: () => busy, dispatchGroupWork: object.dispatchGroupWork });
  Object.assign(runtime.events, { emit: object.emit });
  Object.assign(runtime.autoDispatch, { discussionAutoDispatchState: object.discussionAutoDispatchState });
  return { hub: object, busy };
}

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime } = await import("../testing/daemon-runtime.js"));
  ({ engineSettings } = await import("../system/settings.js"));
  db.createBot({ id: "dev", name: "研发", avatar: "", persona: "写代码修 bug", preferredModelId: null, directory: home });
  db.createBot({ id: "qa", name: "质检", avatar: "", persona: "端到端核对交付", preferredModelId: null, directory: home });
  ({ hub } = createHub());
});

afterAll(() => {
  vi.restoreAllMocks();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("讨论结束后的自动派活", () => {
  it("serializes duplicate launches, releases a failed slot and remembers old receipts", async () => {
    const { hub: local } = createHub();
    const groupId = "g_concurrent";
    db.createGroup({ id: groupId, name: "并发", projectPath: home, isolation: "worktree" });
    db.addGroupMember(groupId, "dev");
    const source = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "开始", taskId: null });
    const input = { groupId, projectPath: home, sourceMessageId: source.id,
      replies: [{ messageId: source.id + 1, botId: "dev", botName: "研发", content: conclusion("实现并发派活") }] };
    local.dispatchGroupWork.mockRejectedValueOnce(new Error("offline"));
    const results = await Promise.allSettled([1, 2, 3].map(() => local.maybeAutoDispatchFromDiscussion(input)));
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(local.dispatchGroupWork).toHaveBeenCalledTimes(2);
    expect(db.getGroupMessages(groupId).filter(m => m.meta?.taskSessionBatch)).toHaveLength(1);
    for (let i = 0; i < 501; i++) {
      db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "继续", taskId: null });
    }
    const { hub: restarted } = createHub();
    await restarted.maybeAutoDispatchFromDiscussion(input);
    expect(restarted.dispatchGroupWork).not.toHaveBeenCalled();
  });

  it("把结论派给点名成员，落一条可展示的批次消息，并对同一消息只派一次", async () => {
    const groupId = "g_auto_once";
    db.createGroup({ id: groupId, name: "自动派活", projectPath: home, isolation: "worktree" });
    db.addGroupMember(groupId, "dev");
    db.addGroupMember(groupId, "qa");
    const source = db.appendGroupMessage({
      groupId, sender: "user", botId: null, kind: "text", content: "讨论一下下一步怎么做", taskId: null, meta: { mode: "chat" }
    });
    const replies = [{ messageId: source.id + 1, botId: "qa", botName: "质检", content: conclusion("修复群聊自动派活", "研发") }];

    await hub.maybeAutoDispatchFromDiscussion({ groupId, projectPath: home, sourceMessageId: source.id, replies });

    expect(hub.dispatchGroupWork).toHaveBeenCalledTimes(1);
    const dispatchParams = hub.dispatchGroupWork.mock.calls[0][0];
    expect(dispatchParams).toMatchObject({
      groupId, mode: "task", sourceMessageId: source.id,
      targets: [expect.objectContaining({ id: "dev" })]
    });
    expect(dispatchParams.content).toContain("任务目标：修复群聊自动派活");
    expect(dispatchParams.content).toContain("【依据群聊讨论结论自动派活】");

    const messages = db.getGroupMessages(groupId);
    const batch = messages.find((message) => message.meta?.autoDispatchFromChat === true);
    expect(batch?.content).toContain("根据群聊结论自动派活：研发");
    expect(batch?.meta).toMatchObject({
      autoDispatchFromChat: true,
      sourceMessageId: source.id,
      goal: "修复群聊自动派活",
      taskSessionBatch: true,
      mode: "task",
      dispatches: [expect.objectContaining({ botId: "dev", taskId: "task_dev" })]
    });
    expect(hub.emit).toHaveBeenCalledWith({
      type: "group.message", groupId, threadId: source.threadId,
      message: expect.objectContaining({ id: batch?.id, threadId: source.threadId })
    });

    // 同一用户消息再次判定：幂等，不重复派发、不再落消息
    await hub.maybeAutoDispatchFromDiscussion({ groupId, projectPath: home, sourceMessageId: source.id, replies });
    expect(hub.dispatchGroupWork).toHaveBeenCalledTimes(1);
    expect(db.getGroupMessages(groupId).filter((message) => message.meta?.autoDispatchFromChat === true)).toHaveLength(1);
  });

  it("同一结论换一条消息也不重复派；冷却内的新结论同样跳过", async () => {
    const groupId = "g_auto_dedupe";
    db.createGroup({ id: groupId, name: "去重", projectPath: home, isolation: "worktree" });
    db.addGroupMember(groupId, "dev");
    const first = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "一", taskId: null });
    const replies = [{ messageId: first.id + 1, botId: "dev", botName: "研发", content: conclusion("补齐并行派活入口") }];
    await hub.maybeAutoDispatchFromDiscussion({ groupId, projectPath: home, sourceMessageId: first.id, replies });
    expect(hub.dispatchGroupWork).toHaveBeenCalledTimes(1);

    // 新用户消息、同样的结论 → duplicate-goal
    const second = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "二", taskId: null });
    await hub.maybeAutoDispatchFromDiscussion({
      groupId, projectPath: home, sourceMessageId: second.id,
      replies: [{ messageId: second.id + 1, botId: "dev", botName: "研发", content: conclusion("补齐并行派活入口") }]
    });
    expect(hub.dispatchGroupWork).toHaveBeenCalledTimes(1);

    // 新结论但还在冷却窗口内 → 不派活
    const third = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "三", taskId: null });
    await hub.maybeAutoDispatchFromDiscussion({
      groupId, projectPath: home, sourceMessageId: third.id,
      replies: [{ messageId: third.id + 1, botId: "dev", botName: "研发", content: conclusion("另一个新任务") }]
    });
    expect(hub.dispatchGroupWork).toHaveBeenCalledTimes(1);
  });

  it("窗口上限触发时落一条暂停提示；成员全忙或关闭开关时不派活", async () => {
    const { hub: capped } = createHub();
    const groupId = "g_auto_cap";
    db.createGroup({ id: groupId, name: "上限", projectPath: home, isolation: "worktree" });
    db.addGroupMember(groupId, "dev");
    const now = Date.now();
    capped.discussionAutoDispatchState.set(groupId, {
      lastDispatchedAt: now - 60_000,
      dispatchedAt: Array.from({ length: GROUP_AUTO_DISPATCH_MAX_PER_WINDOW }, (_, idx) => now - (60_000 - idx * 5_000))
    });
    const source = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "四", taskId: null });
    await capped.maybeAutoDispatchFromDiscussion({
      groupId, projectPath: home, sourceMessageId: source.id,
      replies: [{ messageId: source.id + 1, botId: "dev", botName: "研发", content: conclusion("超限任务") }]
    });
    expect(capped.dispatchGroupWork).not.toHaveBeenCalled();
    expect(db.getGroupMessages(groupId).some((message) => message.meta?.stopped === true && String(message.content).includes("自动派活已暂停"))).toBe(true);

    // 成员全忙 → no-target，不落半成品消息
    const { hub: busyHub, busy: busySet } = createHub();
    busySet.add("dev");
    const busyGroup = "g_auto_busy";
    db.createGroup({ id: busyGroup, name: "占用", projectPath: home, isolation: "worktree" });
    db.addGroupMember(busyGroup, "dev");
    const busySource = db.appendGroupMessage({ groupId: busyGroup, sender: "user", botId: null, kind: "text", content: "五", taskId: null });
    await busyHub.maybeAutoDispatchFromDiscussion({
      groupId: busyGroup, projectPath: home, sourceMessageId: busySource.id,
      replies: [{ messageId: busySource.id + 1, botId: "dev", botName: "研发", content: conclusion("忙时任务") }]
    });
    expect(busyHub.dispatchGroupWork).not.toHaveBeenCalled();
    expect(db.getGroupMessages(busyGroup).some((message) => message.meta?.autoDispatchFromChat === true)).toBe(false);

    // 关闭开关 → 完全不判定、不派活
    const { hub: offHub } = createHub();
    const offGroup = "g_auto_off";
    db.createGroup({ id: offGroup, name: "关闭", projectPath: home, isolation: "worktree" });
    db.addGroupMember(offGroup, "dev");
    engineSettings.update({ execution: { groupChatAutoDispatch: false } });
    try {
      const offSource = db.appendGroupMessage({ groupId: offGroup, sender: "user", botId: null, kind: "text", content: "六", taskId: null });
      await offHub.maybeAutoDispatchFromDiscussion({
        groupId: offGroup, projectPath: home, sourceMessageId: offSource.id,
        replies: [{ messageId: offSource.id + 1, botId: "dev", botName: "研发", content: conclusion("关闭时任务") }]
      });
      expect(offHub.dispatchGroupWork).not.toHaveBeenCalled();
    } finally {
      engineSettings.update({ execution: { groupChatAutoDispatch: true } });
    }
  });

  it("支持多成员并行自动派活：按各自任务指令分别开工并聚合为同一批次展示", async () => {
    const { hub: multiHub } = createHub();
    const groupId = "g_auto_parallel";
    db.createGroup({ id: groupId, name: "并行自动派活", projectPath: home, isolation: "worktree" });
    db.addGroupMember(groupId, "dev");
    db.addGroupMember(groupId, "qa");
    const source = db.appendGroupMessage({
      groupId, sender: "user", botId: null, kind: "text", content: "按方案并行开工吧", taskId: null, meta: { mode: "chat" }
    });
    const replies = [{
      messageId: source.id + 1,
      botId: "dev",
      botName: "研发",
      content: [
        "好，分工如下：",
        "```dispatch",
        JSON.stringify([
          { bot: "研发", goal: "重构派活后端", work: "修改 ws-server 自动派活逻辑" },
          { bot: "质检", goal: "补齐群聊回归测试", work: "增加并行派活单测并验证通过" }
        ]),
        "```"
      ].join("\n")
    }];

    await multiHub.maybeAutoDispatchFromDiscussion({ groupId, projectPath: home, sourceMessageId: source.id, replies });

    expect(multiHub.dispatchGroupWork).toHaveBeenCalledTimes(2);
    expect(multiHub.dispatchGroupWork.mock.calls[0][0].targets[0].id).toBe("dev");
    expect(multiHub.dispatchGroupWork.mock.calls[0][0].content).toContain("重构派活后端");
    expect(multiHub.dispatchGroupWork.mock.calls[1][0].targets[0].id).toBe("qa");
    expect(multiHub.dispatchGroupWork.mock.calls[1][0].content).toContain("补齐群聊回归测试");

    const batch = db.getGroupMessages(groupId).find((message) => message.meta?.autoDispatchFromChat === true);
    expect(batch?.content).toContain("研发、质检");
    expect(batch?.meta).toMatchObject({
      taskSessionBatch: true,
      goals: ["重构派活后端", "补齐群聊回归测试"],
      dispatches: [
        expect.objectContaining({ botId: "dev", taskId: "task_dev" }),
        expect.objectContaining({ botId: "qa", taskId: "task_qa" })
      ]
    });
  });
});
