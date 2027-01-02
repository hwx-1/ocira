import { beforeEach, describe, expect, it } from "vitest";
import {
  clearReadCursorForThread,
  clearReadCursorsForGroup,
  isGroupUnread,
  isThreadUnread,
  loadReadCursorMap,
  markThreadRead,
  pruneDeletedThreadCursors,
  readCursorStorageKey,
  resetReadCursorMemoryForTest
} from "./group-unread";
import type { StorageLike } from "./group-last-thread";

function makeMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); }
  };
}

describe("group-unread 对话级未读游标", () => {
  beforeEach(() => {
    resetReadCursorMemoryForTest();
  });

  it("当前对话恒为已读，非当前对话有新消息显示未读，打开推进后清除（AC-13）", () => {
    const storage = makeMemoryStorage();
    expect(readCursorStorageKey("acct_1")).toBe("ocira.groupChat.read.v1:acct_1");

    const s0 = { id: "gth_s0", lastMessageAt: 1000, messageCount: 2 };
    const s1 = { id: "gth_s1", lastMessageAt: 1500, messageCount: 1 };

    // 首次无游标且消息早于打开时间：不误报
    expect(isThreadUnread(s0, undefined, { isCurrent: false, groupOpenedAt: 2000 })).toBe(false);
    // 首次无游标但消息晚于打开时间：判定未读
    expect(isThreadUnread({ ...s0, lastMessageAt: 2500 }, undefined, { isCurrent: false, groupOpenedAt: 2000 })).toBe(true);
    // 当前对话恒为 false
    expect(isThreadUnread({ ...s0, lastMessageAt: 9999, messageCount: 99 }, undefined, { isCurrent: true, groupOpenedAt: 2000 })).toBe(false);

    // 推进游标后再收到新回复
    let cursors = markThreadRead("grp_1", s0, "acct_1", storage, { now: 1600 });
    expect(isThreadUnread(s0, cursors.grp_1?.gth_s0, { isCurrent: false })).toBe(false);

    const s0Updated = { id: "gth_s0", lastMessageAt: 3000, messageCount: 3 };
    expect(isThreadUnread(s0Updated, cursors.grp_1?.gth_s0, { isCurrent: false })).toBe(true);
    expect(
      isGroupUnread("grp_1", [s0Updated, s1], cursors, {
        activeGroupId: "grp_1",
        activeThreadId: "gth_s1",
        groupOpenedAt: 2000
      })
    ).toBe(true);

    // 点开 S0 清除未读，刷新重新加载游标后保持已读
    cursors = markThreadRead("grp_1", s0Updated, "acct_1", storage, { now: 3100 });
    const reloaded = loadReadCursorMap("acct_1", storage);
    expect(isThreadUnread(s0Updated, reloaded.grp_1?.gth_s0, { isCurrent: false })).toBe(false);
    expect(
      isGroupUnread("grp_1", [s0Updated, s1], reloaded, {
        activeGroupId: "grp_1",
        activeThreadId: "gth_s1",
        groupOpenedAt: 2000
      })
    ).toBe(false);
  });

  it("删除对话/删除群/清理失效对话时同步移除未读游标", () => {
    const storage = makeMemoryStorage();
    markThreadRead("grp_1", { id: "gth_1", lastMessageAt: 100, messageCount: 1 }, "acct", storage);
    markThreadRead("grp_1", { id: "gth_2", lastMessageAt: 200, messageCount: 2 }, "acct", storage);
    markThreadRead("grp_2", { id: "gth_3", lastMessageAt: 300, messageCount: 3 }, "acct", storage);

    clearReadCursorForThread("grp_1", "gth_1", "acct", storage);
    expect(loadReadCursorMap("acct", storage).grp_1?.gth_1).toBeUndefined();
    expect(loadReadCursorMap("acct", storage).grp_1?.gth_2).toBeDefined();

    pruneDeletedThreadCursors("grp_1", new Set(["gth_valid"]), "acct", storage);
    expect(loadReadCursorMap("acct", storage).grp_1).toBeUndefined();

    clearReadCursorsForGroup("grp_2", "acct", storage);
    expect(loadReadCursorMap("acct", storage).grp_2).toBeUndefined();
  });
});
