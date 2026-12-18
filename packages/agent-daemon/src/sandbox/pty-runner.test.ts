import { describe, expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { PtySandboxRunner } from "./pty-runner.js";
import type { ApprovalDecision } from "./approvals.js";
import type { BackgroundJobManager } from "./background-jobs.js";

describe("PTY approval cancellation", () => {
  it.each([true, false])("does not start a pending command after cancellation (background=%s)", async (background) => {
    const controller = new AbortController();
    let approve!: (decision: ApprovalDecision) => void;
    const runner = new PtySandboxRunner(() => undefined, () => new Promise((resolve) => { approve = resolve; }));
    const start = vi.fn(() => ({ jobId: "unexpected", pid: 123 }));
    const foreground = vi.spyOn(runner, "runCommand").mockResolvedValue({ exitCode: 0, output: "unexpected" });
    const exec = runner.createExecTool(".", "task", { start } as unknown as BackgroundJobManager, controller.signal);
    const result = exec.execute!({ command: "echo test", reason: "test", background }, { toolCallId: "cmd", messages: [] });
    controller.abort();
    approve({ approved: true });
    expect(await result).toMatchObject({ status: "cancelled" });
    expect(start).not.toHaveBeenCalled();
    expect(foreground).not.toHaveBeenCalled();
  });
});

it("rejects detached jobs before approval when running as a temporary child", async () => {
  const request = vi.fn(async () => ({ approved: true }));
  const runner = new PtySandboxRunner(() => undefined, request);
  const tool = runner.createExecTool(".", "task", undefined, new AbortController().signal, [], false);
  expect(await tool.execute!({ command: "echo test", reason: "fixture", background: true }, { toolCallId: "cmd", messages: [] }))
    .toHaveProperty("error");
  expect(request).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")("signals the foreground command and only reports cancellation after exit", async () => {
  const signal = new AbortController();
  vi.stubEnv("SHELL", "/bin/sh");
  try {
    const runner = new PtySandboxRunner((_task, output) => {
      if (output.includes("fixture-ready")) signal.abort();
    }, async () => ({ approved: true }));
    const result = await runner.runCommand(process.cwd(), "fixture", "printf 'fixture-ready\\n'; sleep 5", 2_000, signal.signal, [], true);
    expect(signal.signal.aborted).toBe(true);
    expect(result).toMatchObject({ exitCode: -1, output: expect.stringContaining("[Cancelled]") });
  } finally {
    vi.unstubAllEnvs();
  }
}, 10_000);

it("fails closed when a launch approved as confined no longer has a workspace sandbox", async () => {
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access" }, approval: { policy: "local-auto" }
  }));
  try {
    const output = vi.fn();
    const runner = new PtySandboxRunner(output, async () => ({ approved: true }));
    await expect(runner.runCommand(process.cwd(), "fixture", "echo must-not-run", 1_000, undefined, [], true, true))
      .resolves.toMatchObject({ exitCode: -1, output: expect.stringContaining("命令未执行") });
    expect(output).not.toHaveBeenCalled();
  } finally {
    settings.mockRestore();
  }
});

it.skipIf(process.platform === "linux")("never runs an unconfined workspace background process from automatic approval alone", async () => {
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" }
  }));
  try {
    const create = vi.fn(() => ({ jobId: "fixture", pid: 42 }));
    const approval = vi.fn(async (): Promise<ApprovalDecision> => ({ approved: true }));
    const runner = new PtySandboxRunner(() => undefined, approval);
    const tool = runner.createExecTool(".", "fixture", { start: create } as unknown as BackgroundJobManager);
    const args = { command: "echo fixture", reason: "check", background: true };
    const context = { toolCallId: "cmd", messages: [] };
    expect(await tool.execute!(args, context)).toMatchObject({ status: "rejected" });
    expect(create).not.toHaveBeenCalled();
    approval.mockResolvedValueOnce({ approved: true, humanReviewed: true });
    expect(await tool.execute!(args, context)).toMatchObject({ status: "running", jobId: "fixture" });
    expect(create).toHaveBeenCalledOnce();
  } finally { settings.mockRestore(); }
});

it.skipIf(process.platform !== "linux")("launches approved Linux workspace commands through real isolation", async () => {
  const { isLinuxSandboxAvailable } = await import("./linux-sandbox.js");
  const available = isLinuxSandboxAvailable(true);
  if (!available && !process.env.OCIRA_REQUIRE_LINUX_SANDBOX) return;
  expect(available).toBe(true);
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-linux-runner-"));
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write", allowNetwork: true }, approval: { policy: "workspace-auto" }
  }));
  try {
    const approval = vi.fn(async (_req: unknown, _signal?: AbortSignal, confined?: boolean) => ({ approved: confined === true }));
    const runner = new PtySandboxRunner(() => undefined, approval);
    const tool = runner.createExecTool(root, "fixture");
    const result = await tool.execute!({ command: "printf ready > receipt", reason: "verify Linux sandbox" },
      { toolCallId: "linux-cmd", messages: [] });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(approval.mock.calls[0][2]).toBe(true);
    expect(fs.readFileSync(path.join(root, "receipt"), "utf8")).toBe("ready");
  } finally {
    settings.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("does not launch a Guardian-reviewed terminal command without the required network isolation", async () => {
  const guard = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "workspace-write", allowNetwork: true },
    approval: { policy: "by-risk", reviewer: "codex-guardian" }
  }));
  try {
    const emit = vi.fn();
    const runner = new PtySandboxRunner(emit, async () => ({ approved: true }));
    const result = await runner.runCommand(process.cwd(), "fixture", "/usr/bin/stat README.md", 1_000, undefined, [], false, false, true);
    expect(result).toMatchObject({ exitCode: -1, output: expect.stringContaining("未执行") });
    expect(emit).not.toHaveBeenCalled();
  } finally { guard.mockRestore(); }
});
