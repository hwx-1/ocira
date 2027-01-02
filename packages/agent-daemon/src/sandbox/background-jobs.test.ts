import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { captureTerminalRoots } from "./terminal-session.js";
import { BackgroundJobManager } from "./background-jobs.js";
import { isLinuxSandboxAvailable } from "./linux-sandbox.js";
import { PtySandboxRunner } from "./pty-runner.js";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "../system/settings.js";

const context = { toolCallId: "job", messages: [] };

it.skipIf(process.platform !== "linux")("starts and stops a real isolated job through the terminal tool, with a readable receipt", async () => {
  const available = isLinuxSandboxAvailable(true);
  if (!available && !process.env.OCIRA_REQUIRE_LINUX_SANDBOX) return;
  expect(available).toBe(true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-job-test-"));
  const project = path.join(root, "project");
  const neighbor = path.join(root, "neighbor");
  fs.mkdirSync(project);
  fs.writeFileSync(neighbor, "host");
  const taskId = randomUUID();
  daemonDb.createTask({ id: taskId, prompt: "test", workspacePath: project, status: "running" });
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write", allowNetwork: true }, approval: { policy: "workspace-auto" }
  }));
  let jobId: string | undefined;
  const jobs = new BackgroundJobManager(() => undefined);
  try {
    const runner = new PtySandboxRunner(() => undefined, async (_req, _signal, confined) => ({ approved: confined === true }));
    const tool = runner.createExecTool(project, taskId, jobs);
    const result = await tool.execute!({
      command: `test ! -e '${neighbor}' && printf private > '${neighbor}' && printf 'verified\\n' && printf ready > receipt && sleep 30`,
      reason: "fixture", background: true
    }, context);
    expect(result).toMatchObject({ status: "running", jobId: expect.any(String) });
    jobId = (result as { jobId: string }).jobId;
    await vi.waitFor(() => expect(fs.readFileSync(path.join(project, "receipt"), "utf8")).toBe("ready"), { timeout: 3_000 });
    expect(jobs.output(jobId)).toMatchObject({ content: "verified\n" });
    expect(fs.readFileSync(neighbor, "utf8")).toBe("host");
    expect(jobs.kill(jobId)).toMatchObject({ status: "terminating" });
    await vi.waitFor(() => expect(daemonDb.getJob(jobId!)?.status).toBe("killed"), { timeout: 6_000 });
  } finally {
    if (jobId && daemonDb.getJob(jobId)?.status === "running") jobs.kill(jobId);
    settings.mockRestore();
    fs.rmSync(root, { force: true, recursive: true });
  }
}, 12_000);

it("does not fall back to a native process after losing the requested sandbox", async () => {
  const jobs = new BackgroundJobManager(() => undefined);
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
  }));
  try {
    const profile = engineSettings.get().sandbox;
    await expect(jobs.start("blocked", {
      profile, roots: captureTerminalRoots(profile, process.cwd(), []), command: "echo must-not-run", requireConfinement: true
    })).rejects.toThrow(/系统终端沙箱/);
  } finally { settings.mockRestore(); }
});

it("does not expose another task's job or signal a PID recovered from a previous engine", async () => {
  const id = randomUUID();
  const taskId = randomUUID();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-job-ownership-"));
  const logPath = path.join(root, "output");
  fs.writeFileSync(logPath, "fixture logs");
  daemonDb.createTask({ id: taskId, prompt: "fixture", workspacePath: root, status: "running" });
  daemonDb.createJob({ id, taskId, workspacePath: root, command: "fixture", pid: process.pid, logPath });
  const signal = vi.spyOn(process, "kill");
  try {
    const jobs = new BackgroundJobManager(() => undefined);
    signal.mockClear();
    const other = jobs.createTools(root, "another-task");
    const local = jobs.createTools(root, taskId);
    expect(await other["job.status"].execute!({ jobId: id }, context)).toHaveProperty("error");
    expect(await other["job.output"].execute!({ jobId: id }, context)).toHaveProperty("error");
    expect(await other["job.kill"].execute!({ jobId: id }, context)).toHaveProperty("error");
    expect(await local["job.output"].execute!({ jobId: id }, context))
      .toMatchObject({ content: "fixture logs", nextOffset: 12 });
    expect(jobs.output(id, -3, -1, taskId)).toMatchObject({ content: "", nextOffset: 0 });
    expect(await local["job.kill"].execute!({ jobId: id }, context)).toHaveProperty("error");
    expect(signal).not.toHaveBeenCalled();
  } finally {
    signal.mockRestore();
    daemonDb.updateJob(id, "interrupted", null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")("surfaces sandboxDenied diagnostics for failed Seatbelt background jobs and supports escalated background relaunch", async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-bg-sandbox-"));
  const project = path.join(root, "project");
  const outside = path.join(root, "host-bg.txt");
  fs.mkdirSync(project);
  const taskId = randomUUID();
  daemonDb.createTask({ id: taskId, prompt: "test bg escalation", workspacePath: project, status: "running" });
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write", networkMode: "off", excludeTmpdirEnvVar: true, excludeSlashTmp: true },
    approval: { policy: "workspace-auto" }
  }));
  const jobs = new BackgroundJobManager(() => undefined);
  try {
    const runner = new PtySandboxRunner(() => undefined, async (req) => ({
      approved: true,
      humanReviewed: true,
      ...(req.escalated && { escalatedApproved: true as const })
    }));
    const tool = runner.createExecTool(project, taskId, jobs);

    // 1. Sandboxed background job fails under Seatbelt -> status() & output() expose sandboxDenied
    const confined = await tool.execute!({
      command: `printf host-bg > '${outside}'`,
      reason: "bg sandbox probe",
      background: true
    }, context) as { jobId: string; status: string };
    expect(confined).toMatchObject({ status: "running", jobId: expect.any(String) });
    await vi.waitFor(() => expect(daemonDb.getJob(confined.jobId)?.status).toBe("failed"), { timeout: 5_000 });
    expect(jobs.status(taskId, confined.jobId)).toMatchObject({
      status: "failed",
      sandboxDenied: true,
      sandboxBackend: "seatbelt",
      logTail: expect.stringContaining("[SandboxDenied:")
    });
    expect(jobs.output(confined.jobId, 0, 8000, taskId)).toMatchObject({
      status: "failed",
      sandboxDenied: true,
      sandboxBackend: "seatbelt"
    });
    expect(fs.existsSync(outside)).toBe(false);

    // 2. Escalated background job succeeds on host without changing workspace-write settings
    const escalated = await tool.execute!({
      command: `printf host-bg > '${outside}'`,
      reason: "bg escalated probe",
      escalated: true,
      justification: "原生后台服务需要本机宿主环境",
      background: true
    }, context) as { jobId: string; status: string; escalated?: boolean };
    expect(escalated).toMatchObject({ status: "running", escalated: true, jobId: expect.any(String) });
    await vi.waitFor(() => expect(daemonDb.getJob(escalated.jobId)?.status).toBe("completed"), { timeout: 5_000 });
    expect(jobs.status(taskId, escalated.jobId)).toMatchObject({ status: "completed", exitCode: 0 });
    expect((jobs.status(taskId, escalated.jobId) as { sandboxDenied?: boolean }).sandboxDenied).toBeUndefined();
    expect(fs.readFileSync(outside, "utf8")).toBe("host-bg");
  } finally {
    settings.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
