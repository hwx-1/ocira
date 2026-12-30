import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { taskSandbox } from "../context/task-sandbox.js";
import { TurnTiming } from "../context/turn-timing.js";
import { SUMMARIZE_WORKFLOW } from "../orchestrator/workflow/resume.js";
import { daemonDb } from "../db/sqlite.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { engineSettings } from "../system/settings.js";
import { createTestRuntime } from "../testing/daemon-runtime.js";
import type { ActiveTask } from "./tasks/task-state.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  engineSettings.reset();
});

it("withdraws stale terminal grants using the task's effective profile", async () => {
  const { tasks } = createTestRuntime();
  const taskId = randomUUID();
  const approvalId = randomUUID();
  daemonDb.createTask({ id: taskId, prompt: "test", workspacePath: process.cwd() });
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "always" } });
  const pending = taskSandbox.run("read-only", () => tasks.approvals.requestApproval({
    taskId, approvalId, actionType: "pty.execCommand", riskLevel: "high", summary: "fixture", payload: { command: "echo fixture" }
  }, undefined, "shell", true));
  tasks.approvals.onSettingsChanged(engineSettings.update({ sandbox: { autoSaveChatAssets: true } }));
  expect(tasks.approvals.pendingTaskIds().has(taskId)).toBe(true);
  tasks.approvals.onSettingsChanged(engineSettings.update({ sandbox: { networkMode: "restricted" } }));
  expect(tasks.approvals.pendingTaskIds().has(taskId)).toBe(false);
  expect(tasks.approvals.resolveApproval(approvalId, true)).toBe(false);
  await expect(pending).resolves.toMatchObject({ approved: false, denialCode: "PERMISSIONS_CHANGED" });
});

it.each([SUMMARIZE_WORKFLOW, "$ tool run\nHTTP 401 Unauthorized\n$"])(
  "keeps reports out of setup, hooks, worktree creation and automatic commit (%#)", async prompt => {
    const { tasks } = createTestRuntime();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-summary-"));
    const taskId = randomUUID();
    const entry: ActiveTask = { started: true, controller: new AbortController(), attemptId: randomUUID(), delegationOwner: "fixture" };
    daemonDb.createTask({ id: taskId, prompt, workspacePath: cwd, isolation: "worktree", status: "running",
      execution: { prompt, rawPrompt: prompt, autoWorkflow: true, attachmentIds: [] } });
    tasks.state.activeTasks.set(taskId, entry);
    const sync = vi.spyOn(pluginRuntime, "sync").mockResolvedValue({ started: [], errors: [] });
    const create = vi.spyOn(tasks.worktrees, "materializeTaskWorktree").mockImplementation(() => {
      throw new Error("unexpected worktree");
    });
    const execute = vi.spyOn(tasks.dag, "executeTaskWithKernel").mockImplementation(async () => {
      expect(await tasks.preparation.prepareExecution({ taskId, workspaceRoot: cwd, extraRoots: [],
        abortSignal: entry.controller.signal })).toMatchObject({ contextOnly: true });
      return "completed";
    });
    try {
      await tasks.preparation.run({ taskId, entry, prompt, round: 1, trace: new TurnTiming(),
        executionRoot: cwd, attachmentIds: [], extraRoots: [] });
      expect(execute).toHaveBeenCalledOnce();
      expect(create).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();
      expect(entry.preparationStarted).toBeFalsy();
      expect(entry.postFailed).toBeUndefined();
    } finally { fs.rmSync(cwd, { force: true, recursive: true }); }
  });

it.skipIf(process.platform !== "darwin")("keeps the narrower task sandbox through setup, hooks and failure settlement", async () => {
  const { tasks } = createTestRuntime();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-lifecycle-"));
  const taskId = randomUUID();
  const entry: ActiveTask = { started: true, controller: new AbortController(), attemptId: randomUUID(), delegationOwner: "fixture" };
  const prompt = "inspect local file";
  daemonDb.createTask({ id: taskId, prompt, workspacePath: cwd, execution: { prompt, sandboxMode: "read-only", attachmentIds: [] } });
  tasks.state.activeTasks.set(taskId, entry);
  vi.stubEnv("SHELL", "/bin/sh");
  const check = 'test "$OCIRA_SANDBOX_MODE" = read-only';
  engineSettings.update({
    sandbox: { mode: "full-access" }, environment: { projects: { [cwd]: { setup: check } } },
    hooks: { enabled: true, events: [
      { event: "pre-task", command: check },
      { event: "post-task", command: 'if test "$OCIRA_SANDBOX_MODE" != read-only; then echo leaked > receipt; exit 1; fi' }
    ] }
  });
  vi.spyOn(pluginRuntime, "sync").mockResolvedValue({ started: [], errors: [] });
  const execute = vi.spyOn(tasks.dag, "executeTaskWithKernel").mockImplementation(async () => {
    expect(engineSettings.get().sandbox.mode).toBe("read-only");
    throw new Error("fixture failure");
  });
  try {
    await expect(tasks.preparation.run({
      taskId, entry, prompt, round: 1, trace: new TurnTiming(), executionRoot: cwd, attachmentIds: [], extraRoots: []
    })).rejects.toThrow("fixture failure");
    expect(execute).toHaveBeenCalledOnce();
    expect(entry.postFailed).toBe(false);
    expect(fs.existsSync(path.join(cwd, "receipt"))).toBe(false);
    expect(engineSettings.get().sandbox.mode).toBe("full-access");
  } finally { fs.rmSync(cwd, { force: true, recursive: true }); }
});
