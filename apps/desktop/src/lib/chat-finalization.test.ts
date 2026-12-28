import { describe, expect, it } from "vitest";
import { createReplyText } from "./chat-stream";
import { applyCommittedChat, parseCommittedChat, snapshotReply } from "./chat-finalization";
import type { ChatMessageView } from "@myagent/protocol-sdk";

const row = (id: number, role: ChatMessageView["role"], content: string, sessionId = "s"): ChatMessageView =>
  ({ id, role, content, sessionId, createdAt: 12 });

describe("persisted turn reconciliation", () => {
  it("replaces the replayed draft with the exact persisted answer without rebuilding history", () => {
    const old = row(1, "assistant", "此前回复");
    const user = row(2, "user", "本轮问题");
    const assistant = row(3, "assistant", "最终内容");
    const local = [old, row(-2, "user", user.content), row(-1, "assistant", "弃用草稿")];
    const saved = parseCommittedChat({ user, assistant }, "s", assistant.id)!;
    const next = applyCommittedChat(local, saved, [], undefined);
    expect(next).toEqual([old, user, assistant]);
    expect(next[0]).toBe(old);
  });

  it("retains the full legacy draft, but prefers persisted corrections without leaking the live store", () => {
    const liveText = createReplyText();
    liveText.setState("全部草稿");
    const draft = { ...row(-1, "assistant", "全"), liveText };
    expect(snapshotReply(draft)).toEqual(row(-1, "assistant", "全部草稿"));
    const assistant = row(3, "assistant", "修正后的回复");
    const saved = { user: row(2, "user", "问题"), assistant };
    expect(applyCommittedChat([draft], saved, [], undefined).at(-1)).toEqual(assistant);
  });

  it("preserves a persisted retried user row exactly once, even with an empty final reply", () => {
    const user = row(2, "user", "重试");
    const saved = parseCommittedChat({ user, assistant: null }, "s", undefined)!;
    expect(applyCommittedChat([user, row(-1, "assistant", "")], saved, [], undefined)).toEqual([user]);
  });

  it("falls back for older/mismatched events and known non-null persisted IDs", () => {
    const user = row(2, "user", "问题");
    expect(parseCommittedChat(undefined, "s", 3)).toBeNull();
    expect(parseCommittedChat({ user, assistant: row(3, "assistant", "不匹配", "other") }, "s", 3)).toBeNull();
    expect(parseCommittedChat({ user, assistant: row(3, "assistant", "不匹配") }, "s", 4)).toBeNull();
    expect(parseCommittedChat({ user, assistant: null }, "s", 3)).toBeNull();
  });
});
