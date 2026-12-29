import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { UsageStats } from "@myagent/protocol-sdk";
import { ContextUsageEntry, summarizeContextUsage } from "./ContextUsageEntry";

const usage = (totals: Partial<UsageStats["totals"]>): UsageStats => ({
  days: 365,
  taskId: "task-1",
  totals: { requests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, successRate: 1, ...totals },
  daily: [],
  byModel: [],
  bySource: [],
  tools: [],
  streakDays: 0,
  activeDays: 0,
  longestSessionMs: 0
});

describe("context usage entry", () => {
  it("keeps the existing comma-formatted token label and lists only real figures", () => {
    const summary = summarizeContextUsage(usage({ inputTokens: 98_000, outputTokens: 20_287, cachedInputTokens: 12_000, requests: 7 }));
    expect(summary.label).toBe("上下文 118,287 tokens");
    expect(summary.rows.map((row) => row.key)).toEqual(["input", "output", "cachedInput", "requests"]);
    expect(summary.rows[0].value).toBe("98,000 tokens");
  });

  it("drops rows without data and never invents a window or percentage", () => {
    const bare = summarizeContextUsage(usage({ requests: 2, inputTokens: 500, outputTokens: 0 }));
    expect(bare.rows.map((row) => row.key)).toEqual(["input", "output", "requests"]);
    expect(bare.rows.map((row) => row.value).join(" ")).not.toContain("%");
    const withWindow = summarizeContextUsage(usage({ inputTokens: 500, outputTokens: 100 }), 128_000);
    expect(withWindow.rows.at(-1)).toEqual({ key: "window", label: "当前模型窗口", value: "128,000 tokens" });
  });

  it("renders a 28px round trigger labelled with the full token text", () => {
    const html = renderToStaticMarkup(<ContextUsageEntry usage={usage({ inputTokens: 98_000, outputTokens: 20_287 })} />);
    expect(html).toContain('aria-label="上下文 118,287 tokens"');
    expect(html).toContain("h-7 w-7");
    expect(html).toContain("rounded-full");
    expect(html).toContain('aria-expanded="false"');
    // 浮层默认收起，hover / focus 后才出现
    expect(html).not.toContain('role="dialog"');
  });
});
