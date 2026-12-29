import { expect, it, vi } from "vitest";
import { z } from "zod";
import { executeToolBatch, independentTool, type ToolInvocation } from "./tool-batch.js";

const metadata = { parameters: z.object({}), readOnly: true, parallel: true };
const read = independentTool(metadata, args => (args as { readOnly?: boolean }).readOnly === true);
const call = (id: string, tool: ToolInvocation["tool"] = read): ToolInvocation =>
  ({ id, name: "fs_readFile", tool, args: { readOnly: true } });

it("trusts only host metadata and fences plugins, unknown tools and writes in both directions", async () => {
  const input = [
    call("a", { ...read }), call("b"), call("plugin", metadata), call("c"),
    { ...call("unknown"), tool: undefined }, { ...call("write"), args: {} }, call("d"), call("e")
  ];
  const log: string[] = [];
  const results = await executeToolBatch(input, async ({ id }) => {
    log.push(id);
    await Promise.resolve();
    log.push("done " + id);
    return id;
  });
  expect(results).toEqual(input.map(item => item.id));
  expect(log).toEqual([
    "a", "b", "done a", "done b", "plugin", "done plugin", "c", "done c", "unknown", "done unknown",
    "write", "done write", "d", "e", "done d", "done e"
  ]);
});

it.each(["abort", "error"])("settles all started calls on %s before reporting failure and never crosses the barrier", async mode => {
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(done => { release = done; });
  const log: string[] = [];
  const execute = vi.fn(async ({ id }: ToolInvocation) => {
    if (id === "slow") await gate;
    if (id === "failed") {
      if (mode === "abort") controller.abort(new Error("stop"));
      else throw new Error("stop");
    }
    log.push(id);
  });
  const result = executeToolBatch([call("slow"), call("failed"), call("barrier", metadata)], execute, controller.signal)
    .finally(() => log.push("finished"));
  await Promise.resolve();
  expect(log).not.toContain("finished");
  release();
  await expect(result).rejects.toThrow("stop");
  expect(execute).toHaveBeenCalledTimes(2);
  expect(log.slice(-2)).toEqual(["slow", "finished"]);
});

it("bounds outstanding calls in a large response", async () => {
  let active = 0;
  let peak = 0;
  const input = Array.from({ length: 71 }, (_, i) => call(String(i)));
  const result = await executeToolBatch(input, async ({ id }) => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return id;
  });
  expect(peak).toBe(16);
  expect(active).toBe(0);
  expect(result).toEqual(input.map(item => item.id));
});

it("refills the read window past a slow call but never advances a write ahead of it", async () => {
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  const reads = Array.from({ length: 17 }, (_, i) => call(String(i)));
  const input = [...reads, call("write", metadata), call("after")];
  const started: string[] = [];
  const task = executeToolBatch(input, async ({ id }) => {
    started.push(id);
    if (id === "0") await slow;
    return id;
  });
  try {
    // Drain all runnable reads, keeping only the explicit gate unresolved.
    await new Promise<void>(resolve => setImmediate(resolve));
    expect([...started]).toEqual(reads.map(item => item.id));
  } finally { release(); }
  expect(await task).toEqual(input.map(item => item.id));
  expect(started.slice(-2)).toEqual(["write", "after"]);
});
