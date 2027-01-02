import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { realpathSync } from "node:fs";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { PtySandboxRunner } from "./pty-runner.js";
import type { ApprovalDecision } from "./approvals.js";
import { isLinuxSandboxAvailable } from "./linux-sandbox.js";
import * as isolation from "./terminal-isolation.js";
import type { BackgroundJobManager } from "./background-jobs.js";

describe("PTY approval cancellation", () => {
  const fullAccess = () => EngineSettingsSchema.parse({ sandbox: { mode: "full-access" } });
  beforeEach(() => { vi.spyOn(engineSettings, "get").mockImplementation(fullAccess); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("identifies the captured working directory in the approval, independently of the reason", async () => {
    const request = vi.fn(async () => ({ approved: false }));
    const runner = new PtySandboxRunner(() => undefined, request);
    const exec = runner.createExecTool(".", "task");
    const outcome = await exec.execute!({ command: "echo test", reason: "in /another-dir", background: false },
      { toolCallId: "cmd", messages: [] });
    expect(outcome).toMatchObject({ status: "rejected" });
    expect(request.mock.calls[0]).toEqual(expect.arrayContaining([expect.objectContaining({
      actionType: "pty.execCommand", payload: { rootPath: realpathSync("."), command: "echo test" }
    })]));
  });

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
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" } }));
  try {
    const runner = new PtySandboxRunner((_task, output) => {
      if (output.includes("fixture-ready")) signal.abort();
    }, async () => ({ approved: true }));
    const result = await runner.runCommand(process.cwd(), "fixture", "printf 'fixture-ready\\n'; sleep 5", 2_000, signal.signal, [], true);
    expect(signal.signal.aborted).toBe(true);
    expect(result).toMatchObject({ exitCode: -1, output: expect.stringContaining("[Cancelled]") });
  } finally {
    vi.unstubAllEnvs();
    settings.mockRestore();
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

it.each(["read-only", "workspace-write"] as const)("fails closed before approval and at launch in %s", async mode => {
  const get = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode }, approval: { policy: "always" }
  }));
  const backend = vi.spyOn(isolation, "terminalIsolation").mockReturnValue("unavailable");
  try {
    const approval = vi.fn(async (): Promise<ApprovalDecision> => ({ approved: true, humanReviewed: true }));
    const start = vi.fn();
    const emit = vi.fn();
    const runner = new PtySandboxRunner(emit, approval);
    const tool = runner.createExecTool(".", "fixture", { start } as unknown as BackgroundJobManager);
    for (const background of [false, true]) {
      expect(await tool.execute!({ command: "echo fixture", reason: "check", background }, { toolCallId: "cmd", messages: [] }))
        .toMatchObject({ status: "rejected", output: expect.stringContaining("系统终端沙箱") });
    }
    const direct = await runner.runCommand(process.cwd(), "fixture", "echo fixture");
    expect(direct).toMatchObject({ exitCode: -1, output: expect.stringContaining("系统终端沙箱") });
    expect(approval).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  } finally { backend.mockRestore(); get.mockRestore(); }
});

it("does not use an approval obtained before a sandbox or network change", async () => {
  const get = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
    sandbox: { mode: "full-access", allowNetwork: false }
  }));
  try {
    const runner = new PtySandboxRunner(() => undefined, async () => {
      get.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access", allowNetwork: true } }));
      return { approved: true, humanReviewed: true };
    });
    const launch = vi.spyOn(runner, "runCommand");
    const tool = runner.createExecTool(".", "fixture");
    expect(await tool.execute!({ command: "echo fixture", reason: "check" }, { toolCallId: "cmd", messages: [] }))
      .toMatchObject({ status: "rejected", output: expect.stringContaining("权限已变化") });
    expect(launch).not.toHaveBeenCalled();
  } finally { get.mockRestore(); }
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

it.skipIf(process.platform !== "linux" || !process.env.OCIRA_REQUIRE_LINUX_SANDBOX)(
  "enforces read-only projects and permits isolated scratch with an explicit always-ask policy",
  async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-readonly-runner-"));
    fs.writeFileSync(path.join(root, "original"), "original");
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "read-only", allowNetwork: true }, approval: { policy: "always" }
    }));
    try {
      const runner = new PtySandboxRunner(() => undefined, async () => ({ approved: true, humanReviewed: true }));
      const tool = runner.createExecTool(root, "fixture");
      const result = await tool.execute!({
        command: "test -r original && test ! -w original && printf scratch > /tmp/ocira-receipt && test -s /tmp/ocira-receipt",
        reason: "Check read-only mount and private scratch"
      }, { toolCallId: "readonly", messages: [] });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(fs.readFileSync(path.join(root, "original"), "utf8")).toBe("original");
    } finally {
      settings.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);


it.skipIf(process.platform !== "linux" || isLinuxSandboxAvailable(false))(
  "blocks an offline restricted command before approval when the kernel cannot enforce it",
  async () => {
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write", allowNetwork: false },
      approval: { policy: "always" }
    }));
    try {
      const approve = vi.fn(async () => ({ approved: true }));
      const runner = new PtySandboxRunner(() => undefined, approve);
      const tool = runner.createExecTool(".", "offline-check");
      expect(await tool.execute!({ command: "echo must-not-run", reason: "native fixture" },
        { toolCallId: "check", messages: [] })).toMatchObject({ status: "rejected" });
      expect(approve).not.toHaveBeenCalled();
    } finally { settings.mockRestore(); }
  }
);


it.skipIf(process.platform !== "linux")("runs explicit full access from a Linux GUI environment without SHELL", async () => {
  vi.stubEnv("SHELL", undefined);
  const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" } }));
  try {
    const runner = new PtySandboxRunner(() => undefined, async () => ({ approved: true }));
    await expect(runner.runCommand(process.cwd(), "fixture", "printf ocira-shell-fixture", 2_000, undefined, [], true))
      .resolves.toEqual({ exitCode: 0, output: "ocira-shell-fixture" });
  } finally {
    vi.unstubAllEnvs();
    settings.mockRestore();
  }
});

describe("Codex-aligned single-command escalation", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("enforces justification, read-only/subagent blocks, and escalatedApproved fail-closed checks", async () => {
    const get = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write" }, approval: { policy: "always" }
    }));
    const approve = vi.fn(async (_req: unknown, _signal?: AbortSignal, _confined?: boolean): Promise<ApprovalDecision> => ({
      approved: true, humanReviewed: true
    }));
    const runner = new PtySandboxRunner(() => undefined, approve);
    const tool = runner.createExecTool(".", "task");

    // 1. Conflicting readOnly + escalated rejected before approval
    expect(await tool.execute!({ command: "echo hi", reason: "test", readOnly: true, escalated: true, justification: "real device" }, { toolCallId: "e1", messages: [] }))
      .toMatchObject({ status: "rejected", output: expect.stringContaining("readOnly=true") });

    // 2. Missing justification rejected before approval
    expect(await tool.execute!({ command: "echo hi", reason: "test", escalated: true }, { toolCallId: "e2", messages: [] }))
      .toMatchObject({ status: "rejected", output: expect.stringContaining("justification") });

    // 3. Temporary child subagent cannot escalate
    const childTool = runner.createExecTool(".", "task", undefined, undefined, [], false);
    expect(await childTool.execute!({ command: "echo hi", reason: "test", escalated: true, justification: "need host" }, { toolCallId: "e3", messages: [] }))
      .toMatchObject({ status: "rejected", output: expect.stringContaining("子任务不支持") });

    // 4. Read-only mode blocks escalation before approval
    get.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" }, approval: { policy: "always" } }));
    expect(await tool.execute!({ command: "echo hi", reason: "test", escalated: true, justification: "need host" }, { toolCallId: "e4", messages: [] }))
      .toMatchObject({ status: "rejected", output: expect.stringContaining("只读模式") });
    expect(approve).not.toHaveBeenCalled();

    // 5. Missing escalatedApproved fails closed even when approved + humanReviewed are true
    get.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "always" } }));
    const missingFlag = await tool.execute!({
      command: "echo should-not-run", reason: "test", escalated: true, justification: "连接真机验证"
    }, { toolCallId: "e5", messages: [] });
    expect(missingFlag).toMatchObject({ status: "rejected", output: expect.stringContaining("脱沙箱授权") });
    expect(approve).toHaveBeenCalledOnce();
    expect(approve.mock.calls[0][0]).toMatchObject({
      escalated: true, requireHuman: true, desktopOnly: true,
      payload: { command: "echo should-not-run", escalated: true, justification: "连接真机验证" }
    });
    expect(approve.mock.calls[0][2]).toBe(false); // shellConfined = false
  });

  it.skipIf(process.platform !== "darwin")("runs one human-approved escalated command on the host without weakening global workspace-write Seatbelt", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-escalated-"));
    const project = path.join(root, "project");
    const outside = path.join(root, "host-receipt.txt");
    fs.mkdirSync(project);
    const wsSettings = EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write", networkMode: "off", excludeTmpdirEnvVar: true, excludeSlashTmp: true },
      approval: { policy: "workspace-auto" }
    });
    const get = vi.spyOn(engineSettings, "get").mockImplementation(() => wsSettings);
    try {
      const approve = vi.fn(async (req): Promise<ApprovalDecision> => ({
        approved: true,
        humanReviewed: true,
        ...(req.escalated && { escalatedApproved: true })
      }));
      const runner = new PtySandboxRunner(() => undefined, approve);
      const tool = runner.createExecTool(project, "task");

      // Step 1: Sandbox-first attempt is blocked by Seatbelt
      const confined = await tool.execute!({ command: `printf host-ok > '${outside}'`, reason: "write outside" }, { toolCallId: "s1", messages: [] });
      expect(confined).toMatchObject({ sandboxDenied: true });
      expect(fs.existsSync(outside)).toBe(false);

      // Step 2: Escalated retry with human approval succeeds directly on host
      const escalated = await tool.execute!({
        command: `printf host-ok > '${outside}'`,
        reason: "write outside escalated",
        escalated: true,
        justification: "需要访问工作区外宿主路径以完成真机验证"
      }, { toolCallId: "s2", messages: [] });
      expect(escalated).toMatchObject({ exitCode: 0, escalated: true });
      expect(fs.readFileSync(outside, "utf8")).toBe("host-ok");
      // Global settings remain unchanged
      expect(wsSettings.sandbox.mode).toBe("workspace-write");

      // Step 3: Next non-escalated command is still confined by Seatbelt
      const confinedAgain = await tool.execute!({ command: `printf still-blocked > '${outside}.2'`, reason: "verify confinement" }, { toolCallId: "s3", messages: [] });
      expect(confinedAgain).toMatchObject({ sandboxDenied: true });
      expect(fs.existsSync(outside + ".2")).toBe(false);
    } finally {
      get.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);
});
