import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CoreTool } from "ai";
import { z } from "zod";
import { engineSettings } from "../../system/settings.js";
import { decideApproval } from "../policy.js";
import { PtySandboxRunner } from "../pty-runner.js";
import { SandboxToolRuntime } from "./workspace-tools.js";
import { currentSandboxInstance } from "./instance-pool.js";

let root: string;
let runtime: SandboxToolRuntime;
let owner: { taskId: string; roots: { primary: string; extra: string[] }; current: () => boolean };
const context = () => ({ toolCallId: randomUUID(), messages: [] });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-instances-"));
  engineSettings.update({ execution: { maxConcurrentTasks: 3, maxNodesPerTask: 4 },
    sandbox: { mode: "workspace-write", networkMode: "off" } });
  owner = { taskId: randomUUID(), roots: { primary: root, extra: [] }, current: () => true };
  runtime = new SandboxToolRuntime();
});

afterEach(() => {
  engineSettings.reset();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function blocked() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async () => {
    const id = currentSandboxInstance()?.id;
    await wait;
    return id;
  });
  return { execute, release, tool: { parameters: z.object({}), execute } as CoreTool };
}

it("runs distinct file writers together and holds conflicting reads and shell access", async () => {
  const block = blocked();
  const writer = runtime.bind(owner, "fs.writeFile", block.tool);
  const reader = runtime.bind(owner, "fs.readFile", block.tool);
  const shell = runtime.bind(owner, "pty.execCommand", block.tool);
  const pending = [
    writer.execute!({ filePath: "one" }, context()),
    reader.execute!({ filePath: "./one" }, context()),
    writer.execute!({ filePath: "two" }, context()),
    shell.execute!({ command: "build" }, context())
  ];
  await Promise.resolve();
  expect(runtime.snapshot()).toMatchObject({ active: 2, waiting: 2 });
  expect(block.execute).toHaveBeenCalledTimes(2);
  block.release();
  expect(new Set(await Promise.all(pending)).size).toBe(4);
  expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0 });
});

it("allows builds and inspections in sibling worktrees that share a read-only source checkout", async () => {
  function checkout(taskId: string) {
    const primary = path.join(root, ".git", "myagent-worktrees", taskId);
    fs.mkdirSync(primary, { recursive: true });
    return { ...owner, taskId, roots: { primary, extra: [], reference: [root] } };
  }
  const left = checkout("left"), right = checkout("right"), third = checkout("third");
  const block = blocked();
  const build = { command: "npm run build" };
  const calls = [
    runtime.bind(left, "pty.execCommand", block.tool).execute!(build, context()),
    runtime.bind(right, "pty.execCommand", block.tool).execute!(build, context()),
    runtime.bind(third, "fs.readFiles", block.tool).execute!({ files: [{ filePath: "app.ts" }] }, context()),
    runtime.bind(third, "fs.searchCode", block.tool).execute!({ query: "app" }, context()),
    runtime.bind(third, "fs.listDir", block.tool).execute!({}, context()),
    runtime.bind(third, "git.status", block.tool).execute!({}, context()),
    // Explicitly inspecting the entire source root still overlaps nested worktrees.
    runtime.bind(third, "fs.listDir", block.tool).execute!({ root }, context()),
    runtime.bind(owner, "pty.execCommand", block.tool).execute!(build, context())
  ];
  try {
    expect(runtime.snapshot()).toMatchObject({ active: 6, waiting: 2 });
  } finally {
    block.release();
    await Promise.all(calls);
  }
  expect(block.execute).toHaveBeenCalledTimes(8);
});

it("serializes sibling commands that have a shared extra writable directory", async () => {
  const shared = path.join(root, "shared");
  fs.mkdirSync(shared);
  engineSettings.update({ sandbox: { extraWritableRoots: [shared] } });
  const block = blocked();
  const calls = ["left", "right"].map(taskId => {
    const primary = path.join(root, taskId);
    fs.mkdirSync(primary);
    const command = runtime.bind({ ...owner, taskId, roots: { primary, extra: [] } }, "pty.execCommand", block.tool);
    return command.execute!({ command: "npm run build" }, context());
  });
  try {
    expect(runtime.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  } finally {
    block.release();
    await Promise.all(calls);
  }
  expect(block.execute).toHaveBeenCalledTimes(2);
});

it("claims each file in a multi-root batch without blocking writes to other files", async () => {
  const primary = path.join(root, "project"), extra = path.join(root, "assets");
  fs.mkdirSync(primary);
  fs.mkdirSync(extra);
  const scoped = { ...owner, roots: { primary, extra: [extra] } };
  const block = blocked();
  const batch = runtime.bind(scoped, "fs.readFiles", block.tool);
  const write = runtime.bind(scoped, "fs.writeFile", block.tool);
  const calls = [
    batch.execute!({ files: [{ filePath: "entry" }, { filePath: "data", root: "assets" }] }, context()),
    write.execute!({ filePath: "entry" }, context()),
    write.execute!({ filePath: path.join(extra, "data") }, context()),
    write.execute!({ filePath: "other", root: "assets" }, context())
  ];
  try {
    expect(runtime.snapshot()).toMatchObject({ active: 2, waiting: 2 });
  } finally {
    block.release();
    await Promise.all(calls);
  }
  expect(block.execute).toHaveBeenCalledTimes(4);
});

it.each(["permission", "stale owner", "replacement", "hook"])("rechecks a queued tool before any adapter activity (%s)", async why => {
  const block = blocked();
  const first = runtime.bind(owner, "pty.execCommand", block.tool).execute!({ command: "test" }, context());
  const second = runtime.bind(owner, "fs.listDir", block.tool).execute!({}, context());
  await Promise.resolve();
  expect(runtime.snapshot().waiting).toBe(1);
  if (why === "permission") engineSettings.update({ sandbox: { mode: "full-access" } });
  if (why === "stale owner") owner.current = () => false;
  if (why === "replacement") {
    fs.renameSync(root, root + "-old");
    fs.mkdirSync(root);
    fs.rmdirSync(root + "-old");
  }
  if (why === "hook") engineSettings.update({ hooks: { enabled: true, events: [{ event: "pre-tool", command: "pwd" }] } });
  block.release();
  await first;
  await expect(second).resolves.toMatchObject({ status: "rejected", code: "PERMISSIONS_CHANGED" });
  expect(block.execute).toHaveBeenCalledOnce();
  expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0 });
});

it("respects the live task cap and excludes arbitrary hooks from shared execution", async () => {
  const block = blocked();
  engineSettings.update({ execution: { maxNodesPerTask: 1 } });
  const bound = runtime.bind(owner, "fs.listDir", block.tool);
  const calls = [bound.execute!({}, context()), bound.execute!({}, context())];
  expect(runtime.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  runtime.configure(engineSettings.update({ execution: { maxNodesPerTask: 2 } }));
  expect(runtime.snapshot()).toMatchObject({ active: 2, waiting: 0 });
  block.release();
  await Promise.all(calls);
  engineSettings.update({ hooks: { enabled: true, events: [{ event: "post-tool", command: "echo hook" }] } });
  const second = blocked();
  const reader = runtime.bind(owner, "fs.listDir", second.tool);
  const group = [reader.execute!({}, context()), reader.execute!({}, context())];
  expect(runtime.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  second.release();
  await Promise.all(group);
});

it.skipIf(process.platform !== "darwin")("enforces the read-only flag in the OS even if the task has full access", async () => {
  vi.stubEnv("SHELL", "/bin/sh");
  engineSettings.update({ sandbox: { mode: "full-access" } });
  const modes: string[] = [];
  const runner = new PtySandboxRunner(() => {}, async () => {
    modes.push(engineSettings.get().sandbox.mode);
    return { approved: true, humanReviewed: true };
  });
  const shell = runtime.bind(owner, "pty.execCommand", runner.createExecTool(root, owner.taskId));
  const responses = await Promise.all([
    shell.execute!({ command: "echo forbidden > leak", reason: "test", readOnly: true }, context()),
    shell.execute!({ command: "printf ok", reason: "test", readOnly: true }, context())
  ]);
  expect(modes).toEqual(["read-only", "read-only"]);
  expect(responses[0]).toMatchObject({ sandboxDenied: true });
  expect(responses[1]).toMatchObject({ exitCode: 0, output: "ok" });
  expect(runtime.snapshot().peak).toBe(2);
  expect(fs.existsSync(path.join(root, "leak"))).toBe(false);
  expect(engineSettings.get().sandbox.mode).toBe("full-access");
});

it.skipIf(process.platform !== "darwin")("preserves full-access + never auto-approval for piped readOnly commands while enforcing OS read-only confinement", async () => {
  vi.stubEnv("SHELL", "/bin/sh");
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never" } });
  const runner = new PtySandboxRunner(() => {}, async (req, _signal, shellConfined) => {
    const decision = decideApproval({
      actionType: req.actionType,
      command: req.payload.command,
      localOrigin: "shell",
      shellConfined
    });
    return decision.decision === "allow"
      ? { approved: true, ...(decision.policy === "local-auto" && { autoLocal: true as const }) }
      : { approved: false, blockedByPolicy: true, feedback: decision.reason };
  });
  const shell = runtime.bind(owner, "pty.execCommand", runner.createExecTool(root, owner.taskId));
  const [piped, writeAttempt] = await Promise.all([
    shell.execute!({ command: "printf 'a\\nb\\nc\\n' | head -n 2", reason: "test piped read", readOnly: true }, context()),
    shell.execute!({ command: "echo leak > blocked.txt", reason: "test write blocked", readOnly: true }, context())
  ]);
  expect(piped).toMatchObject({ exitCode: 0, output: "a\nb\n" });
  expect(writeAttempt).toMatchObject({ sandboxDenied: true });
  expect(fs.existsSync(path.join(root, "blocked.txt"))).toBe(false);
});

it("rejects late catalog construction after a closed round", async () => {
  const round = new AbortController();
  const adapter = blocked();
  await runtime.closeRound(round.signal);
  const reader = runtime.bind({ ...owner, round: round.signal }, "fs.listDir", adapter.tool);
  await expect(reader.execute!({}, context())).rejects.toMatchObject({ name: "AbortError" });
  expect(adapter.execute).not.toHaveBeenCalled();
  expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
});

it("immediately propagates parent cancellation to both running and queued delegated tools", async () => {
  const parent = new AbortController();
  const delegate = new AbortController();
  const execute = vi.fn(async () => {
    const { signal } = currentSandboxInstance()!;
    return new Promise<string>(resolve => signal!.addEventListener("abort", () => resolve("stopped"), { once: true }));
  });
  const bound = runtime.bind({ ...owner, round: parent.signal, signal: delegate.signal }, "pty.execCommand",
    { parameters: z.object({}), execute });
  const first = bound.execute!({ command: "build" }, context());
  const queued = bound.execute!({ command: "build" }, context());
  await Promise.resolve();
  expect(runtime.snapshot()).toMatchObject({ active: 1, waiting: 1 });
  parent.abort();
  await expect(queued).rejects.toMatchObject({ name: "AbortError" });
  await expect(first).resolves.toBe("stopped");
  expect(execute).toHaveBeenCalledOnce();
  expect(delegate.signal.aborted).toBe(false);
  expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0 });
});

it("reports overload without crashing a stream and accepts fresh work after the queue drains", async () => {
  const adapter = blocked();
  engineSettings.update({ execution: { maxNodesPerTask: 1 } });
  const reader = runtime.bind(owner, "fs.listRoots", adapter.tool);
  const queued = Array.from({ length: 257 }, () => reader.execute!({}, context()));
  expect(runtime.snapshot()).toMatchObject({ active: 1, waiting: 256 });
  await expect(reader.execute!({}, context())).resolves.toMatchObject({ status: "rejected", code: "SANDBOX_BUSY" });
  adapter.release();
  await Promise.all(queued);
  expect(adapter.execute).toHaveBeenCalledTimes(257);
  await reader.execute!({}, context());
  expect(adapter.execute).toHaveBeenCalledTimes(258);
  expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
});
