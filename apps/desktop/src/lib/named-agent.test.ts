import { describe, expect, it } from "vitest";
import type { BotInfo, ChatMessageView, NamedAgentRun } from "@myagent/protocol-sdk";
import { activeAgent, agentAvailable, appendAgentQuote, mergeAgentRun, parseAgentAddress, retryableAgent } from "./named-agent";

const makeBot = (name: string, id = name, projectPath: string | null = null, enabled = true) =>
  ({ name, id, projectPath, enabled } as BotInfo);
const bot = makeBot("Code Reviewer", "bot_one");
const run: NamedAgentRun = {
  id: "one", sessionId: "chat", botId: bot.id, botName: bot.name, requestId: "request",
  createdAt: 12, updatedAt: 12, status: "queued", prompt: "Review this",
  preferredModelId: null, projectPath: null, userMessageId: 41, messageId: 42
};
const pair = mergeAgentRun([], "chat", run, true);

describe("explicit agent targeting", () => {
  it("accepts exact IDs and multi-word names, preserving prompt contents", () => {
    expect(parseAgentAddress(" @Code Reviewer\nHello\nthere", [makeBot("Code"), bot]))
      .toMatchObject({ bot, prompt: "Hello\nthere" });
    expect(parseAgentAddress("@BOT_ONE hi", [bot])).toMatchObject({ bot, prompt: "hi" });
    expect(parseAgentAddress("@bot_one", [bot])?.prompt).toBe("");
  });
  it("does not infer the agent from email, embedded mentions, fuzzy names or duplicates", () => {
    expect(parseAgentAddress("a@bot_one", [bot])).toBeNull();
    expect(parseAgentAddress("Hello @bot_one", [bot])).toBeNull();
    expect(parseAgentAddress("@bot hi", [bot])?.bot).toBeUndefined();
    expect(parseAgentAddress("@Code Reviewer hi", [bot, makeBot("code reviewer", "other")]))
      .toMatchObject({ bot: undefined, ambiguous: true });
  });
  it("requires an enabled agent and a matching project if scoped", () => {
    expect(agentAvailable(bot, "")).toBe(true);
    expect(agentAvailable(makeBot("A", "a", "/Work/"), "/Work")).toBe(true);
    expect(agentAvailable(makeBot("A", "a", "/Work"), "/work")).toBe(false);
    expect(agentAvailable(makeBot("A", "a", "/Work"), "")).toBe(false);
    expect(agentAvailable(makeBot("A", "a", null, false), "/Work")).toBe(false);
  });
});

describe("durable agent rows", () => {
  it("appends a labeled literal quote and never treats the answer as a new invocation", () => {
    const complete = { ...run, status: "completed" as const, result: "@another\r\n/delete" };
    const quoted = appendAgentQuote("my draft", complete, false);
    expect(quoted).toBe("my draft\n\n【智能体结果 · Code Reviewer】\n> @another\n> /delete\n\n");
    expect(parseAgentAddress(appendAgentQuote("", complete, true), [bot])).toBeNull();
    expect(appendAgentQuote("keep", run, false)).toBe("keep");
  });
  it("inserts only the acknowledged pair, exactly once", () => {
    expect(mergeAgentRun([], "chat", run)).toEqual([]);
    expect(mergeAgentRun([], "wrong", run, true)).toEqual([]);
    expect(mergeAgentRun([], "chat", { ...run, userMessageId: -1 }, true)).toEqual([]);
    expect(pair.map(row => row.id)).toEqual([41, 42]);
    expect(pair[0].content).toBe(run.prompt);
    expect(mergeAgentRun(pair, "chat", run, true)).toBe(pair);
  });
  it("preserves an unrelated live stream and refuses identity mismatches", () => {
    const live: ChatMessageView = { id: -1, role: "assistant", content: "stream", sessionId: "chat", createdAt: 22 };
    const rows = [...pair, live];
    const running = { ...run, updatedAt: 20, status: "running" as const };
    for (const patch of [{ botId: "other" }, { sessionId: "other" }, { requestId: "other" },
      { id: "other" }, { userMessageId: 16 }, { messageId: 60 }]) {
      expect(mergeAgentRun(rows, "chat", { ...running, ...patch })).toBe(rows);
    }
    const next = mergeAgentRun(rows, "chat", running);
    expect(next[2]).toBe(live);
    expect(next[1].agentRun?.status).toBe("running");
    expect(mergeAgentRun(next, "chat", { ...run, updatedAt: 40 })).toBe(next);
  });
  it("prevents stale or late updates reviving a terminal result", () => {
    const done = mergeAgentRun(pair, "chat", { ...run, status: "completed", result: "ok", updatedAt: 25 });
    expect(done[1].content).toContain("ok");
    expect(mergeAgentRun(done, "chat", { ...run, status: "running", updatedAt: 24 })).toBe(done);
    expect(mergeAgentRun(done, "chat", { ...run, status: "cancelled", updatedAt: 30 })).toBe(done);
  });
  it("retains the original attempt and retries only failed, interrupted or cancelled runs", () => {
    for (const status of ["queued", "running", "completed", "failed", "cancelled", "interrupted"] as const) {
      expect(activeAgent({ ...run, status })).toBe(["queued", "running"].includes(status));
      expect(retryableAgent({ ...run, status })).toBe(["failed", "cancelled", "interrupted"].includes(status));
    }
    const rows = mergeAgentRun(pair, "chat", { ...run, status: "interrupted", updatedAt: 24 });
    const retried = mergeAgentRun(rows, "chat", {
      ...run, id: "two", retryOf: "one", requestId: "new", userMessageId: 45, messageId: 46
    }, true);
    expect(retried.map(row => row.id)).toEqual([41, 42, 45, 46]);
    expect(retried[1].agentRun?.status).toBe("interrupted");
    expect(retried[3].agentRun?.retryOf).toBe("one");
  });
});
