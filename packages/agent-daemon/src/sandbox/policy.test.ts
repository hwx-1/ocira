import { describe, expect, it, vi, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COMPUTER_TOOL_NAMES, EngineSettingsSchema, resolveEngineSettings } from "@myagent/protocol-sdk";
import { taskSandbox } from "../context/task-sandbox.js";
import { engineSettings, EngineSettingsStore } from "../system/settings.js";
import { decideApproval, fullAccessAutoApproval, isAllowedWritePath, isForcedManualApproval, isSafeReadOnlyCommand } from "./policy.js";

it("always requires manual review of interactive CLI completion", () => {
  expect(isForcedManualApproval("terminal.complete")).toBe(true);
});

describe("强制人工审批边界", () => {
  it("未验证本机来源时电脑动作与计划审查始终强制", () => {
    for (const action of [
      "computer.screenshot",
      "computer.click",
      "computer.type",
      "computer.keys",
      "computer.scroll",
      "computer.session",
      "plan.review"
    ]) {
      expect(isForcedManualApproval(action), action).toBe(true);
    }
    for (const action of ["mcp.tool", "fs.writeFile", "pty.execCommand", "terminal.input"]) {
      expect(isForcedManualApproval(action), action).toBe(false);
    }
  });
});

describe("isSafeReadOnlyCommand", () => {
  it("allows single and &&-chained read-only commands", () => {
    expect(isSafeReadOnlyCommand("git status")).toBe(true);
    expect(isSafeReadOnlyCommand("git log -1 --oneline && git branch --show-current")).toBe(true);
    expect(isSafeReadOnlyCommand("pwd && ls -la && git diff --stat")).toBe(true);
  });

  it("rejects non-readonly commands or dangerous shell operators", () => {
    expect(isSafeReadOnlyCommand("")).toBe(false);
    expect(isSafeReadOnlyCommand("git status &&")).toBe(false);
    expect(isSafeReadOnlyCommand("git status && rm -rf /tmp/x")).toBe(false);
    expect(isSafeReadOnlyCommand("git status; ls")).toBe(false);
    expect(isSafeReadOnlyCommand("git status | cat")).toBe(false);
    expect(isSafeReadOnlyCommand("git status || ls")).toBe(false);
    expect(isSafeReadOnlyCommand("git status & ls")).toBe(false);
    expect(isSafeReadOnlyCommand("git status > /tmp/out")).toBe(false);
    expect(isSafeReadOnlyCommand("git log $(whoami)")).toBe(false);
    expect(isSafeReadOnlyCommand("lsof -i :3000")).toBe(false);
    // Commands with argument-dependent effects are not classified by their name alone.
    for (const cmd of ["git branch new-branch", "git branch --foo", "git diff --unknown", "rg --unknown src", "tsc --noEmit"]) {
      expect(isSafeReadOnlyCommand(cmd), cmd).toBe(false);
    }
  });
});

describe("decideApproval", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves a legacy desktop selection and lets the full-access mode override inherited policies", () => {
    const settings = vi.spyOn(engineSettings, "get");
    const sandbox = { mode: "full-access" };
    const operation = { actionType: "pty.execCommand", localOrigin: "shell" as const,
      command: "cd /project && sed -n 1247,1253p zh.ts && echo ---- && sed -n 1247,1253p en.ts" };
    const legacy = resolveEngineSettings({ sandbox });
    settings.mockReturnValue(legacy);
    expect(fullAccessAutoApproval(legacy)).toBe(true);
    expect(decideApproval(operation)).toMatchObject({ decision: "allow", policy: "local-auto" });
    expect(decideApproval({ ...operation, localOrigin: undefined }).decision).toBe("ask");
    for (const policy of ["by-risk", "workspace-auto"]) {
      const inherited = resolveEngineSettings({ sandbox, approval: { policy } });
      settings.mockReturnValue(inherited);
      expect(fullAccessAutoApproval(inherited), policy).toBe(true);
      expect(decideApproval(operation), policy).toMatchObject({ decision: "allow", policy: "local-auto" });
    }
    const always = resolveEngineSettings({ sandbox, approval: { policy: "always" } });
    settings.mockReturnValue(always);
    expect(fullAccessAutoApproval(always)).toBe(false);
    expect(decideApproval(operation).decision).toBe("ask");
  });

  it("keeps full access exempt after a cold start from the persisted settings file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-full-access-start-"));
    const file = path.join(dir, "settings.json");
    const command = { actionType: "pty.execCommand", command: "pnpm test", localOrigin: "shell" as const };
    const write = { actionType: "fs.writeFile", filePath: "src/index.ts", localOrigin: "file" as const };
    try {
      for (const policy of ["by-risk", "workspace-auto", "never"] as const) {
        fs.writeFileSync(file, JSON.stringify({ sandbox: { mode: "full-access" }, approval: { policy } }));
        const store = new EngineSettingsStore(file);
        vi.spyOn(engineSettings, "get").mockReturnValue(store.get());
        expect(fullAccessAutoApproval(store.get()), policy).toBe(true);
        expect(decideApproval(command), policy).toMatchObject({ decision: "allow", policy: "local-auto" });
        expect(decideApproval(write), policy).toMatchObject({ decision: "allow", policy: "local-auto" });
        expect(decideApproval({ ...command, localOrigin: undefined }).decision).toBe(policy === "never" ? "deny" : "ask");
        vi.restoreAllMocks();
      }
      fs.writeFileSync(file, JSON.stringify({ sandbox: { mode: "full-access" }, approval: { policy: "always" } }));
      vi.spyOn(engineSettings, "get").mockReturnValue(new EngineSettingsStore(file).get());
      expect(decideApproval(command).decision).toBe("ask");
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("受限档位仍需人工同意：工作区可写与只读下的文件/命令均需逐项确认", () => {
    const settings = vi.spyOn(engineSettings, "get");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk" } }));
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "src/index.ts", localOrigin: "file" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "pty.execCommand", command: "pnpm test", localOrigin: "shell" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "mcp.tool", localOrigin: "file" }).decision).toBe("ask");
    // 工作区可写 + local-auto 不生效（预置只在完全访问生效）
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "local-auto" } }));
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "src/index.ts", localOrigin: "file" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "pty.execCommand", command: "pnpm test", localOrigin: "shell" }).decision).toBe("ask");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "read-only" }, approval: { policy: "local-auto" } }));
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "src/index.ts", localOrigin: "file" }).decision).toBe("deny");
    expect(decideApproval({ actionType: "pty.execCommand", command: "pnpm test", localOrigin: "shell" }).decision).toBe("ask");
  });

  it.each(["local-auto", "never"] as const)("only authorizes trusted built-in computer calls with full access + %s", policy => {
    const settings = vi.spyOn(engineSettings, "get");
    const preset = resolveEngineSettings({ sandbox: { mode: "full-access" }, approval: { policy }, computerUse: { enabled: true } });
    settings.mockReturnValue(preset);
    for (const actionType of COMPUTER_TOOL_NAMES) {
      const op = { actionType, localOrigin: "computer" as const };
      expect(decideApproval(op)).toMatchObject({ decision: "allow", policy: "local-auto" });
      expect(decideApproval({ ...op, requireHuman: true }).decision).toBe("ask");
      expect(decideApproval({ actionType }).decision).toBe("ask");
    }
    for (const actionType of ["computer.session", "computer.unknown", "plan.review", "mcp.tool", "terminal.input"]) {
      expect(decideApproval({ actionType, localOrigin: "computer" }).decision).not.toBe("allow");
    }
    const click = { actionType: "computer.click", localOrigin: "computer" as const };
    preset.computerUse.enabled = false;
    expect(decideApproval(click).decision).toBe("ask");
    preset.computerUse.enabled = true;
    preset.sandbox.mode = "workspace-write";
    expect(decideApproval(click).decision).toBe("ask");
    preset.sandbox.mode = "full-access";
    preset.approval.policy = "always";
    expect(decideApproval(click).decision).toBe("ask");
  });

  it("only exempts matching built-in shell and file calls under the explicitly enabled full preset", () => {
    const settings = vi.spyOn(engineSettings, "get");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } }));
    const shell = { actionType: "pty.execCommand", command: "pnpm test && pnpm build", localOrigin: "shell" as const };
    const file = { actionType: "fs.writeFile", filePath: ".ocira/verify/a.mts", localOrigin: "file" as const };
    for (const operation of [shell, file]) {
      expect(decideApproval(operation)).toMatchObject({ decision: "allow", policy: "local-auto" });
      expect(decideApproval({ ...operation, requireHuman: true }).decision).toBe("ask");
      expect(decideApproval({ ...operation, localOrigin: undefined }).decision).toBe("ask");
    }
    for (const actionType of ["terminal.complete", "plan.review", "computer.click", "unknown.action"]) {
      expect(decideApproval({ actionType, localOrigin: "shell" }).decision, actionType).toBe("ask");
    }
    for (const actionType of ["mcp.tool", "terminal.input"]) {
      expect(decideApproval({ actionType, localOrigin: "shell" }).decision, actionType).toBe("ask");
    }
    // Under default mcpApproval = "ask", readOnlyMcp alone does not waive confirmation.
    expect(decideApproval({ actionType: "mcp.tool", readOnlyMcp: true }).decision).toBe("ask");
    expect(decideApproval({ ...shell, localOrigin: "file" }).decision).toBe("ask");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "local-auto" } }));
    expect(decideApproval(shell).decision).toBe("ask");
    expect(decideApproval(file).decision).toBe("ask");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" }, approval: { policy: "always" } }));
    expect(decideApproval(shell).decision).toBe("ask");
  });

  it("separates trusted workspace writes from external requests and unconfined shell", () => {
    const settings = vi.spyOn(engineSettings, "get");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } }));
    const file = { actionType: "fs.writeFile", filePath: "src/a.ts", localOrigin: "file" as const };
    expect(decideApproval(file)).toMatchObject({ decision: "allow", policy: "workspace-auto" });
    expect(decideApproval({ ...file, externalOutput: true }).decision).toBe("ask");
    expect(decideApproval({ ...file, localOrigin: undefined }).decision).toBe("ask");
    expect(decideApproval({ actionType: "pty.execCommand", localOrigin: "shell", command: "pnpm test", shellConfined: false }).decision).toBe("ask");
    settings.mockReturnValue(EngineSettingsSchema.parse({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } }));
    expect(decideApproval({ ...file, externalOutput: true }).decision).toBe("allow");
    expect(decideApproval({ ...file, externalOutput: true, requireHuman: true }).decision).toBe("ask");
  });

  it.each(["workspace-write", "full-access"] as const)(
    "makes Never ask non-interactive without granting extra capabilities in %s",
    mode => {
      vi.spyOn(engineSettings, "get").mockReturnValue(resolveEngineSettings({
        sandbox: { mode }, approval: { policy: "never" }
      }));
      expect(decideApproval({ actionType: "pty.execCommand", command: "git status" }).decision).toBe("allow");
      expect(decideApproval({ actionType: "pty.execCommand", command: "pnpm test" }).decision).toBe("deny");
      expect(decideApproval({ actionType: "mcp.tool" }).decision).toBe("deny");
      expect(decideApproval({ actionType: "terminal.input" }).decision).toBe("deny");
      expect(decideApproval({ actionType: "computer.click" }).decision).toBe("ask");
      expect(decideApproval({ actionType: "plan.review" }).decision).toBe("ask");
      expect(decideApproval({ actionType: "fs.writeFile", externalOutput: true }).decision).toBe("deny");
      const localOutput = decideApproval({ actionType: "fs.writeFile", localOrigin: "file", externalOutput: true });
      expect(localOutput.decision).toBe(mode === "full-access" ? "allow" : "deny");
      if (mode === "full-access") expect(localOutput).toMatchObject({ policy: "local-auto" });
    }
  );

  it.each(["always", "by-risk", "local-auto", "never"] as const)("hard-denies read-only writes before the %s policy", policy => {
    vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "read-only" }, approval: { policy, allowedWritePaths: ["src/"] }
    }));
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "src/index.ts", requireHuman: true }).decision).toBe("deny");
    expect(decideApproval({ actionType: "computer.click" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "plan.review" }).decision).toBe("ask");
  });

  it("a prefix allow applies to complete words, and applies independently to every segment", () => {
    vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      approval: { policy: "by-risk", allowedCommandPrefixes: ["pnpm   test", "node --version"] }
    }));
    const op = (command: string) => decideApproval({ actionType: "pty.execCommand", command }).decision;
    expect(op("pnpm test")).toBe("allow");
    expect(op("git status && pnpm test --filter sample")).toBe("allow");
    for (const command of ["pnpm tester", "pnpm test && pnpm lint", "pnpm test; pwd", "pnpm test | cat", "pnpm test > log.txt",
      "pnpm test &&", "pnpm test # comment", 'pnpm test "file name"', "pnpm test\npwd"]) expect(op(command), command).toBe("ask");
  });

  it("directory and glob rules use canonical relative path boundaries", () => {
    expect(isAllowedWritePath("docs/a/file.md", ["docs/"])).toBe(true);
    expect(isAllowedWritePath("docs/file.md", ["docs/*.md"])).toBe(true);
    expect(isAllowedWritePath("docs-file.md", ["docs/"])).toBe(false);
    expect(isAllowedWritePath("docs/a/file.md", ["docs/*.md"])).toBe(false);
    expect(isAllowedWritePath("docs", ["docs/"])).toBe(false);
    expect(isAllowedWritePath("../docs/file.md", ["docs/"])).toBe(false);
    expect(isAllowedWritePath("/docs/file.md", ["docs/"])).toBe(false);
  });

  it("still asks when approval policy is explicitly set to always even in full-access", () => {
    vi.spyOn(engineSettings, "get").mockReturnValue(
      EngineSettingsSchema.parse({
        sandbox: { mode: "full-access" },
        approval: { policy: "always" }
      })
    );

    expect(
      decideApproval({
        actionType: "pty.execCommand",
        command: "git status"
      }).decision
    ).toBe("ask");
  });

  it("allows &&-chained read-only commands and asks for write commands in workspace-write", () => {
    vi.spyOn(engineSettings, "get").mockReturnValue(
      EngineSettingsSchema.parse({
        sandbox: { mode: "workspace-write" },
        approval: { policy: "by-risk" }
      })
    );

    expect(
      decideApproval({
        actionType: "pty.execCommand",
        command: "git log -1 --oneline && git branch --show-current"
      }).decision
    ).toBe("allow");

    expect(
      decideApproval({
        actionType: "pty.execCommand",
        command: "pnpm test"
      }).decision
    ).toBe("ask");
  });

  it("decouples enabled MCP connection handshakes from tool approvals and enforces independent mcpApproval modes", () => {
    const settings = vi.spyOn(engineSettings, "get");
    for (const policy of ["always", "by-risk", "workspace-auto", "local-auto", "never"] as const) {
      for (const mcpApproval of ["ask", "read-only", "auto"] as const) {
        const mode = policy === "local-auto" ? "full-access" : "workspace-write";
        settings.mockReturnValue(resolveEngineSettings({
          sandbox: { mode },
          approval: { policy, mcpApproval }
        }));
        const expectedManual = policy === "never" ? "deny" : "ask";

        // 1) Enabled MCP connection handshake is always allowed unless requireHuman is forced.
        expect(
          decideApproval({ actionType: "mcp.tool", mcpOperation: "connect" }),
          `connect ${policy}/${mcpApproval}`
        ).toMatchObject({ decision: "allow", policy: "mcp-auto" });
        expect(
          decideApproval({ actionType: "mcp.tool", mcpOperation: "connect", requireHuman: true }).decision,
          `connect requireHuman ${policy}/${mcpApproval}`
        ).toBe("ask");

        // 2) Grant / plugin IPC is never exempted by mcpApproval.
        expect(
          decideApproval({ actionType: "mcp.tool", mcpOperation: "grant" }).decision,
          `grant ${policy}/${mcpApproval}`
        ).toBe(expectedManual);

        // 3) Read-only MCP tool execution follows mcpApproval independently of general policy.
        const ro = decideApproval({ actionType: "mcp.tool", mcpOperation: "tool", readOnlyMcp: true });
        if (mcpApproval === "read-only" || mcpApproval === "auto") {
          expect(ro, `ro ${policy}/${mcpApproval}`).toMatchObject({ decision: "allow", policy: "mcp-auto" });
        } else {
          expect(ro.decision, `ro ${policy}/${mcpApproval}`).toBe(expectedManual);
        }

        // 4) Write / non-read-only MCP tool execution only auto-allows under mcpApproval = "auto".
        const rw = decideApproval({ actionType: "mcp.tool", mcpOperation: "tool", readOnlyMcp: false });
        if (mcpApproval === "auto") {
          expect(rw, `rw ${policy}/${mcpApproval}`).toMatchObject({ decision: "allow", policy: "mcp-auto" });
        } else {
          expect(rw.decision, `rw ${policy}/${mcpApproval}`).toBe(expectedManual);
        }

        // 5) requireHuman always forces manual approval regardless of mcpApproval.
        expect(
          decideApproval({ actionType: "mcp.tool", mcpOperation: "tool", readOnlyMcp: true, requireHuman: true }).decision,
          `requireHuman tool ${policy}/${mcpApproval}`
        ).toBe("ask");
      }
    }
  });

  it("keeps full-access and workspace-auto shell approval when per-command read-only confinement is active", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-confined-auth-"));
    const file = path.join(dir, "settings.json");
    const piped = { actionType: "pty.execCommand", command: "pwd && ls docs/ | head -50", localOrigin: "shell" as const, shellConfined: true };
    const write = { actionType: "fs.writeFile", filePath: "src/a.ts", localOrigin: "file" as const };
    try {
      // 1) full-access + never + per-command readOnly confinement: shell stays allowed (local-auto), file write stays hard-denied.
      fs.writeFileSync(file, JSON.stringify({ sandbox: { mode: "full-access" }, approval: { policy: "never" } }));
      const fullStore = new EngineSettingsStore(file);
      vi.spyOn(engineSettings, "get").mockImplementation(() => fullStore.get());
      vi.spyOn(engineSettings, "getTaskAuthorization").mockImplementation(() => fullStore.getTaskAuthorization());
      taskSandbox.runConfined("read-only", () => {
        expect(engineSettings.get().sandbox.mode).toBe("read-only");
        expect(engineSettings.getTaskAuthorization().sandbox.mode).toBe("full-access");
        expect(decideApproval(piped)).toMatchObject({ decision: "allow", policy: "local-auto" });
        expect(decideApproval({ ...piped, localOrigin: undefined }).decision).toBe("deny");
        expect(decideApproval(write).decision).toBe("deny");
      });

      // 2) task-level read-only + per-command readOnly confinement: NEVER escalates back to full-access.
      taskSandbox.run("read-only", () => {
        taskSandbox.runConfined("read-only", () => {
          expect(engineSettings.getTaskAuthorization().sandbox.mode).toBe("read-only");
          expect(decideApproval(piped).decision).toBe("deny");
        });
      });

      // 3) workspace-write + workspace-auto + per-command readOnly confinement: confined shell stays allowed (workspace-auto).
      vi.restoreAllMocks();
      fs.writeFileSync(file, JSON.stringify({ sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } }));
      const wsStore = new EngineSettingsStore(file);
      vi.spyOn(engineSettings, "get").mockImplementation(() => wsStore.get());
      vi.spyOn(engineSettings, "getTaskAuthorization").mockImplementation(() => wsStore.getTaskAuthorization());
      taskSandbox.runConfined("read-only", () => {
        expect(engineSettings.get().sandbox.mode).toBe("read-only");
        expect(decideApproval(piped)).toMatchObject({ decision: "allow", policy: "workspace-auto" });
        expect(decideApproval(write).decision).toBe("deny");
      });
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces Codex-style single-command escalation: always asks in workspace-write, hard-denies in read-only, never, or untrusted origin", () => {
    const settings = vi.spyOn(engineSettings, "get");
    const escalatedCmd = {
      actionType: "pty.execCommand",
      command: "git status",
      localOrigin: "shell" as const,
      escalated: true
    };
    for (const policy of ["always", "by-risk", "workspace-auto", "local-auto"] as const) {
      settings.mockReturnValue(EngineSettingsSchema.parse({
        sandbox: { mode: "workspace-write" },
        approval: { policy, allowedCommandPrefixes: ["git status", "xcrun devicectl"] }
      }));
      expect(decideApproval(escalatedCmd), `workspace-write/${policy}`).toMatchObject({ decision: "ask" });
      expect(decideApproval({ ...escalatedCmd, command: "xcrun devicectl list devices" }), policy).toMatchObject({ decision: "ask" });
    }
    // Never-ask policy refuses escalation instead of auto-allowing.
    settings.mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write" },
      approval: { policy: "never" }
    }));
    expect(decideApproval(escalatedCmd).decision).toBe("deny");

    // Read-only mode always hard-denies escalation regardless of policy.
    for (const policy of ["always", "by-risk", "workspace-auto", "never"] as const) {
      settings.mockReturnValue(EngineSettingsSchema.parse({
        sandbox: { mode: "read-only" },
        approval: { policy }
      }));
      expect(decideApproval(escalatedCmd), `read-only/${policy}`).toMatchObject({ decision: "deny" });
    }

    // Non-local origin or non-shell actions are hard-denied.
    settings.mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write" },
      approval: { policy: "always" }
    }));
    expect(decideApproval({ ...escalatedCmd, localOrigin: undefined }).decision).toBe("deny");
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "a.ts", localOrigin: "file", escalated: true }).decision).toBe("deny");
  });
});
