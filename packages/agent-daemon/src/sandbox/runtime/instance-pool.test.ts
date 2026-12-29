import { expect, it, vi } from "vitest";
import { taskSandbox } from "../../context/task-sandbox.js";
import { currentSandboxInstance, SandboxInstancePool, sandboxLimits, waitForSandboxApproval, type SandboxInvocation } from "./instance-pool.js";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function request(taskId: string, target: string, access: "read" | "write" = "read"): SandboxInvocation {
  return { taskId, toolCallId: "call-" + taskId, name: "test", paths: [target], access };
}

it("keeps the submitting task's security context through handoff and failure", async () => {
  const pool = new SandboxInstancePool({ total: 1, perTask: 1 });
  const block = gate();
  let firstId: string | undefined;
  const first = taskSandbox.run("full-access", () => pool.run(request("t1", "/project"), async instance => {
    firstId = instance.id;
    await block.wait;
    expect(currentSandboxInstance()).toBe(instance);
    expect(taskSandbox.current()).toBe("full-access");
    throw new Error("one failure");
  }));
  const second = taskSandbox.run("read-only", () => pool.run(request("t2", "/project"), async instance => {
    expect(currentSandboxInstance()).toBe(instance);
    expect(instance.id).not.toBe(firstId);
    return [taskSandbox.current(), instance.taskId, instance.toolCallId];
  }));
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  block.release();
  await expect(first).rejects.toThrow("one failure");
  await expect(second).resolves.toEqual(["read-only", "t2", "call-t2"]);
  expect(currentSandboxInstance()).toBeUndefined();
  expect(taskSandbox.current()).toBeUndefined();
  expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0, peak: 1 });
});

it("lets an unrelated workspace progress while preserving order across aliasing reads and writes", async () => {
  const pool = new SandboxInstancePool({ total: 4, perTask: 4 });
  const block = gate();
  const order: string[] = [];
  const run = (item: SandboxInvocation) => pool.run(item, async () => {
    order.push(item.taskId);
    if (item.taskId === "read") await block.wait;
  });
  const running = [
    run(request("read", "/project/dir")),
    run(request("write", "/PROJECT/dir/a.ts", "write")),
    run(request("later", "/project/dir/a.ts")),
    run(request("other", "/project/dir-sibling", "write")),
    run(request("multi", "/other", "write"))
  ];
  await Promise.resolve();
  expect(order).toEqual(["read", "other", "multi"]);
  block.release();
  await Promise.all(running);
  expect(order.slice(3)).toEqual(["write", "later"]);
});

it("revokes a cancelled waiting writer immediately and keeps running claims until cleanup", async () => {
  const pool = new SandboxInstancePool({ total: 2, perTask: 2 });
  const block = gate();
  const inFlight = new AbortController(), pending = new AbortController();
  const started = gate();
  const active = pool.run({ ...request("a", "/a"), signal: inFlight.signal }, () => {
    started.release();
    return block.wait;
  });
  await started.wait;
  const execute = vi.fn(async () => "unexpected");
  const writer = pool.run({ ...request("b", "/b", "write"), paths: ["/b", "/a"], signal: pending.signal }, execute);
  const reader = pool.run(request("c", "/b"), async () => "done");
  inFlight.abort();
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 2 });
  pending.abort(new Error("cancelled"));
  await expect(writer).rejects.toThrow("cancelled");
  await expect(reader).resolves.toBe("done");
  expect(execute).not.toHaveBeenCalled();
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 0 });
  block.release();
  await active;
  expect(pool.snapshot().active).toBe(0);
});

it("does not enter an adapter if cancelled between grant and invocation", async () => {
  const pool = new SandboxInstancePool({ total: 1, perTask: 1 });
  const controller = new AbortController();
  const execute = vi.fn(async () => "unexpected");
  const invocation = pool.run({ ...request("a", "/root"), signal: controller.signal }, execute);
  controller.abort();
  await expect(invocation).rejects.toMatchObject({ name: "AbortError" });
  expect(execute).not.toHaveBeenCalled();
  expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0 });
});

it("applies live limits, gives new tasks a turn and does not oversubscribe after shrinking", async () => {
  expect(sandboxLimits({ maxConcurrentTasks: 6, maxNodesPerTask: 8 }).perTask).toBe(8);
  const pool = new SandboxInstancePool({ total: 1, perTask: 1 });
  const a = gate(), b = gate();
  const order: string[] = [];
  const run = (id: string, wait?: Promise<void>) => pool.run(request(id, "/project"), async () => {
    order.push(id);
    await wait;
  });
  const first = run("a", a.wait), next = run("a"), other = run("b", b.wait);
  pool.configure({ total: 2, perTask: 2 });
  await Promise.resolve();
  expect(order).toEqual(["a", "b"]);
  pool.configure({ total: 1, perTask: 1 });
  b.release();
  await other;
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  a.release();
  await Promise.all([first, next]);
  expect(order).toEqual(["a", "b", "a"]);
  expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0, peak: 2 });
});

it("bounds parallel work independently per task and drains a larger burst exactly once", async () => {
  const pool = new SandboxInstancePool({ total: 7, perTask: 3 });
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  await Promise.all(Array.from({ length: 180 }, (_, i) => {
    const taskId = "t" + (i % 4);
    return pool.run({ ...request(taskId, "/a"), toolCallId: String(i) }, async instance => {
      seen.add(instance.id);
      const n = (counts.get(taskId) ?? 0) + 1;
      counts.set(taskId, n);
      expect(n).toBeLessThanOrEqual(3);
      await Promise.resolve();
      expect(currentSandboxInstance()?.toolCallId).toBe(String(i));
      counts.set(taskId, counts.get(taskId)! - 1);
    });
  }));
  expect(seen.size).toBe(180);
  expect(pool.snapshot()).toMatchObject({ peak: 7, active: 0, waiting: 0 });
});

it("yields all slots while approvals are pending but preserves the original task's dependencies", async () => {
  const pool = new SandboxInstancePool({ total: 1, perTask: 1 });
  const review = gate(), peer = gate(), paused = gate(), running = gate();
  const log: string[] = [];
  const write = pool.run({ ...request("owner", "/a", "write"), paths: undefined }, async instance => {
    paused.release();
    await waitForSandboxApproval("owner", review.wait);
    expect(currentSandboxInstance()).toBe(instance);
    log.push("approved");
  });
  await paused.wait;
  const read = pool.run(request("owner", "/a"), async () => { log.push("read"); });
  const other = pool.run(request("other", "/a", "write"), async () => {
    log.push("other");
    running.release();
    await peer.wait;
  });
  await running.wait;
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 1, approving: 1 });
  review.release();
  await Promise.resolve();
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 2, approving: 0 });
  expect(log).toEqual(["other"]);
  peer.release();
  await Promise.all([write, read, other]);
  expect(log).toEqual(["other", "approved", "read"]);
  expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0, peak: 1 });
});

it("revokes a resumed approval before execution and releases the queued dependency", async () => {
  const pool = new SandboxInstancePool({ total: 1, perTask: 1 });
  const review = gate(), peer = gate();
  const stop = new AbortController();
  const perform = vi.fn();
  const first = pool.run({ ...request("owner", "/a", "write"), signal: stop.signal }, async () => {
    await waitForSandboxApproval("owner", review.wait);
    perform();
  });
  await Promise.resolve();
  const next = pool.run(request("other", "/a"), () => peer.wait);
  review.release();
  await Promise.resolve();
  expect(pool.snapshot()).toMatchObject({ active: 1, waiting: 1, approving: 0 });
  stop.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  peer.release();
  await next;
  expect(perform).not.toHaveBeenCalled();
  expect(pool.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
});
