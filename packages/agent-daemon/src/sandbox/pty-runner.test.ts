import { describe, expect, it, vi } from "vitest";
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
