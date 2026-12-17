import { describe, expect, it, vi, afterEach } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { decideApproval, isForcedManualApproval, isSafeReadOnlyCommand } from "./policy.js";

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
  });
});

describe("decideApproval", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("auto-allows commands and writes when sandbox mode is full-access under by-risk policy", () => {
    vi.spyOn(engineSettings, "get").mockReturnValue(
      EngineSettingsSchema.parse({
        sandbox: { mode: "full-access" },
        approval: { policy: "by-risk" }
      })
    );

    expect(
      decideApproval({
        actionType: "pty.execCommand",
        riskLevel: "high",
        command: "pnpm test"
      }).decision
    ).toBe("allow");

    expect(
      decideApproval({
        actionType: "fs.writeFile",
        riskLevel: "medium",
        filePath: "src/index.ts"
      }).decision
    ).toBe("allow");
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
        riskLevel: "high",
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
        riskLevel: "high",
        command: "git log -1 --oneline && git branch --show-current"
      }).decision
    ).toBe("allow");

    expect(
      decideApproval({
        actionType: "pty.execCommand",
        riskLevel: "high",
        command: "pnpm test"
      }).decision
    ).toBe("ask");
  });
});
