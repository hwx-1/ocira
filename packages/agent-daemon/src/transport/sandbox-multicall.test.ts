import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "../system/settings.js";
import { beginAttempt } from "../system/task-settlement.js";
import { providerRegistry } from "../model-provider-runtime/global.js";
import { runProviderTask } from "../model-provider-runtime/task-runner.js";
import { BackgroundJobManager } from "../sandbox/background-jobs.js";
import { namedAgentOwner } from "./named-agent-runtime.js";
import { createTestRuntime } from "../testing/daemon-runtime.js";

const projects: string[] = [];
function temporaryProject() {
  const project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-calls-"));
  projects.push(project);
  return project;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  engineSettings.reset();
  for (const project of projects.splice(0)) fs.rmSync(project, { force: true, recursive: true });
});

function fixture() {
  vi.stubEnv("SHELL", "/bin/sh");
  engineSettings.update({
    execution: { maxConcurrentTasks: 3, maxNodesPerTask: 4 },
    sandbox: { mode: "workspace-write", networkMode: "off" },
    approval: { policy: "by-risk", allowedCommandPrefixes: ["sleep 0.3", "false", "printenv OCIRA_SANDBOX_INSTANCE_ID"],
      allowedWritePaths: ["report.txt"] }
  });
  const hub = createTestRuntime();
  hub.terminal.jobManager = new BackgroundJobManager(() => {});
  const events = vi.spyOn(hub.events, "broadcast");
  function open(value: string, repository?: string) {
    const workspacePath = repository ?? temporaryProject();
    const taskId = randomUUID();
    daemonDb.createTask({ id: taskId, prompt: "test", workspacePath, status: "running", isolation: repository ? "worktree" : "local" });
    const controller = new AbortController();
    const entry = { controller, started: true, localWorkspace: true, externalOutput: true,
      attemptId: beginAttempt(taskId, 1), delegationOwner: namedAgentOwner() };
    hub.tasks.state.activeTasks.set(taskId, entry);
    const project = repository ? hub.tasks.worktrees.materializeTaskWorktree(daemonDb.getTask(taskId)!).worktreePath : workspacePath;
    fs.writeFileSync(path.join(project, "source.txt"), value);
    const tools = hub.tasks.tools.hooks().getAllSystemTools({ primary: project, extra: [] }, taskId, controller.signal);
    return { tools, taskId, controller, project };
  }
  const waitForApproval = (taskId: string) => vi.waitFor(() => {
    const pending = events.mock.calls.find(([event]) => event.type === "approval.required" && event.taskId === taskId);
    expect(pending?.[0].approvalId).toBeTypeOf("string");
    return String(pending?.[0].approvalId);
  }, { timeout: 3000 });
  return { open, events, waitForApproval, runtime: hub.tasks.tools.sandboxes, approvals: hub.tasks.approvals };
}

it.skipIf(process.platform !== "darwin")("runs writable commands concurrently in two real Git worktrees without touching their source", async () => {
  const { open, runtime } = fixture();
  vi.stubEnv("GIT_CONFIG_GLOBAL", os.devNull);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  engineSettings.update({
    sandbox: { excludeSlashTmp: true, excludeTmpdirEnvVar: true },
    approval: { allowedCommandPrefixes: ["cp source.txt report.txt"] }
  });
  const repo = temporaryProject();
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "source.txt"), "original");
  git("add", "source.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const values = ["left", "right"];
  const tasks = values.map(value => open(value, repo));
  const timer = setTimeout(() => tasks.forEach(task => task.controller.abort()), 7000);
  try {
    for (const { tools } of tasks) {
      const result = await tools["fs.listRoots"].execute({}, { toolCallId: "roots", messages: [] });
      expect(result.roots).toContainEqual(expect.objectContaining({ role: "reference", path: repo, writable: false }));
    }
    const commands = tasks.map(({ tools }) => tools["pty.execCommand"].execute({
      command: "cp source.txt report.txt && cat report.txt", reason: "test"
    }, { toolCallId: "copy", messages: [] }));
    const during = runtime.snapshot();
    const results = await Promise.all(commands);
    expect(during).toMatchObject({ active: 2, waiting: 0 });
    expect(results).toMatchObject(values.map(output => ({ exitCode: 0, output })));
    expect(tasks.map(t => fs.readFileSync(path.join(t.project, "report.txt"), "utf8"))).toEqual(values);
    expect(fs.readFileSync(path.join(repo, "source.txt"), "utf8")).toBe("original");
    expect(fs.existsSync(path.join(repo, "report.txt"))).toBe(false);
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
  } finally {
    clearTimeout(timer);
    for (const task of tasks) task.controller.abort();
    await Promise.all(tasks.map(task => runtime.closeRound(task.controller.signal)));
  }
}, 15000);

it.skipIf(process.platform !== "darwin")("runs a mixed provider response with concurrent read-only sandboxes, a failed peer and an ordered write barrier", async () => {
  const { open, events, runtime } = fixture();
  const { taskId, tools, controller, project } = open("expected");
  const calls = [
    ["slow", "pty_execCommand", { command: "sleep 0.3 && cat source.txt", readOnly: true }],
    ["fast", "fs_readFile", { filePath: "source.txt" }],
    ["fail", "pty_execCommand", { command: "false", readOnly: true }],
    ["write", "fs_writeFile", { filePath: "report.txt", newContent: "ready", reason: "fixture" }],
    ["after", "fs_readFile", { filePath: "report.txt" }]
  ] as const;
  const timeline: string[] = [];
  const generate = vi.spyOn(providerRegistry, "generate").mockImplementation(async (_id, input, emit) => {
    const tools = input.messages.filter(m => m.role === "tool");
    if (!tools.length) {
      for (const [id, name, args] of calls) emit?.({ type: "tool-call", id, name, arguments: JSON.stringify(args) });
      emit?.({ type: "finish", finishReason: "tool-calls" });
    } else {
      expect(tools.map(r => r.toolCallId)).toEqual(calls.map(call => call[0]));
      expect(tools.map(r => JSON.parse(r.content))).toMatchObject([
        { exitCode: 0, output: "expected" }, { content: "expected" }, { exitCode: 1 },
        { status: "applied" }, { content: "ready" }
      ]);
      emit?.({ type: "text-delta", text: "verified" });
      emit?.({ type: "finish", finishReason: "stop" });
    }
    return { providerId: "p", upstreamModelId: "m", events: [] };
  });
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const text = await runProviderTask({ logicalModelId: "fixture", system: "", prompt: "test", taskId,
      abortSignal: controller.signal, tools, onText: () => {}, recordUsage: false,
      onToolEvent: event => { timeline.push(event.type + ":" + event.toolCallId); } });
    expect(text).toBe("verified");
    expect(generate).toHaveBeenCalledTimes(2);
    expect(runtime.snapshot()).toMatchObject({ peak: 3, active: 0, waiting: 0 });
    expect(timeline.indexOf("tool-result:fast")).toBeLessThan(timeline.indexOf("tool-result:slow"));
    expect(timeline.indexOf("tool-result:slow")).toBeLessThan(timeline.indexOf("tool-call:write"));
    expect(timeline.indexOf("tool-result:write")).toBeLessThan(timeline.indexOf("tool-call:after"));
    expect(fs.readFileSync(path.join(project, "report.txt"), "utf8")).toBe("ready");
    expect(events.mock.calls.map(([e]) => e)).toContainEqual(expect.objectContaining({
      type: "pty.stdout", taskId, toolCallId: "slow", sandboxId: expect.any(String)
    }));
  } finally { clearTimeout(timer); controller.abort(); }
}, 12000);

it.skipIf(process.platform !== "darwin")("uses unique live process identities and task roots for simultaneous tools with identical call IDs", async () => {
  const { open, events, runtime } = fixture();
  const tasks = [open("first"), open("second")];
  const responses = await Promise.all(tasks.map(({ tools }) => tools["pty.execCommand"].execute({
    command: "printenv OCIRA_SANDBOX_INSTANCE_ID && cat source.txt", readOnly: true, reason: "test"
  }, { toolCallId: "same", messages: [] })));
  const ids = new Set<string>();
  for (const [i, output] of responses.entries()) {
    const [id, text] = output.output.trim().split(/\r?\n/);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    ids.add(id);
    expect(text).toBe(i ? "second" : "first");
    const chunks = events.mock.calls.map(([event]) => event).filter(e => e.type === "pty.stdout" && e.sandboxId === id);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks.every(e => e.taskId === tasks[i].taskId && e.toolCallId === "same")).toBe(true);
    expect(chunks.map(e => e.chunk).join("")).toBe(output.output);
  }
  expect(ids.size).toBe(2);
  expect(runtime.snapshot()).toMatchObject({ peak: 2, active: 0, waiting: 0 });
});

it.skipIf(process.platform !== "darwin")("cancels one foreground process independently and drains outstanding approvals at the round boundary", async () => {
  const { open, events, runtime, waitForApproval } = fixture();
  const { tools, controller, taskId, project } = open("source");
  const cancel = new AbortController();
  const shell = tools["pty.execCommand"];
  engineSettings.update({ approval: { policy: "by-risk", allowedCommandPrefixes: ["sleep 8", "sleep 0.3"] } });
  const slow = shell.execute({ command: "cat source.txt && sleep 8", readOnly: true, reason: "fixture" },
    { toolCallId: "cancel", messages: [], abortSignal: cancel.signal });
  const peer = shell.execute({ command: "sleep 0.3 && cat source.txt", readOnly: true, reason: "fixture" },
    { toolCallId: "keep", messages: [] });
  try {
    await vi.waitFor(() => expect(events.mock.calls.some(([e]) => e.type === "pty.stdout" && e.toolCallId === "cancel")).toBe(true));
    cancel.abort();
    const [stopped, completed] = await Promise.all([slow, peer]);
    expect(stopped).toMatchObject({ exitCode: -1, output: expect.stringContaining("[Cancelled]") });
    expect(completed).toMatchObject({ exitCode: 0, output: "source" });
    expect(controller.signal.aborted).toBe(false);

    const waiting = shell.execute({ command: "echo no > unwanted", reason: "fixture" }, { toolCallId: "pending", messages: [] });
    await waitForApproval(taskId);
    const queued = tools["fs.readFile"].execute({ filePath: "source.txt" }, { toolCallId: "queued", messages: [] });
    const rejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 1, approving: 1 });
    await runtime.closeRound(controller.signal);
    await rejected;
    expect(await waiting).toMatchObject({ exitCode: -1 });
    expect(fs.existsSync(path.join(project, "unwanted"))).toBe(false);
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0 });
    await expect(shell.execute({ command: "pwd" }, { toolCallId: "late", messages: [] }))
      .rejects.toMatchObject({ name: "AbortError" });
  } finally {
    cancel.abort();
    controller.abort();
    await runtime.closeRound(controller.signal);
  }
}, 10000);

it.skipIf(process.platform !== "darwin").each(["same", "hooks", "sandbox"])("rechecks hooks on read-only approval (%s)", async change => {
  const { open, waitForApproval, runtime, approvals } = fixture();
  engineSettings.update({ hooks: { enabled: true, events: [
    { event: "pre-tool", command: "true" }, { event: "post-tool", command: "printf done > hook.txt" }
  ] } });
  const { tools, taskId, controller, project } = open("original");
  const run = tools["pty.execCommand"].execute({ command: "printf inspected", readOnly: true, reason: "test" },
    { toolCallId: "inspect", messages: [] });
  try {
    const approvalId = await waitForApproval(taskId);
    expect(runtime.snapshot()).toMatchObject({ active: 0, approving: 1 });
    if (change === "sandbox") engineSettings.update({ sandbox: { mode: "full-access" } });
    if (change === "hooks") engineSettings.update({ hooks: { events: [{ event: "post-tool", command: "printf new > hook.txt" }] } });
    expect(approvals.resolveApproval(approvalId, true)).toBe(true);
    if (change === "same") {
      await expect(run).resolves.toMatchObject({ exitCode: 0, output: "inspected" });
      expect(fs.readFileSync(path.join(project, "hook.txt"), "utf8")).toBe("done");
    } else {
      await expect(run).resolves.toMatchObject({ exitCode: -1, status: "rejected" });
      expect(fs.existsSync(path.join(project, "hook.txt"))).toBe(false);
    }
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
  } finally {
    controller.abort();
    await runtime.closeRound(controller.signal);
  }
}, 10000);

it("rechecks a parked file approval against the original directory before any write", async () => {
  const { open, waitForApproval, runtime, approvals } = fixture();
  const { tools, taskId, project, controller } = open("original");
  const old = project + "-original";
  const proposal = tools["fs.writeFile"].execute({ filePath: "approval.txt", newContent: "review me", reason: "fixture" },
    { toolCallId: "pending-file", messages: [] });
  try {
    const approvalId = await waitForApproval(taskId);
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 1 });
    fs.renameSync(project, old);
    projects.push(old);
    fs.mkdirSync(project);
    expect(approvals.resolveApproval(approvalId, true)).toBe(true);
    await expect(proposal).resolves.toMatchObject({ status: "denied", code: "PERMISSIONS_CHANGED" });
    for (const dir of [old, project]) expect(fs.existsSync(path.join(dir, "approval.txt"))).toBe(false);
    expect(runtime.snapshot()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
  } finally {
    controller.abort();
    await runtime.closeRound(controller.signal);
  }
});

it("keeps repeated real edits and reads ordered across three busy workspaces", async () => {
  const { open, runtime } = fixture();
  const tasks = [open("alpha"), open("beta"), open("gamma")];
  const operations: Promise<unknown>[] = [];
  for (let round = 0; round < 8; round++) {
    for (const [i, { tools }] of tasks.entries()) {
      const text = "task-" + i + "-round-" + round;
      const write = tools["fs.writeFile"].execute({ filePath: "report.txt", newContent: text, reason: "ordered edits" },
        { toolCallId: "write-" + round, messages: [] });
      const read = tools["fs.readFile"].execute({ filePath: "./report.txt" },
        { toolCallId: "read-" + round, messages: [] });
      operations.push(expect(write).resolves.toMatchObject({ status: "applied" }));
      operations.push(expect(read).resolves.toMatchObject({ content: text }));
    }
  }
  try {
    await Promise.all(operations);
    for (const [i, { project }] of tasks.entries()) {
      expect(fs.readFileSync(path.join(project, "report.txt"), "utf8")).toBe("task-" + i + "-round-7");
    }
    expect(runtime.snapshot()).toMatchObject({ peak: 3, active: 0, waiting: 0, approving: 0 });
  } finally {
    for (const task of tasks) task.controller.abort();
    await Promise.all(tasks.map(task => runtime.closeRound(task.controller.signal)));
  }
});
