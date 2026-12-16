import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BotRun } from "@myagent/protocol-sdk";
import { RunHistory } from "./BotsPanel";

const base: BotRun = { id: "first", automationId: "auto", botId: "qa", triggerType: "manual",
  status: "completed", taskId: "task", prompt: "验证报告", scheduledKey: null, deliveryId: null,
  eventName: null, workerId: null, projectPath: null, result: "结果与检查一致", error: null,
  createdAt: 1, startedAt: 1, finishedAt: 50, updatedAt: 50 };
const current: BotRun = {
  ...base, id: "latest", review: { state: "pending", attemptId: "a1" },
  checkpoint: { taskId: "task", status: "completed", attemptId: "a1", round: 3, completed: 2, total: 2,
    failed: 0, verified: 1, possibleChanges: true, totalChecks: 3, passedChecks: 3, updatedAt: 50,
    delivery: "task_branch", commitSha: "ab".repeat(20) }
};
const props = { onOpenTask: vi.fn(), onCancel: vi.fn(), onRetry: vi.fn(), onReview: vi.fn() };

describe("Bot 验收清单", () => {
  it("显示核验过的 PR、检查和对应版本，停用脱离来源的重试", () => {
    const runs: BotRun[] = [{ ...base, gitHubCheck: { repository: "acme/project", pullNumber: 5,
      headSha: "cd".repeat(20), checkId: 11, checkName: "unit", pullUrl: "https://github.com/acme/project/pull/5" } }];
    const html = renderToStaticMarkup(<RunHistory runs={runs} {...props} />);
    expect(html).toContain("acme/project#5");
    expect(html).toContain("cdcdcdcdcd");
    expect(html).toContain("unit");
    expect(html).not.toContain("重试为新运行");
  });
  it("先显示待决事项，展示提交版本和检查数，用原任务查看结果", () => {
    const runs = [base, current, { ...base, id: "q", status: "queued" as const },
      { ...base, id: "ask", status: "waiting_input" as const, result: "要选哪个分支？" }];
    const html = renderToStaticMarkup(<RunHistory runs={runs} {...props} />);
    const labels = ["待我决定", "跟进中", "可验收", "历史"].map(t => html.indexOf(t));
    expect(labels.every((v, i) => v >= 0 && (!i || v > labels[i-1]))).toBe(true);
    for (const value of ["要选哪个分支？", "ababababab", "3/3", "结果与检查一致", "接受结果", "退回并补充"]) expect(html).toContain(value);
  });
  it("旧记录或已处理回执不提供验收按钮", () => {
    const runs = [base, { ...current, review: { state: "accepted" as const, attemptId: "a1", decidedAt: 51 } }];
    const html = renderToStaticMarkup(<RunHistory runs={runs} {...props} />);
    expect(html).toContain("已接受");
    expect(html).not.toContain("接受结果");
    expect(html).not.toContain("退回并补充");
  });
});
