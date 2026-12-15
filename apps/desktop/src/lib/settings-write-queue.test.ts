import { describe, expect, it } from "vitest";
import { createSettingsWriteQueue } from "./settings-write-queue";

const offline = () => new Error("connection changed");
describe("engine settings writes", () => {
  it("serializes independent toggles, even after failed patch", async () => {
    const q = createSettingsWriteQueue();
    const calls: string[] = [];
    let reject!: () => void;
    const first = q.enqueue(() => {
      calls.push("patch");
      return new Promise<void>((_resolve, fail) => { reject = () => fail(new Error("invalid")); });
    }, offline);
    const second = q.enqueue(async () => { calls.push("reset"); return 3; }, offline);
    await Promise.resolve();
    expect(calls).toEqual(["patch"]);
    reject();
    await expect(first).rejects.toThrow("invalid");
    expect(await second).toBe(3);
    expect(calls).toEqual(["patch", "reset"]);
  });

  it("does not replay an old queued mutation after reconnect", async () => {
    const q = createSettingsWriteQueue();
    let release!: () => void;
    const stalled = q.enqueue(() => new Promise<void>(resolve => { release = resolve; }), offline);
    let calls = 0;
    const old = q.enqueue(async () => { calls++; }, offline);
    await Promise.resolve();
    q.invalidate();
    release();
    await stalled;
    await expect(old).rejects.toThrow("connection changed");
    await q.enqueue(async () => { calls++; }, offline);
    expect(calls).toBe(1);
  });
});
