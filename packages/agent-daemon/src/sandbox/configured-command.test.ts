import { afterEach, expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import * as isolation from "./terminal-isolation.js";
import * as launcher from "./terminal-launch.js";
import { runConfiguredCommand } from "./configured-command.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it("blocks a configured script before preparing a shell if isolation is unavailable", async () => {
  const settings = EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write", allowNetwork: false } });
  vi.spyOn(engineSettings, "get").mockReturnValue(settings);
  vi.spyOn(isolation, "terminalIsolation").mockReturnValue("unavailable");
  const launch = vi.spyOn(launcher, "prepareTerminalLaunch");
  await expect(runConfiguredCommand(settings.sandbox, ".", "setup", 100)).resolves.toMatchObject({
    ok: false, output: "", reason: expect.stringContaining("系统终端沙箱")
  });
  expect(launch).not.toHaveBeenCalled();
});

it("runs and cleans up only the selected wrapper on failure", async () => {
  const settings = EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write", allowNetwork: false } });
  vi.spyOn(engineSettings, "get").mockReturnValue(settings);
  vi.spyOn(isolation, "terminalIsolation").mockReturnValue("linux");
  const cleanup = vi.fn();
  const prepare = vi.spyOn(launcher, "prepareTerminalLaunch").mockReturnValue({
    file: process.execPath, args: ["-e", "console.error('fixture failed');process.exitCode=1"],
    env: {}, pipeOnly: true, cleanup
  });
  await expect(runConfiguredCommand(settings.sandbox, ".", "setup", 5000)).resolves.toEqual({
    ok: false, output: "fixture failed", reason: "退出码 1"
  });
  expect(prepare).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
});

it.skipIf(process.platform === "win32")("does not block cancellation or timers while setup is running", async () => {
  const settings = EngineSettingsSchema.parse({ sandbox: { mode: "full-access" } });
  vi.spyOn(engineSettings, "get").mockReturnValue(settings);
  vi.stubEnv("SHELL", "/bin/sh");
  const controller = new AbortController();
  const cancel = setTimeout(() => controller.abort(), 80);
  try {
    await expect(runConfiguredCommand(settings.sandbox, ".", "sleep 8", 3000, controller.signal))
      .resolves.toMatchObject({ ok: false, reason: "任务已取消" });
    await expect(runConfiguredCommand(settings.sandbox, ".", "sleep 8", 100))
      .resolves.toMatchObject({ ok: false, reason: "命令执行超时" });
  } finally { clearTimeout(cancel); }
});
