import { describe, expect, it } from "vitest";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";
import {
  applyGroupChatStreamBatch,
  applyGroupTaskStreamBatch,
  queueGroupChatStream,
  queueGroupTaskStream,
  type PendingGroupChatStream,
  type PendingGroupTaskStream
} from "./group-stream-coalesce";

describe("群聊讨论流式合批", () => {
  it("同一时间窗内的多个 token 合并为一个流条目，正文顺序不变", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "start", replyToId: 1 }, 1000);
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "delta", delta: "你", replyToId: 1 }, 1010);
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "delta", delta: "好", replyToId: 1 }, 1020);
    expect(pending.size).toBe(1);
    const next = applyGroupChatStreamBatch({}, [...pending.values()]);
    expect(next.g1).toHaveLength(1);
    expect(next.g1[0]).toMatchObject({ streamId: "s1", content: "你好", replyToId: 1, startedAt: 1000 });
  });

  it("不受影响的其他流保持引用不变（避免整页无谓重渲染）", () => {
    const existing: GroupChatStreamItem = {
      streamId: "old",
      botId: "b2",
      thinking: "",
      thinkingStartedAt: null,
      content: "已有内容",
      startedAt: 900
    };
    const prev = { g1: [existing] };
    const pending = new Map<string, PendingGroupChatStream>();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "delta", delta: "x", replyToId: 1 }, 1000);
    const next = applyGroupChatStreamBatch(prev, [...pending.values()]);
    expect(next).not.toBe(prev);
    expect(next.g1).toHaveLength(2);
    expect(next.g1[0]).toBe(existing);
    expect(prev.g1).toHaveLength(1);
  });

  it("thinking 与 body 合批后保留思考起始时间与思考耗时", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "start", replyToId: 1 }, 1000);
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "thinking", delta: "先想", replyToId: 1 }, 1100);
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "thinking", delta: "再想", replyToId: 1 }, 1200);
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "delta", delta: "答案", replyToId: 1 }, 1600);
    const next = applyGroupChatStreamBatch({}, [...pending.values()]);
    expect(next.g1[0]).toMatchObject({
      thinking: "先想再想",
      content: "答案",
      thinkingStartedAt: 1100,
      thinkingDurationMs: 500
    });
  });

  it("done / error 立即移除对应流，且无残留时不产生新数组", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "delta", delta: "x", replyToId: 1 }, 1000);
    const withStream = applyGroupChatStreamBatch({}, [...pending.values()]);
    pending.clear();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "s1", botId: "b1", phase: "done" }, 1200);
    const cleared = applyGroupChatStreamBatch(withStream, [...pending.values()]);
    expect(cleared.g1).toEqual([]);
    pending.clear();
    queueGroupChatStream(pending, { groupId: "g1", streamId: "ghost", botId: "b1", phase: "error" }, 1300);
    expect(applyGroupChatStreamBatch(cleared, [...pending.values()])).toBe(cleared);
  });
});

describe("群聊任务流式合批", () => {
  it("thinking / output 与步骤状态合并，仅 text chunk 进入正文", () => {
    const pending = new Map<string, PendingGroupTaskStream>();
    queueGroupTaskStream(
      pending,
      { taskId: "t1", nodeId: "step_1", nodeStatus: "running", nodeTitle: "实现", thinkingChunk: "思考", phase: "running" },
      1000
    );
    queueGroupTaskStream(
      pending,
      { taskId: "t1", nodeId: "step_1", nodeStatus: "running", outputChunk: "忽略", chunkKind: "status" },
      1050
    );
    queueGroupTaskStream(
      pending,
      { taskId: "t1", nodeId: "step_1", nodeStatus: "completed", outputChunk: "正文", chunkKind: "text" },
      1100
    );
    const next = applyGroupTaskStreamBatch({}, [...pending.values()]);
    expect(next.t1).toMatchObject({
      taskId: "t1",
      phase: "running",
      nodeTitle: "实现",
      thinking: "思考",
      output: "正文",
      steps: [{ id: "step_1", title: "实现", status: "completed" }]
    });
    expect(next.t1.thinkingStartedAt).toBe(1000);
    expect(next.t1.thinkingDurationMs).toBe(100);
  });

  it("合并时保留已有对象的状态与分支，只追加流式内容", () => {
    const base: GroupTaskStreamItem = {
      taskId: "t1",
      status: "running",
      thinking: "旧",
      thinkingStartedAt: 500,
      output: "旧文",
      branch: "myagent/t1",
      steps: [{ id: "step_1", title: "步骤", status: "running" }]
    };
    const pending = new Map<string, PendingGroupTaskStream>();
    queueGroupTaskStream(pending, { taskId: "t1", nodeId: "step_1", nodeStatus: "completed", outputChunk: "新", chunkKind: "text" }, 1000);
    const next = applyGroupTaskStreamBatch({ t1: base }, [...pending.values()]);
    expect(next.t1).toMatchObject({
      status: "running",
      branch: "myagent/t1",
      thinking: "旧",
      output: "旧文新",
      steps: [{ id: "step_1", title: "步骤", status: "completed" }]
    });
    expect(base.output).toBe("旧文");
  });
});
