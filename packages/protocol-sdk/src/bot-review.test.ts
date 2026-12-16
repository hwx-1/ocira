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

  it("按任务和当前尝试验收，旧版配对与默认权限保持不变", async () => {
    const { DEFAULT_ENGINE_SETTINGS, resolveEngineSettings } = await import("./settings.js");
    const { REMOTE_CAPABILITIES } = await import("./remote-e2ee.js");
    const { TaskListSyncParamsSchema } = await import("./remote-sync.js");
    const { TaskBotReviewParamsSchema } = await import("./rpc.js");
    expect(DEFAULT_ENGINE_SETTINGS.remote.allowBotReview).toBe(false);
    expect(DEFAULT_ENGINE_SETTINGS.remote.e2eeV2).toBe("off");
    expect(resolveEngineSettings({ remote: { allowApprovals: true } }).remote.allowBotReview).toBe(false);
    expect(REMOTE_CAPABILITIES).toContain("remote.task-review.v1");
    expect(TaskListSyncParamsSchema.parse({ includeBotReview: true })).toEqual({ includeBotReview: true });
    expect(TaskListSyncParamsSchema.parse({ reviewLimit: 30 })).toEqual({ reviewLimit: 30 });
    expect(TaskListSyncParamsSchema.safeParse({ reviewLimit: 31 }).success).toBe(false);
    expect(TaskListSyncParamsSchema.parse({})).toEqual({});
    const params = { taskId: "one", attemptId: "v1", decision: "accepted" };
    expect(RpcRequestSchema.safeParse({ jsonrpc: "2.0", id: 1, method: "task.reviewBotResult", params }).success).toBe(true);
    expect(TaskBotReviewParamsSchema.parse(params)).toEqual(params);
    for (const changed of [{ taskId: "" }, { attemptId: "   " }, { decision: "approve" }, { runId: "other" },
      { apply: true }, { prompt: "执行" }, { pairingId: "untrusted" }]) {
      expect(TaskBotReviewParamsSchema.safeParse({ ...params, ...changed }).success).toBe(false);
    }
  });
});
