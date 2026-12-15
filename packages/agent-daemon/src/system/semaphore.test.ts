import { describe, expect, it } from "vitest";
import { Semaphore } from "./semaphore.js";

describe("adjustable task concurrency", () => {
  it("repays over-allocation before waking queued tasks", async () => {
    const slots = new Semaphore(3);
    await Promise.all([slots.acquire(), slots.acquire(), slots.acquire()]);
    const order: string[] = [];
    const fourth = slots.acquire().then(() => order.push("a"));
    const fifth = slots.acquire().then(() => order.push("b"));
    slots.setLimit(1);
    slots.release();
    slots.release();
    await Promise.resolve();
    expect(order).toEqual([]);
    expect(slots.available).toBe(0);
    slots.release();
    await fourth;
    expect(order).toEqual(["a"]);
    slots.release();
    await fifth;
    expect(order).toEqual(["a", "b"]);
    slots.release();
    expect(slots.available).toBe(1);
  });
});
