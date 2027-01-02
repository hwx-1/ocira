import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLastThreadForGroup,
  clearLastThreadIfMatches,
  getLastThreadId,
  lastThreadStorageKey,
  resetLastThreadMemoryForTest,
  resolveGroupThreadIdForEntry,
  saveLastThreadId,
  sortGroupThreads,
  type StorageLike
} from "./group-last-thread";
import type { GroupThreadInfo } from "./workspace-types";

function makeMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => { data.set(k, v); },
    removeItem: (k) => { data.delete(k); }
  };
}

function makeThread(id: string, patch: Partial<GroupThreadInfo> = {}): GroupThreadInfo {
  return {
    id,
    groupId: "grp_1",
    title: id,
    isDefault: false,
    messageCount: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...patch
  };
}

describe("group-last-thread 最近对话持久化与回退", () => {
  beforeEach(() => {
    resetLastThreadMemoryForTest();
  });

  it("按 accountKey 隔离存储键并在删群/删对话时清理", () => {
    const storage = makeMemoryStorage();
    expect(lastThreadStorageKey("acct_a")).toBe("ocira.groupChat.lastThread.v1:acct_a");

    saveLastThreadId("grp_1", "gth_s1", "acct_a", storage, 2000);
    saveLastThreadId("grp_1", "gth_s2", "acct_b", storage, 2001);

    expect(getLastThreadId("grp_1", "acct_a", storage)).toBe("gth_s1");
    expect(getLastThreadId("grp_1", "acct_b", storage)).toBe("gth_s2");

    clearLastThreadIfMatches("grp_1", "gth_other", "acct_a", storage);
    expect(getLastThreadId("grp_1", "acct_a", storage)).toBe("gth_s1");

    clearLastThreadIfMatches("grp_1", "gth_s1", "acct_a", storage);
    expect(getLastThreadId("grp_1", "acct_a", storage)).toBeNull();

    clearLastThreadForGroup("grp_1", "acct_b", storage);
    expect(getLastThreadId("grp_1", "acct_b", storage)).toBeNull();
  });

  it("localStorage 异常时静默降级为内存记忆，不抛出", () => {
    const broken: StorageLike = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("quota"); },
      removeItem: () => { throw new Error("blocked"); }
    };
    saveLastThreadId("grp_1", "gth_mem", "acct_x", broken, 3000);
    expect(getLastThreadId("grp_1", "acct_x", broken)).toBe("gth_mem");
  });

  it("按 lastMessageAt ?? updatedAt 倒序排列，默认对话不置顶（Q2 / D-10）", () => {
    const threads = [
      makeThread("gth_main", { title: "主对话", isDefault: true, updatedAt: 5000, lastMessageAt: 2000 }),
      makeThread("gth_new", { title: "新专题", updatedAt: 3000, lastMessageAt: 4000 }),
      makeThread("gth_empty", { title: "新对话", updatedAt: 3500 })
    ];
    expect(sortGroupThreads(threads).map((t) => t.id)).toEqual(["gth_new", "gth_empty", "gth_main"]);
  });

  it("进入回退顺序：有效记忆 -> 最近活跃 -> 默认对话（AC-08）", () => {
    const threads = [
      makeThread("gth_main", { isDefault: true, updatedAt: 1000, lastMessageAt: 1000 }),
      makeThread("gth_recent", { updatedAt: 2000, lastMessageAt: 3000 }),
      makeThread("gth_mid", { updatedAt: 1500, lastMessageAt: 1500 })
    ];
    expect(resolveGroupThreadIdForEntry(threads, "gth_mid", "gth_main")).toBe("gth_mid");
    expect(resolveGroupThreadIdForEntry(threads, "gth_deleted", "gth_main")).toBe("gth_recent");
    expect(resolveGroupThreadIdForEntry([], "gth_deleted", "gth_main")).toBe("gth_main");
  });
});
