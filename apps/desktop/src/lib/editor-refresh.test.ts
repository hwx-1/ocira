import { afterEach, describe, expect, it, vi } from "vitest";
import { belongsToRoot, canReload, createRefreshBatch } from "./editor-refresh";

describe("editor refresh", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("coalesces a burst and does not starve continuous writers", async () => {
    vi.useFakeTimers();
    const flush = vi.fn(async () => {});
    const batch = createRefreshBatch(flush);
    for (let i = 0; i < 100; i++) batch.request();
    await vi.advanceTimersByTimeAsync(119);
    batch.request();
    expect(flush).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(flush).toHaveBeenCalledTimes(1);
    batch.request();
    batch.dispose();
    await vi.advanceTimersByTimeAsync(200);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("permits a single in-flight batch and a single trailing pass", async () => {
    vi.useFakeTimers();
    let resolve!: () => void;
    const flush = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const batch = createRefreshBatch(flush);
    batch.request();
    await vi.advanceTimersByTimeAsync(120);
    for (let i = 0; i < 100; i++) batch.request();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(flush).toHaveBeenCalledTimes(1);
    resolve();
    await vi.advanceTimersByTimeAsync(120);
    expect(flush).toHaveBeenCalledTimes(2);
    batch.request();
    batch.dispose();
    resolve();
    await vi.advanceTimersByTimeAsync(200);
    expect(flush).toHaveBeenCalledTimes(2);
  });

  it("reports failures and allows future refreshes", async () => {
    vi.useFakeTimers();
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const flush = vi.fn(async () => {}).mockRejectedValueOnce(new Error("offline"));
    const batch = createRefreshBatch(flush);
    batch.request();
    await vi.advanceTimersByTimeAsync(120);
    expect(report).toHaveBeenCalledTimes(1);
    batch.request();
    await vi.advanceTimersByTimeAsync(120);
    expect(flush).toHaveBeenCalledTimes(2);
    batch.dispose();
  });

  it("keeps changes scoped to the correct project", () => {
    expect(belongsToRoot("/work/app/a", "/work/app/")).toBe(true);
    expect(belongsToRoot("/work/application/a", "/work/app")).toBe(false);
    expect(belongsToRoot("C:\\WORK\\src\\a", "c:/work")).toBe(true);
    expect(belongsToRoot("/home/me/a", "/")).toBe(true);
    expect(belongsToRoot("src/a", "/work/app")).toBe(true);
  });

  it("does not replace dirty, changed or closed drafts", () => {
    expect(canReload({ dirty: true }, false, true)).toBe(false);
    expect(canReload({ dirty: true }, true, true)).toBe(true);
    expect(canReload({ dirty: false }, false, true)).toBe(true);
    expect(canReload({ dirty: false }, true, false)).toBe(false);
    expect(canReload(undefined, true, true)).toBe(false);
  });
});
