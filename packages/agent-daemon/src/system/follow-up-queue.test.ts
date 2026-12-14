import { describe, expect, it } from "vitest";
import { decideQueuedFollowUps } from "./follow-up-queue.js";

describe("decideQueuedFollowUps", () => {
  it("本轮已开跑且等待区有消息：停止后继续续跑，不清空队列", () => {
    expect(decideQueuedFollowUps({ roundStarted: true, queuedCount: 2 })).toEqual({
      discardQueued: false,
      continueNext: true
    });
  });

  it("本轮已开跑但等待区为空：无事可做", () => {
    expect(decideQueuedFollowUps({ roundStarted: true, queuedCount: 0 })).toEqual({
      discardQueued: false,
      continueNext: false
    });
  });

  it("任务还没开跑就被取消：整体取消并清空孤立队列", () => {
    expect(decideQueuedFollowUps({ roundStarted: false, queuedCount: 3 })).toEqual({
      discardQueued: true,
      continueNext: false
    });
  });

  it("任务还没开跑也没有排队消息：不做多余写操作", () => {
    expect(decideQueuedFollowUps({ roundStarted: false, queuedCount: 0 })).toEqual({
      discardQueued: false,
      continueNext: false
    });
  });
});
