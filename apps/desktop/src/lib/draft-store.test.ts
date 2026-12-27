import { describe, expect, it, vi } from "vitest";
import { clearDraft, draftMatchesReturn, loadDraft, saveDraft, taskDraftKey } from "./draft-store";

describe("task drafts after Bot review", () => {
  it("retains the reviewed attempt across a reload, until edited or cleared", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) });
    try {
      saveDraft("task:one", "补充主流程", "original");
      saveDraft("task:two", "普通任务");
      expect(draftMatchesReturn("task:two", undefined)).toBe(true);
      expect(draftMatchesReturn("task:two", "other")).toBe(false);
      vi.resetModules();
      const store = await import("./draft-store");
      expect(store.loadDraft("task:one")).toBe("补充主流程");
      expect(store.draftMatchesReturn("task:one", "original")).toBe(true);
      expect(store.draftMatchesReturn("task:one", undefined)).toBe(false);
      expect(store.draftMatchesReturn("task:one", "next")).toBe(false);
      store.saveDraft("task:one", "改为补充边界", "next");
      expect(store.draftMatchesReturn("task:one", "next")).toBe(true);
      store.clearDraft("task:one");
      expect(store.draftMatchesReturn("task:one", "original")).toBe(true);
      expect(store.loadDraft("task:one")).toBe("");
    } finally {
      clearDraft("task:one");
      clearDraft("task:two");
      vi.unstubAllGlobals();
    }
  });
});

it("keeps each account and primary project in a distinct new task draft", () => {
  const a = taskDraftKey("alice", "/a", null);
  const b = taskDraftKey("alice", "/b", null);
  const other = taskDraftKey("bob", "/a", null);
  try {
    saveDraft(a, "project A");
    expect(loadDraft(b)).toBe("");
    saveDraft(b, "project B");
    expect(loadDraft(taskDraftKey("alice", "/a", null))).toBe("project A");
    expect(loadDraft(b)).toBe("project B");
    expect(loadDraft(other)).toBe("");
    expect(taskDraftKey("a:b", "c", null)).not.toBe(taskDraftKey("a", "b:c", null));
  } finally {
    clearDraft(a);
    clearDraft(b);
  }
});
