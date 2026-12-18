import { describe, expect, it, vi, afterEach } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { decideApproval, isAllowedWritePath, isForcedManualApproval, isSafeReadOnlyCommand } from "./policy.js";

it("always requires manual review of interactive CLI completion", () => {
  expect(isForcedManualApproval("terminal.complete")).toBe(true);
});

describe("强制人工审批边界", () => {
  it("所有电脑动作与计划审查始终强制；普通工具仍可走全局策略", () => {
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

  it("keeps approval and containment independent in full-access", () => {
    vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "full-access" }, approval: { policy: "by-risk" }
    }));
    expect(decideApproval({ actionType: "pty.execCommand", command: "pnpm test" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "fs.writeFile", filePath: "src/index.ts" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "terminal.input" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "mcp.tool" }).decision).toBe("ask");
    expect(decideApproval({ actionType: "mcp.tool", readOnlyMcp: true }).decision).toBe("allow");
    expect(decideApproval({ actionType: "pty.execCommand", command: "git status" }).decision).toBe("allow");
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
    for (const actionType of ["mcp.tool", "terminal.input", "terminal.complete", "plan.review", "computer.click", "unknown.action"]) {
      expect(decideApproval({ actionType, localOrigin: "shell" }).decision, actionType).toBe("ask");
    }
    expect(decideApproval({ actionType: "mcp.tool", readOnlyMcp: true })).toMatchObject({ decision: "allow", policy: "by-risk" });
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
});
