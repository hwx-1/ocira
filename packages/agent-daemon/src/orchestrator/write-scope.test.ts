import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { it, expect, vi, afterEach } from "vitest";
import { createWorkspaceTools } from "../sandbox/fs-safe.js";
import { preflightWriteScope, scopesOverlap, scopeTools } from "../sandbox/write-scope.js";
import { EphemeralAgentSwarm } from "./ephemeral-swarm.js";
import { classifyToolReceipt } from "./dependency-handoff.js";
import { WORKSPACE_WRITE_PATH_DENIED } from "../sandbox/workspace-write-path.js";

const roots: string[] = [];
function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-scope-"));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const call = { toolCallId: "test", messages: [] };
const input = { filePath: "src/a", reason: "change", newContent: "new" };
const gate = () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
};

it("preflights components, Unicode, case, aliases, and conservative writer exclusivity", () => {
  const root = workspace();
  expect(preflightWriteScope(root, ["./src\\a/", "test"])).toEqual(["src/a", "test"]);
  expect(scopesOverlap(["src"], ["SRC/a"])).toBe(true);
  expect(scopesOverlap(["src/É"], ["src/e\u0301/a"])).toBe(true);
  expect(scopesOverlap(["src"], ["src-a"])).toBe(false);
  expect(scopesOverlap(undefined, ["src"])).toBe(true);
  expect(scopesOverlap(undefined, undefined)).toBe(true);
  expect(scopesOverlap(undefined, [])).toBe(false);
  for (const name of ["", ".", "../src", "/tmp", "src/../a", "a/**", "src//a", "C:\\a", "node_modules/a", ".Git/a", "file."]) {
    expect(() => preflightWriteScope(root, [name])).toThrow();
  }
  expect(() => preflightWriteScope(root, ["src", "Src/a"])).toThrow(/重叠/);
  fs.symlinkSync(workspace(), path.join(root, "link"), "junction");
  expect(() => preflightWriteScope(root, ["link/a"])).toThrow(/链接/);
  fs.writeFileSync(path.join(root, "a"), "a");
  fs.linkSync(path.join(root, "a"), path.join(root, "b"));
  expect(() => preflightWriteScope(root, ["b"])).toThrow(/链接/);
});

it("enforces declared scope before approval and rechecks under the file lock", async () => {
  const root = workspace(), other = workspace();
  const approval = vi.fn(async () => {
    fs.symlinkSync(other, path.join(root, "src"), "junction");
    return { approved: true };
  });
  const all = { ...createWorkspaceTools({ primary: root, extra: [other] }, "t", approval),
    "pty.execCommand": { execute: vi.fn() } as any, "agent.create": { execute: vi.fn() } as any };
  const tools = scopeTools(all, root, ["src"]);
  expect(await tools["fs.listRoots"]!.execute!({}, call)).toMatchObject({ roots: [
    { role: "primary", writable: false, writeAccess: "by-path" },
    { role: "extra", writable: false, writeAccess: "read-only" }
  ] });
  expect(await scopeTools(all, root, [])["fs.listRoots"]!.execute!({}, call))
    .toMatchObject({ roots: [{ writeAccess: "read-only" }, { writeAccess: "read-only" }] });
  expect(tools["pty.execCommand"]).toBeUndefined();
  expect(tools["agent.create"]).toBeUndefined();
  expect(scopeTools(all, root, [])["fs.editFile"]).toBeUndefined();
  const write = tools["fs.writeFile"]!.execute!;
  for (const wrongTarget of [{ root: other }, { filePath: "src-other/a" }, { filePath: path.join(other, "replay-check.mts") }]) {
    expect(await write({ ...input, ...wrongTarget }, call)).toMatchObject({
      error: expect.any(String), code: WORKSPACE_WRITE_PATH_DENIED,
      hint: expect.stringContaining('相对 filePath 后重试：["src"]')
    });
  }
  expect(approval).not.toHaveBeenCalled();
  await expect(write(input, call)).rejects.toThrow(/链接/);
  expect(fs.existsSync(path.join(other, "a"))).toBe(false);
  expect(approval).toHaveBeenCalledTimes(1);
});

it("holds overlapping and undeclared writers; runs independent writes concurrently and gates dependencies on receipts", async () => {
  const root = workspace();
  const hold = gate(), started: string[] = [];
  const all = createWorkspaceTools(root, "task", async () => ({ approved: true }));
  const swarm = new EphemeralAgentSwarm({
    taskId: "task", workspaceRoot: root, broadcast: vi.fn(),
    resolveScopedTools: () => all,
    runSubagent: async ({ boardTask: { title }, tools }) => {
      started.push(title);
      if (title === "A") await hold.ready;
      if (title === "D" || title === "E") return "prose alone";
      const filePath = title === "C" ? "tests/c" : title === "A" ? "src/a" : "src/b";
      const result = await tools["fs.writeFile"]!.execute!({ ...input, filePath }, call);
      return { output: title, receipts: [classifyToolReceipt("fs.writeFile", filePath, result)] };
    }
  });
  const submit = (title: string, writePaths?: string[], dependsOn: string[] = []) => {
    const agent = swarm.createAgent({ parentAgentId: "root", parentDepth: 0, capabilities: ["code"], name: title, systemPrompt: "implementation" });
    return swarm.publishTask({ publisherAgentId: "root", title, instruction: title, writePaths, dependsOn, assigneeAgentId: agent.id });
  };
  submit("A", ["src"]); submit("B", ["src/b"]); submit("C", ["tests"]); submit("D");
  const unverified = submit("E", ["out"]);
  const dependent = submit("F", [], [unverified.id]);
  await vi.waitFor(() => expect(unverified.status).toBe("failed"));
  expect(started).toEqual(["A", "C", "E"]);
  expect(dependent.status).toBe("failed");
  const guarded = swarm.guardPublisherTools(all, () => false);
  expect(await guarded["fs.writeFile"]!.execute!(input, call)).toHaveProperty("error");
  hold.release();
  await swarm.drain();
  expect(started).toEqual(["A", "C", "E", "B", "D"]);
  for (const name of ["src/a", "src/b", "tests/c"]) expect(fs.readFileSync(path.join(root, name), "utf8")).toBe("new");
});

it("does not release or settle a cancelled slot twice while the adapter is still running", async () => {
  const root = workspace(), hold = gate(), started: string[] = [];
  const swarm = new EphemeralAgentSwarm({
    taskId: "task", workspaceRoot: root, broadcast: vi.fn(), resolveScopedTools: () => ({}),
    runSubagent: async ({ boardTask: task }) => { started.push(task.title); await hold.ready; return "late"; }
  });
  for (const name of ["A", "B"]) {
    swarm.createAgent({ parentAgentId: "root", parentDepth: 0, capabilities: ["code"], name, systemPrompt: "edit" });
    swarm.publishTask({ publisherAgentId: "root", title: name, instruction: name });
  }
  await vi.waitFor(() => expect(started).toEqual(["A"]));
  swarm.destroyAll("cancelled");
  let done = false;
  const drained = swarm.drain().then(() => { done = true; });
  await Promise.resolve();
  expect(done).toBe(false);
  hold.release();
  await drained;
  expect(started).toEqual(["A"]);
  expect(swarm.snapshot().tasks.map((t) => t.status)).toEqual(["cancelled", "cancelled"]);
});

it("stops only the exact claim; late tools and results cannot run or unlock an overlapping writer", async () => {
  const root = workspace(), hold = gate(), siblingHold = gate();
  const seen: Record<string, AbortSignal> = {}, events: Array<Record<string, unknown>> = [];
  const rawTools = createWorkspaceTools(root, "task", async () => ({ approved: true }));
  const swarm = new EphemeralAgentSwarm({
    taskId: "task", workspaceRoot: root, broadcast: event => events.push(event),
    resolveScopedTools: () => rawTools,
    runSubagent: async ({ boardTask, abortSignal, tools }) => {
      seen[boardTask.title] = abortSignal;
      if (boardTask.title === "A") {
        await hold.ready;
        await expect(tools["fs.writeFile"]!.execute!(input, call)).rejects.toThrow();
        return "must not be delivered";
      }
      if (boardTask.title === "C") await siblingHold.ready;
      const filePath = boardTask.title === "C" ? "tests/c" : "src/b";
      const result = await tools["fs.writeFile"]!.execute!({ ...input, filePath }, call);
      return { output: boardTask.title, receipts: [classifyToolReceipt("fs.writeFile", filePath, result)] };
    }
  });
  const submit = (title: string, writePaths: string[], dependsOn: string[] = []) => {
    const worker = swarm.createAgent({ parentAgentId: "root", parentDepth: 0, capabilities: ["code"], name: title, systemPrompt: "edit" });
    return swarm.publishTask({ publisherAgentId: "root", title, instruction: title, writePaths, dependsOn, assigneeAgentId: worker.id });
  };
  const a = submit("A", ["src"]), b = submit("B", ["src/b"]), c = submit("C", ["tests"]);
  const d = submit("D", [], [a.id]);
  await vi.waitFor(() => expect(Object.keys(seen)).toEqual(["A", "C"]));
  expect(b.status).toBe("claimed");
  expect(swarm.stopTask(a.id)).toEqual({ status: "requested" });
  expect(swarm.stopTask(a.id)).toEqual({ status: "already_requested" });
  expect(swarm.stopTask("unknown")).toEqual({ status: "not_active" });
  expect(swarm.canStopTask(a.id)).toBe(false);
  expect(seen.A.aborted).toBe(true);
  expect(seen.C.aborted).toBe(false);
  expect(seen.B).toBeUndefined();
  expect(d.status).toBe("open");
  expect(events.filter(event => event.boardTaskId === a.id && event.type === "ephemeral.task_finished")).toEqual([]);
  hold.release();
  await vi.waitFor(() => expect(seen.B).toBeDefined());
  siblingHold.release();
  await swarm.drain();
  expect([a.status,b.status,c.status,d.status]).toEqual(["cancelled","completed","completed","failed"]);
  expect(swarm.stopTask(a.id)).toEqual({ status: "not_active" });
  expect(fs.existsSync(path.join(root, "src/a"))).toBe(false);
  expect(events.filter(event => event.boardTaskId === a.id).slice(-2)).toMatchObject([
    {type: "ephemeral.task_stop_requested"}, {type: "ephemeral.task_finished", status: "cancelled"}
  ]);
});

it("keeps the writer claim after model shutdown until a previously admitted tool settles", async () => {
  const root = workspace(), toolHold = gate(), modelHold = gate();
  const entered: string[] = [];
  const base = createWorkspaceTools(root, "parent", async () => ({ approved: true }));
  // Substitute the scoped tool only at the adapter boundary to model an I/O operation
  // that has already begun and is slow to acknowledge a stop.
  const raw = base["fs.writeFile"]!;
  const swarm = new EphemeralAgentSwarm({
    workspaceRoot: root, taskId: "parent", broadcast: () => {},
    resolveScopedTools: () => ({ "fs.writeFile": { ...raw, execute: async () => { await toolHold.ready; return { written: true }; } } }),
    runSubagent: async ({ boardTask, tools }) => {
      entered.push(boardTask.title);
      if (boardTask.title === "A") {
        void tools["fs.writeFile"]!.execute!(input, call);
        await modelHold.ready;
      }
      return "settled";
    }
  });
  const submit = (title: string) => {
    const worker = swarm.createAgent({ parentAgentId: "lead", parentDepth: 0, capabilities: ["code"], name: title, systemPrompt: title });
    return swarm.publishTask({ publisherAgentId: "lead", assigneeAgentId: worker.id, title, instruction: title });
  };
  const a = submit("A"), b = submit("B");
  await vi.waitFor(() => expect(entered).toEqual(["A"]));
  expect(swarm.stopTask(a.id).status).toBe("requested");
  modelHold.release();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(a.status).toBe("running");
  expect(b.status).toBe("claimed");
  toolHold.release();
  await swarm.drain();
  expect([a.status, b.status]).toEqual(["cancelled", "completed"]);
});
