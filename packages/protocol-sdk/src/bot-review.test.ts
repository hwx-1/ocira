import { describe, expect, it } from "vitest";
import { botRunBucket, type BotRunStatus } from "./bots.js";
import { RpcRequestSchema } from "./rpc.js";

describe("Bot 工作清单", () => {
  it("使用用户下一步聚合，不修改原有状态含义", () => {
    const cases: Array<[BotRunStatus, string]> = [
      ["waiting_approval", "decision"], ["waiting_input", "decision"], ["queued", "tracking"],
      ["running", "tracking"], ["failed", "history"], ["interrupted", "history"],
      ["completed", "history"], ["cancelled", "history"], ["skipped", "history"]
    ];
    for (const [status, bucket] of cases) expect(botRunBucket({ status })).toBe(bucket);
  });
  it("只有仍待核对的已完成回执可验收", () => {
    const review = { state: "pending", attemptId: "one" } as const;
    expect(botRunBucket({ status: "completed", review })).toBe("review");
    expect(botRunBucket({ status: "failed", review })).toBe("history");
    for (const state of ["accepted", "returned", "superseded"] as const) {
      expect(botRunBucket({ status: "completed", review: { state, attemptId: "one" } })).toBe("history");
    }
    expect(RpcRequestSchema.safeParse({ jsonrpc: "2.0", id: 1, method: "bot.run.review",
      params: { runId: "one", attemptId: "one", decision: "accepted" } }).success).toBe(true);
  });
});
