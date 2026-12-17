import { afterEach, describe, expect, it, vi } from "vitest";
import { getReplyTimingRef, recordEngineTiming, replyTimings, startReplyTiming } from "./reply-timing";

afterEach(() => { replyTimings.clear(); vi.unstubAllGlobals(); });

describe("local reply measurements", () => {
  it("only stores fixed numeric fields and clears stale in-flight records", () => {
    recordEngineTiming({ type: "task.finished", kind: "task", status: "done", timing: { engineMs: 240 } });
    expect(replyTimings.getSnapshot()).toHaveLength(0);
    for (let i = 0; i < 25; i++) {
      recordEngineTiming({ type: "inference.timing", kind: "group", status: "done", id: "secret",
        timing: { engineMs: i, path: "secret", text: "secret", token: 12, firstTextMs: -1, firstSignalMs: "secret" } });
    }
    expect(replyTimings.getSnapshot()).toHaveLength(20);
    expect(replyTimings.getSnapshot()[0]).toEqual({ kind: "group", status: "done", engineMs: 24 });
    const pending = startReplyTiming();
    replyTimings.clear();
    pending.finish("done", { engineMs: 5 });
    expect(replyTimings.getSnapshot()).toHaveLength(0);
  });

  it("retains only numeric context budgets, never the prompt, tool names or receipts", () => {
    recordEngineTiming({ type: "inference.timing", kind: "task", status: "error", timing: {
      engineMs: 91, contextEstimatedTokens: 7020, contextWindow: 8192, contextInputLimit: 6553,
      contextSystemTokens: 850, contextToolsTokens: 6050, contextMessageTokens: 120, contextProjectedAssistantMessages: 0,
      contextRejections: 1, contextCompactions: 2, contextOmittedDetails: 3, contextOmittedMessages: -1,
      system: "private", detail: "private", toolName: "private", toolResult: "private"
    } });
    expect(replyTimings.getSnapshot()).toEqual([{ kind: "task", status: "error", engineMs: 91,
      contextInputLimit: 6553, contextSystemTokens: 850, contextToolsTokens: 6050, contextMessageTokens: 120,
      contextProjectedAssistantMessages: 0, contextEstimatedTokens: 7020, contextWindow: 8192, contextRejections: 1, contextCompactions: 2, contextOmittedDetails: 3 }]);
  });

  it("only accepts numeric source counts, never policies, skill names, paths or memory text", () => {
    startReplyTiming(() => 100).finish("done", {
      contextPolicyBlocks: 1, contextMemoryBlocks: 2, contextMemoryOmitted: 0, contextSkillBodies: 3,
      contextSkillDeferred: 4, contextSkillIndexesOmitted: 5, memory: "private", skill: "private", path: "/private"
    });
    expect(replyTimings.getSnapshot()).toEqual([{ kind: "chat", status: "done", totalMs: 0,
      contextPolicyBlocks: 1, contextMemoryBlocks: 2, contextMemoryOmitted: 0, contextSkillBodies: 3,
      contextSkillDeferred: 4, contextSkillIndexesOmitted: 5 }]);
  });

  it("drops malformed context fields for chat replies and never stores route labels", () => {
    startReplyTiming(() => 123).finish("done", {
      contextInputLimit: "6553", contextSystemTokens: -1, contextToolsTokens: Number.NaN,
      contextMessageTokens: 123.4, contextProjectedAssistantMessages: Number.MAX_SAFE_INTEGER + 1,
      contextSource: "https://private.example", contextRoute: "secret", contextWindow: 8192
    });
    expect(replyTimings.getSnapshot()).toEqual([{ kind: "chat", status: "done", totalMs: 0, contextWindow: 8192 }]);
  });

  it("handles terminal-before-commit and a later visible frame without double counting", () => {
    let tick = 50;
    const frame = vi.fn();
    vi.stubGlobal("document", { visibilityState: "visible" });
    vi.stubGlobal("window", { innerWidth: 400, innerHeight: 400 });
    vi.stubGlobal("requestAnimationFrame", frame);
    const chat = startReplyTiming(() => tick);
    tick = 56; chat.received();
    tick = 57; chat.received();
    tick = 64; chat.finish("done", { engineMs: 7, totalMs: 333, secret: "test" });
    tick = 65; chat.accepted();
    tick = 68;
    const commit = getReplyTimingRef({ ...chat.binding })!;
    const node = { isConnected: true, getBoundingClientRect: () => ({ width: 100, height: 50, top: 10, left: 10, bottom: 60, right: 110 }) } as HTMLDivElement;
    commit(node); commit(null); commit(node);
    tick = 76; frame.mock.calls[0][0]();
    chat.finish("error");
    expect(frame).toHaveBeenCalledTimes(1);
    expect(replyTimings.getSnapshot()).toEqual([{ kind: "chat", status: "done", bridgeMs: 6, acceptedMs: 15, totalMs: 14, engineMs: 7, commitMs: 18, frameMs: 26 }]);
  });

  it("does not claim invisible or unmounted replies reached the screen", () => {
    vi.stubGlobal("document", { visibilityState: "hidden" });
    const chat = startReplyTiming(() => 12);
    getReplyTimingRef(chat.binding)!({} as HTMLDivElement);
    chat.finish("cancelled");
    expect(replyTimings.getSnapshot()[0]).toEqual({ kind: "chat", status: "cancelled", totalMs: 0, commitMs: 0 });
  });
});
