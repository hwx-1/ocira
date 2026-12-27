import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NamedAgentRun } from "@myagent/protocol-sdk";
import { AgentActivity, NamedAgentCard } from "./NamedAgents";

const live: NamedAgentRun = {
  id: "id", botId: "bot", sessionId: "s", requestId: "r", prompt: "text", botName: "Review",
  status: "running", preferredModelId: "Model", reasoningEffort: "high", projectPath: null,
  createdAt: 1, updatedAt: 2, userMessageId: 3, messageId: 4
};
const render = (patch: Partial<NamedAgentRun>, offline = false) => renderToStaticMarkup(
  <NamedAgentCard avatar="🛡️" run={{ ...live, ...patch }} disabled={offline} stale={false} busy={false}
    onCancel={async () => undefined} onRetry={async () => false} />);

describe("agent cards", () => {
  it("resolves the same member portrait in the message and the live activity list", () => {
    const list = renderToStaticMarkup(<AgentActivity runs={[live]} stale={false}
      botsById={new Map([[live.botId, { avatar: "shield" }]])} />);
    for (const html of [render({}), list]) expect(html).toContain('data-avatar="shield"');
  });
  it("exposes only the matching action and marks stale/offline state", () => {
    expect(render({})).toContain("取消 Review");
    expect(render({})).not.toContain("重试 Review");
    expect(render({}, true)).toContain("状态待同步");
    expect(render({}, true)).toContain("disabled");
    expect(render({ status: "failed", error: "unavailable" })).toContain("unavailable");
    expect(render({ status: "interrupted" })).toContain("重试 Review");
  });
  it("shows returned text without injecting HTML or offering retries for a finished run", () => {
    const output = render({ status: "completed", result: "<b>answer</b>", actualModelId: "chosen" });
    expect(output).toContain("&lt;b&gt;answer");
    expect(output).toContain("chosen · high");
    expect(output).not.toContain("重试 Review");
    expect(output).not.toContain("取消 Review");
  });
  it("renders the current live set; no placeholder activity for an empty chat", () => {
    expect(renderToStaticMarkup(<AgentActivity runs={[]} stale={false} />)).toBe("");
    expect(renderToStaticMarkup(<AgentActivity runs={[{ ...live, status: "completed" }]} stale={false} />)).toBe("");
    const list = renderToStaticMarkup(<AgentActivity runs={[live, { ...live, id: "2", botName: "Test" }]} stale={false} />);
    expect(list).toContain("智能体活动 · 2");
    expect(list).toContain("Review");
    expect(list).toContain("Test");
  });
});
