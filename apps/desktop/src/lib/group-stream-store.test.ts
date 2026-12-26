import { expect, it } from "vitest";
import { createGroupStreamStore } from "./group-stream-store";
import { applyGroupChatStreamBatch, applyGroupTaskStreamBatch, queueGroupChatStream, queueGroupTaskStream,
  type PendingGroupChatStream, type PendingGroupTaskStream } from "./group-stream-coalesce";
import type { GroupMessageView } from "./workspace-types";

it("keeps layout, other replies and history stable during concurrent deltas and atomically commits a receipt", () => {
  const store = createGroupStreamStore();
  const push = (streamId: string, phase: string, delta?: string) => {
    const pending = new Map<string, PendingGroupChatStream>();
    queueGroupChatStream(pending, { groupId: "g", botId: streamId, streamId, phase, replyToId: 1, delta }, 10);
    store.updateChats(prev => applyGroupChatStreamBatch(prev, [...pending.values()]));
  };
  push("A", "start");
  push("B", "start");
  const before = store.getState();
  for (let i = 0; i < 500; i++) push("A", "delta", "字");
  const after = store.getState();
  expect(after.roster).toBe(before.roster);
  expect(after.messages).toBe(before.messages);
  expect(after.chats.g[1]).toBe(before.chats.g[1]);
  expect(after.chats.g[0].content).toHaveLength(500);
  const receipt: GroupMessageView = { id: 2, sender: "bot", botId: "A", groupId: "g", taskId: null, content: "完成",
    kind: "text", meta: { mode: "chat", replyToId: 1 }, createdAt: 123 };
  const renders: number[][] = [];
  store.subscribe(s => renders.push([s.messages.g.length, s.roster.g.length]));
  store.accept("g", [receipt]);
  store.accept("g", [receipt]);
  push("A", "done");
  expect(renders).toEqual([[1, 1]]);
  expect(store.getState().roster.g[0].botId).toBe("B");
});

it("only changes the task overview when a step actually changes, keeping the transcript local", () => {
  const store = createGroupStreamStore();
  function append(nodeStatus: string) {
    const queue = new Map<string, PendingGroupTaskStream>();
    queueGroupTaskStream(queue, { taskId: "t", nodeId: "n", nodeStatus, nodeTitle: "测试", outputChunk: "a", chunkKind: "text" }, 1);
    store.updateTasks(prev => applyGroupTaskStreamBatch(prev, [...queue.values()]));
  }
  append("running");
  const progress = store.getState().progress;
  for (let i = 0; i < 100; i++) append("running");
  expect(store.getState().progress).toBe(progress);
  expect(store.getState().tasks.t.output).toHaveLength(101);
  append("completed");
  expect(store.getState().progress.t.steps?.[0].status).toBe("completed");
});

it("replaces stale content, never uses private thinking as an outline", () => {
  const queue = new Map<string, PendingGroupChatStream>();
  const ev = { groupId: "g", streamId: "s", botId: "b", replyToId: 1 };
  queueGroupChatStream(queue, { ...ev, phase: "thinking", delta: "private" }, 1);
  queueGroupChatStream(queue, { ...ev, phase: "summary", summary: "公开依据" }, 2);
  queueGroupChatStream(queue, { ...ev, phase: "delta", delta: "旧正文" }, 3);
  const state = applyGroupChatStreamBatch({}, [...queue.values()]);
  expect(JSON.stringify(state)).not.toContain("private");
  expect(state.g[0]).toMatchObject({ summary: "公开依据", firstTextAt: 3 });
  queue.clear();
  queueGroupChatStream(queue, { ...ev, phase: "delta", delta: "旧尾部" }, 4);
  queueGroupChatStream(queue, { ...ev, phase: "delta", delta: "更正", replace: true, summary: "" }, 5);
  queueGroupChatStream(queue, { ...ev, phase: "delta", delta: "完成" }, 6);
  expect(applyGroupChatStreamBatch(state, [...queue.values()]).g[0]).toMatchObject({ content: "更正完成", summary: "" });
});
