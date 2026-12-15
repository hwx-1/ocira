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
