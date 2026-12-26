import { describe, expect, it } from "vitest";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";
import {
  applyGroupChatStreamBatch,
  applyGroupTaskStreamBatch,
  queueGroupChatStream,
  queueGroupTaskStream,
  shouldFlushDiscussion,
  type PendingGroupChatStream,
  type PendingGroupTaskStream
} from "./group-stream-coalesce";

describe("群聊讨论流式合批", () => {
  it("replays the published prefix without duplicating queued text or dropping the next token", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    const stream = { groupId: "g", streamId: "s", botId: "b", phase: "delta", replyToId: 2 };
    queueGroupChatStream(pending, { ...stream, delta: "开头" }, 1);
    const previous = applyGroupChatStreamBatch({}, [...pending.values()]);
    pending.clear();
    queueGroupChatStream(pending, { ...stream, delta: "中" }, 2);
    queueGroupChatStream(pending, { ...stream, delta: "开头中间", replace: true }, 3);
    queueGroupChatStream(pending, { ...stream, delta: "结尾" }, 4);
    for (const base of [previous, {}]) {
      expect(applyGroupChatStreamBatch(base, [...pending.values()]).g[0].content).toBe("开头中间结尾");
    }
  });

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
      thinking: "推理",
      content: "答案",
      thinkingStartedAt: 1100,
      thinkingDurationMs: 500
    });
  });

  it("收到公开摘要就停止推理计时，正文首段独立计时", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    const ids = { groupId: "g", streamId: "s", botId: "b" };
    queueGroupChatStream(pending, { ...ids, phase: "thinking" }, 100);
    queueGroupChatStream(pending, { ...ids, phase: "summary", summary: "先检查" }, 250);
    queueGroupChatStream(pending, { ...ids, phase: "summary", summary: "先检查环境" }, 290);
    queueGroupChatStream(pending, { ...ids, phase: "delta", delta: "正文" }, 410);
    const [item] = applyGroupChatStreamBatch({}, [...pending.values()]).g;
    expect(item).toMatchObject({ thinkingDurationMs: 150, firstTextAt: 410, summary: "先检查环境" });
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
      { taskId: "t1", nodeId: "step_1", nodeStatus: "running", nodeTitle: "实现", thinkingChunk: "旧版推理原文", phase: "running" },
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

describe("群聊首段与重试", () => {
  it("首个非空正文直接显示，分组隔离，重试/离开立即刷新", () => {
    const seen = new Set<string>();
    expect(shouldFlushDiscussion(seen, "a", "s", "delta", "")).toBe(false);
    expect(shouldFlushDiscussion(seen, "a", "s", "delta", "  \n")).toBe(false);
    expect(shouldFlushDiscussion(seen, "a", "s", "delta", "中文".repeat(500))).toBe(true);
    expect(shouldFlushDiscussion(seen, "a", "s", "delta", "次段")).toBe(false);
    expect(shouldFlushDiscussion(seen, "b", "s", "delta", "首段")).toBe(true);
    expect(shouldFlushDiscussion(seen, "a", "s", "retry")).toBe(true);
    expect(shouldFlushDiscussion(seen, "a", "s", "done")).toBe(true);
    expect(shouldFlushDiscussion(seen, "b", "s", "error")).toBe(true);
    expect(seen.size).toBe(0);
  });

  it("无明文的推理标记可以显示；重连后旧推理时长不会累加", () => {
    const pending = new Map<string, PendingGroupChatStream>();
    let state: Record<string, GroupChatStreamItem[]> = {};
    const tick = (phase: string, time: number, delta?: string) => {
      queueGroupChatStream(pending, { groupId: "g", botId: "b", streamId: "s", phase, delta, attempt: 1, waitMs: 300 }, time);
      state = applyGroupChatStreamBatch(state, [...pending.values()]);
      pending.clear();
      return state.g[0];
    };
    expect(tick("compacting", 50).compacting).toBe(true);
    expect(tick("ready", 70).compacting).toBe(false);
    expect(tick("thinking", 100).thinkingStartedAt).toBe(100);
    expect(tick("retry", 200)).toMatchObject({ thinkingStartedAt: null, retry: { retryAt: 500 } });
    expect(tick("thinking", 600, "不应显示的旧推理")).toMatchObject({ thinkingStartedAt: 600, thinking: "推理", retry: undefined });
    expect(tick("delta", 650, "  ")).toMatchObject({ thinkingDurationMs: undefined, content: "  " });
    expect(tick("delta", 800, "完成")).toMatchObject({ thinkingDurationMs: 200, content: "  完成" });
  });
});
