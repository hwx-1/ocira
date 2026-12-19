import { beforeEach, expect, it, vi } from "vitest";
import { EngineSettingsSchema, type EngineSettings } from "@myagent/protocol-sdk";

const { spawnSync, terminalIsolation, prepareTerminalLaunch } = vi.hoisted(() => ({
  spawnSync: vi.fn(), terminalIsolation: vi.fn(), prepareTerminalLaunch: vi.fn()
}));
vi.mock("node:child_process", () => ({ spawnSync }));
vi.mock("./terminal-isolation.js", () => ({ terminalIsolation }));
vi.mock("./terminal-launch.js", () => ({ prepareTerminalLaunch }));
import { runConfiguredCommand } from "./configured-command.js";

const profile: EngineSettings["sandbox"] = EngineSettingsSchema.parse({
  sandbox: { mode: "workspace-write", allowNetwork: false, autoSaveChatAssets: false }
}).sandbox;
beforeEach(() => { vi.resetAllMocks(); });

it("blocks a configured script without spawning when the native wrapper is unavailable", () => {
  terminalIsolation.mockReturnValue("unavailable");
  prepareTerminalLaunch.mockImplementation(() => { throw new Error("native sandbox unavailable"); });
  expect(runConfiguredCommand(profile, "/fixture", "setup", 100)).toEqual({
    ok: false, output: "", reason: "native sandbox unavailable"
  });
  expect(spawnSync).not.toHaveBeenCalled();
});

it("runs and cleans up only the selected wrapper on failure", () => {
  const cleanup = vi.fn();
  terminalIsolation.mockReturnValue("linux");
  prepareTerminalLaunch.mockReturnValue({ file: "fixture-wrapper", args: ["wrapped"], env: { PATH: "/fixture" }, cleanup });
  spawnSync.mockReturnValue({ status: 1, stdout: "", stderr: "fixture failed" });
  expect(runConfiguredCommand(profile, "/fixture", "setup", 100)).toEqual({
    ok: false, output: "fixture failed", reason: "退出码 1"
  });
  expect(prepareTerminalLaunch).toHaveBeenCalledWith("linux", profile, "/fixture", [], "setup");
  expect(spawnSync).toHaveBeenCalledExactlyOnceWith("fixture-wrapper", ["wrapped"],
    expect.objectContaining({ timeout: 100, env: { PATH: "/fixture" } }));
  expect(cleanup).toHaveBeenCalledOnce();
});
