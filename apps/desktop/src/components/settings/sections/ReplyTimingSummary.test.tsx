import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { setLanguage } from "../../../lib/i18n";
import { recordEngineTiming, replyTimings } from "../../../lib/reply-timing";
import { ReplyTimingSummary } from "./ReplyTimingSummary";

afterEach(() => {
  replyTimings.clear();
  setLanguage("zh");
});

function summary(timing: Record<string, unknown>, status = "error") {
  recordEngineTiming({ type: "inference.timing", kind: "task", status, timing: { engineMs: 90, ...timing } });
  return renderToStaticMarkup(<ReplyTimingSummary />);
}

describe("context budget diagnostics", () => {
  it("shows the engine's inclusive limit, estimated contributors and latest shortfall", () => {
    expect(renderToStaticMarkup(<ReplyTimingSummary />)).toBe("");
    const html = summary({
      contextWindow: 8192, contextInputLimit: 6553, contextEstimatedTokens: 7318,
      contextSystemTokens: 849, contextToolsTokens: 6060, contextMessageTokens: 409,
      contextRejections: 1, contextProjectedAssistantMessages: 2, endpoint: "private", messages: ["private"]
    });
    expect(html).toContain("本地预算拦截</span>");
    expect(html).toContain("并非服务商拒绝");
    expect(html).toContain("超出安全上限 765 tokens");
    expect(html).toContain(`安全输入上限（tokens）</dt><dd>${(6553).toLocaleString()}`);
    expect(html).toContain("系统指令（估算 tokens）</dt><dd>849");
    expect(html).toContain(`工具定义（估算 tokens）</dt><dd>${(6060).toLocaleString()}`);
    expect(html).toContain("消息及封装（估算 tokens）</dt><dd>409");
    expect(html).toContain("节选的历史回复数</dt><dd>2");
    expect(html).not.toMatch(/private|未配置|未声明/);
  });

  it("does not label an unrelated error as a local rejection or infer values from older engines", () => {
    const html = summary({ contextWindow: 8192, contextEstimatedTokens: 9999, contextRejections: 0 });
    expect(html).not.toMatch(/本地预算拦截<\/span>|并非服务商拒绝|安全输入上限|超出安全上限|工具定义/);
  });

  it("distinguishes earlier rejections from the last successful request at the exact limit", () => {
    setLanguage("en");
    const html = summary({ contextRejections: 1, contextInputLimit: 6553, contextEstimatedTokens: 6553,
      contextToolsTokens: 0, contextProjectedAssistantMessages: 1 }, "done");
    expect(html).toContain("done");
    expect(html).toContain("blocked locally before reaching the provider");
    expect(html).toContain("Tool definitions (est. tokens)</dt><dd>0");
    expect(html).toContain("prior replies excerpted</dt><dd>1");
    expect(html).not.toMatch(/exceeds|undefined/);
  });
});
