import { expect, it, vi } from "vitest";
import type { WorkflowControlState } from "@myagent/protocol-sdk";
import { Semaphore } from "../../system/semaphore.js";
import { ToolPolicy } from "../tool-policy.js";
import type { RuntimeDagNode } from "./contracts.js";
import { WorkflowEdits } from "./revisions.js";
import { scheduleNodes } from "./scheduler.js";

const identity = { taskId: "task_local", attemptId: "d5240f47-e7eb-40cb-be34-ee3f7156b5ae", round: 1 };
function node(id: string, ...dependsOn: string[]): RuntimeDagNode {
  return { id, title: id, expertId: "agent", instruction: id, dependsOn, status: "pending",
    isVerificationStep: false, retryCount: 0 };
}
const map = (...nodes: RuntimeDagNode[]) => new Map(nodes.map(n => [n.id, n]));
function latch() {
  let resolve!: () => void;
  return { promise: new Promise<void>(r => { resolve = r; }), release: resolve };
}

it("continues past project failures immediately without retry, waiting or supplying missing results", async () => {
  const input = map(node("a"), node("child", "a"), node("other"), node("report", "other"));
  const idle = vi.fn(async () => { throw new Error("unexpected wait"); });
  const control = new WorkflowEdits(input, vi.fn(), { mode: "project", record: vi.fn(), idle }).control!;
  const runs: string[] = [];
  await scheduleNodes({
    nodeMap: input, control, concurrency: 1, hasWriters: false, onBlocked: vi.fn(),
    async execute(n) {
      runs.push(n.id);
      n.status = n.id === "a" ? "failed" : "completed";
      if (n.status === "failed") n.error = "original error";
    }
  });
  expect(runs).toEqual(["a", "other", "report"]);
  expect(idle).not.toHaveBeenCalled();
  expect(input.get("a")).toMatchObject({ status: "failed", error: "original error" });
  expect(input.get("child")?.skipped).toBe(true);
  expect(control.state).toMatchObject({ closed: true, retryable: [], version: 1 });
});

it("honors each skip only when reached, including across a pause and an undo", async () => {
  const input = map(node("a"), node("b", "a"), node("c", "b"), node("d", "a"), node("e", "d"));
  const started = latch(), release = latch();
  const edits = new WorkflowEdits(input, vi.fn(), { mode: "project", record: vi.fn() });
  const control = edits.control!;
  const runs: string[] = [];
  const run = scheduleNodes({
    nodeMap: input, control, concurrency: 1, hasWriters: true, onBlocked: vi.fn(),
    async execute(n) {
      n.status = "running";
      runs.push(n.id);
      started.release();
      await release.promise;
      n.status = "completed";
    }
  });
  await started.promise;
  const toggle = (nodeId: string, action: "skip" | "unskip" = "skip") =>
    control.dispatch({ ...identity, nodeId, expectedRevision: 0, expectedVersion: control.state.version, action });
  expect(() => toggle("a")).toThrow();
  toggle("b");
  control.dispatch({ ...identity, action: "pause", expectedVersion: 1 });
  toggle("d");
  expect(control.state.scheduledSkips).toEqual(["b", "d"]);
  expect(() => edits.revise({ ...identity, nodeId: "b", expectedRevision: 0, instruction: "new" })).toThrow("取消跳过");
  release.release();
  await new Promise(resolve => setImmediate(resolve));
  expect(input.get("b")?.status).toBe("pending");
  expect(input.get("c")?.status).toBe("pending");
  toggle("d", "unskip");
  control.dispatch({ ...identity, action: "resume", expectedVersion: 4 });
  await run;
  expect(runs).toEqual(["a", "d", "e"]);
  expect(input.get("b")).toMatchObject({ skipped: true, skippedByUser: true });
  expect(input.get("c")?.skipped).toBe(true);
  expect(input.get("c")?.skippedByUser).toBeUndefined();
  expect(() => toggle("b", "unskip")).toThrow();
});

it("rejects a late or non-project skip and leaves the graph untouched on persistence failure", () => {
  const step = node("a");
  const cmd = { ...identity, action: "skip" as const, expectedRevision: 0, expectedVersion: 0, nodeId: "a" };
  const record = vi.fn(() => { throw new Error("disk full"); });
  const control = new WorkflowEdits(map(step), vi.fn(), { mode: "project", record }).control!;
  expect(() => control.dispatch(cmd)).toThrow("disk full");
  expect(control.state).toMatchObject({ version: 0, scheduledSkips: [] });
  const bot = new WorkflowEdits(map(step), vi.fn(), { mode: "manual", record }).control!;
  expect(() => bot.dispatch(cmd)).toThrow("尚未开始");
  for (const status of ["running", "waiting_approval", "completed", "failed"] as const) {
    step.status = status;
    expect(() => control.dispatch(cmd)).toThrow("尚未开始");
  }
  expect(record).toHaveBeenCalledTimes(1);
});

it("parks the entire graph only after the last in-flight runner, then re-enters the FIFO before any operation", async () => {
  const semaphore = new Semaphore(1);
  await semaphore.acquire();
  const input = map(node("a"), node("b"), node("c", "a", "b"));
  const first = latch(), second = latch(), started = latch(), parked = latch();
  const log: string[] = [];
  const edits = new WorkflowEdits(input, vi.fn(), {
    record: vi.fn(), mode: "manual", async idle(wait) {
      log.push("yield");
      semaphore.release();
      parked.release();
      await wait();
      await semaphore.acquire();
      log.push("admitted");
    }
  });
  const control = edits.control!;
  const run = scheduleNodes({
    nodeMap: input, concurrency: 2, hasWriters: false, control, onBlocked: vi.fn(),
    async execute(n) {
      n.status = "running";
      if (n.id === "b") started.release();
      if (n.id !== "c") await (n.id === "a" ? first : second).promise;
      await control.boundary(undefined, n.id);
      log.push(n.id);
      n.status = "completed";
    }
  });
  await started.promise;
  control.dispatch({ ...identity, action: "pause", expectedVersion: 0 });
  first.release();
  await new Promise(resolve => setImmediate(resolve));
  expect(log).toEqual([]);
  const anotherTask = semaphore.acquire();
  second.release();
  await parked.promise;
  await anotherTask;
  control.dispatch({ ...identity, action: "resume", expectedVersion: 1 });
  await new Promise(resolve => setImmediate(resolve));
  expect(log).toEqual(["yield"]);
  expect(semaphore.queueLength).toBe(1);
  semaphore.release();
  await run;
  expect(log.slice(0, 2)).toEqual(["yield", "admitted"]);
  expect(log.slice(2, -1).sort()).toEqual(["a", "b"]);
  expect(log.at(-1)).toBe("c");
  expect(control.state.closed).toBe(true);
  semaphore.release();
  expect(semaphore.available).toBe(1);
});

it("keeps two failed branches independently retryable and executes only their own descendants", async () => {
  const input = map(node("a"), node("b"), node("x", "a"), node("y", "b"), node("z", "x", "y"), node("other"));
  const runs: string[] = [];
  const states: WorkflowControlState[] = [];
  const edits = new WorkflowEdits(input, vi.fn(), { mode: "manual", record: state => states.push(state) });
  const control = edits.control!;
  const run = scheduleNodes({
    nodeMap: input, concurrency: 2, hasWriters: false, control, onBlocked: vi.fn(),
    async execute(n) {
      runs.push(n.id);
      n.status = ["a", "b"].includes(n.id) && !n.manualRetries ? "failed" : "completed";
    }
  });
  await vi.waitFor(() => expect(control.state.retryable).toHaveLength(2));
  expect(input.get("other")?.status).toBe("completed");
  const retry = { ...identity, nodeId: "a", expectedRevision: 0, action: "retry" as const, expectedVersion: 2 };
  control.dispatch(retry);
  expect(() => control.dispatch(retry)).toThrow("已变化");
  await vi.waitFor(() => expect(runs).toContain("x"));
  expect(input.get("y")?.status).toBe("pending");
  expect(input.get("z")?.status).toBe("pending");
  control.dispatch({ ...retry, nodeId: "b", expectedVersion: 3 });
  await run;
  expect(runs).toEqual(["a", "b", "other", "a", "x", "b", "y", "z"]);
  expect(states.map(state => state.version)).toEqual([1, 2, 3, 4, 5]);
});

it("does not offer the original failed verifier while its repair and retest are active", async () => {
  const input = map(node("verify"), node("deliver", "verify"));
  const runs: string[] = [];
  const control = new WorkflowEdits(input, vi.fn(), { record: vi.fn(), mode: "manual" }).control!;
  const run = scheduleNodes({
    nodeMap: input, concurrency: 3, hasWriters: false, control, onBlocked: vi.fn(),
    async execute(n) {
      runs.push(n.id);
      if (n.id === "verify") {
        n.status = "failed";
        n.recoveredBy = "retest";
        input.set("fix", node("fix"));
        input.set("retest", node("retest", "fix"));
      } else n.status = n.id === "fix" && !n.manualRetries ? "failed" : "completed";
    }
  });
  await vi.waitFor(() => expect(control.state.retryable).toEqual(["fix"]));
  expect(input.get("deliver")?.status).toBe("pending");
  control.dispatch({ ...identity, action: "retry", nodeId: "fix", expectedVersion: 1, expectedRevision: 0 });
  await run;
  expect(runs).toEqual(["verify", "fix", "fix", "retest", "deliver"]);
});

it("does not mutate live instruction, status or control version after a transaction error", () => {
  const item = node("draft");
  const write = () => { throw new Error("disk full"); };
  const edits = new WorkflowEdits(map(item), write, { mode: "manual", record: write });
  expect(() => edits.revise({ ...identity, nodeId: item.id, instruction: "new", expectedRevision: 0 })).toThrow("disk full");
  expect(item.instruction).toBe("draft");
  expect(edits.current(item)).toBeUndefined();
  expect(() => edits.control!.dispatch({ ...identity, action: "pause", expectedVersion: 0 })).toThrow("disk full");
  expect(edits.control!.state).toEqual({ version: 0, paused: false, retryable: [] });
  item.status = "failed";
  expect(() => edits.control!.settled(item)).toThrow("disk full");
  expect(edits.control!.state.retryable).toEqual([]);
});

it("a target can tighten tools before dispatch, during execution and across retries without changing its sibling", () => {
  const item = node("edit"), other = node("other");
  const edits = new WorkflowEdits(map(item, other), vi.fn(), { mode: "manual", record: vi.fn() });
  const policy = ToolPolicy.forRequest("编写代码");
  const change = (expectedRevision: number, instruction: string) =>
    edits.revise({ ...identity, nodeId: item.id, instruction, expectedRevision });
  change(0, "只读分析，不要修改文件");
  change(1, "接着处理");
  const current = edits.policyFor(item, policy), sibling = edits.policyFor(other, policy);
  expect(current.permits("fs_writeFile")).toBe(false);
  expect(sibling.permits("fs_writeFile")).toBe(true);
  item.status = "running";
  expect(change(2, "不要打开浏览器").state).toBe("queued");
  expect(edits.take(other)).toBeUndefined();
  expect(edits.take(item)).toBe("不要打开浏览器");
  expect(edits.take(item)).toBeUndefined();
  item.status = "failed";
  item.error = "404 raw-private-response";
  edits.close(item);
  const control = edits.control!;
  control.settled(item);
  control.dispatch({ ...identity, action: "retry", nodeId: item.id, expectedRevision: 3, expectedVersion: 1,
    instruction: "现在改写文件" });
  expect(item.previousError).toContain("核对路径");
  expect(item.previousError).not.toContain("raw-private-response");
  expect(item.error).toBeUndefined();
  expect(edits.policyFor(item, policy).permits("fs_writeFile")).toBe(false);
  expect(sibling.permits("fs_writeFile")).toBe(true);
  policy.restrict(["只读分析，不要修改文件"]);
  expect(sibling.permits("fs_writeFile")).toBe(false);
});

it("keeps a revised verifier's restrictions in generated repairs and retests", () => {
  const verify = node("verify"), fix = node("fix"), retest = node("retest"), sibling = node("other");
  const edits = new WorkflowEdits(map(verify, fix, retest, sibling), vi.fn());
  const root = ToolPolicy.forRequest("实现模块并验证");
  edits.revise({ ...identity, nodeId: verify.id, expectedRevision: 0, instruction: "只读分析，不修改任何文件" });
  expect(edits.hasChanges).toBe(true);
  edits.policyFor(verify, root);
  edits.inherit(verify, [fix, retest]);
  edits.revise({ ...identity, nodeId: fix.id, expectedRevision: 0, instruction: "不要打开浏览器，只检查" });
  for (const child of [fix, retest]) expect(edits.policyFor(child, root).permits("fs_writeFile")).toBe(false);
  expect(edits.policyFor(fix, root).permits("browser_open")).toBe(false);
  expect(edits.policyFor(retest, root).permits("browser_open")).toBe(true);
  expect(edits.policyFor(sibling, root).permits("fs_writeFile")).toBe(true);
});

it("abort wakes a stopped runner and removes a FIFO waiter without manufacturing a permit", async () => {
  const abort = new AbortController();
  const semaphore = new Semaphore(1);
  await semaphore.acquire();
  const task = semaphore.acquire(abort.signal);
  const other = semaphore.acquire();
  const control = new WorkflowEdits(map(node("a")), vi.fn(), { record: vi.fn(), mode: "manual" }).control!;
  control.dispatch({ ...identity, action: "pause", expectedVersion: 0 });
  const paused = control.boundary(abort.signal, "a");
  abort.abort(new Error("stopped"));
  await expect(task).rejects.toThrow("stopped");
  await expect(paused).rejects.toThrow("stopped");
  expect(semaphore.queueLength).toBe(1);
  semaphore.release();
  await other;
  expect(semaphore.available).toBe(0);
});

it("discards late suggestions when a retry supersedes them and never implicitly applies text", async () => {
  const step = node("a");
  step.status = "failed";
  const ready = latch();
  let requestSignal: AbortSignal | undefined;
  const edits = new WorkflowEdits(map(step), vi.fn(), {
    record: vi.fn(), mode: "manual",
    async suggest(_node, signal) {
      requestSignal = signal;
      await ready.promise;
      return { guidance: "stale" };
    }
  });
  const control = edits.control!;
  control.settled(step);
  const input = { ...identity, expectedRevision: 0, expectedVersion: 1, nodeId: step.id };
  const signal = new AbortController().signal;
  const result = control.suggest(input, signal);
  await expect(control.suggest(input, signal)).rejects.toThrow("正在生成");
  control.dispatch({ ...input, action: "retry", instruction: "我的修改" });
  expect(requestSignal?.aborted).toBe(true);
  ready.release();
  await expect(result).rejects.toThrow("已取消");
  expect(step.instruction).toBe("我的修改");
  expect(step.status).toBe("pending");
  expect(edits.current(step)?.revision).toBe(1);
});
