import { expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { inspectTerminal, sameTerminalProfile, terminalIsolation, terminalIsolationUnavailableMessage } from "./terminal-isolation.js";

it.each(["read-only", "workspace-write"] as const)("requires kernel enforcement for %s", mode => {
  const linux = vi.fn(() => ({ available: true, detail: "fixture" }));
  const mac = vi.fn(() => ({ available: false, detail: "fixture" }));
  const windows = vi.fn(() => ({ available: false, detail: "unconfigured" }));
  expect(terminalIsolation({ mode, allowNetwork: false }, { platform: "linux", linux, mac, windows })).toBe("linux");
  expect(linux).toHaveBeenCalledWith(false);
  linux.mockReturnValue({ available: false, detail: "fixture" });
  expect(terminalIsolation({ mode, allowNetwork: false }, { platform: "linux", linux, mac, windows })).toBe("unavailable");
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "win32", linux, mac, windows })).toBe("unavailable");
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "darwin", linux, mac, windows })).toBe("unavailable");
  mac.mockReturnValue({ available: true, detail: "fixture" });
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "darwin", linux, mac, windows })).toBe("seatbelt");
});

it("only explicitly unrestricted profiles allow native shell execution", () => {
  const linux = vi.fn(), mac = vi.fn(), windows = vi.fn();
  expect(terminalIsolation({ mode: "full-access", allowNetwork: true }, { platform: "win32", linux, mac, windows })).toBe("unrestricted");
  expect(linux).not.toHaveBeenCalled();
  expect(mac).not.toHaveBeenCalled();
});


it.each([false, true])("uses only a configured native Windows runner (network=%s)", allowNetwork => {
  const linux = vi.fn(), mac = vi.fn(), windows = vi.fn(() => ({ available: true, detail: "fixture" }));
  expect(terminalIsolation({ mode: "workspace-write", allowNetwork }, { platform: "win32", linux, mac, windows })).toBe("windows");
  windows.mockReturnValue({ available: false, detail: "fixture" });
  expect(terminalIsolation({ mode: "workspace-write", allowNetwork }, { platform: "win32", linux, mac, windows })).toBe("unavailable");
  expect(linux).not.toHaveBeenCalled();
  expect(mac).not.toHaveBeenCalled();
});

it("distinguishes platform setup failures without recommending a weaker profile", () => {
  const offline = { mode: "workspace-write", allowNetwork: false } as const;
  const linuxOffline = terminalIsolationUnavailableMessage(offline, "linux");
  expect(linuxOffline).toContain("用户和网络命名空间");
  expect(linuxOffline).toContain("人工审批不会替代系统隔离");
  expect(terminalIsolationUnavailableMessage({ ...offline, allowNetwork: true }, "linux")).not.toContain("网络命名空间");
  expect(terminalIsolationUnavailableMessage(offline, "win32")).toContain("SHA-256");
  expect(terminalIsolationUnavailableMessage(offline, "darwin")).toContain("Seatbelt");
  expect(terminalIsolationUnavailableMessage(offline, "freebsd")).toContain("未提供受支持");
});

it("uses the explicit network policy for both the capability report and the probe", () => {
  const linux = vi.fn(() => ({ available: true, seccompEnabled: true, detail: "offline" }));
  const probes = { platform: "linux" as const, linux, mac: vi.fn(), windows: vi.fn() };
  const { isolation, capabilities } = inspectTerminal({ mode: "workspace-write", allowNetwork: true, networkMode: "off" }, probes);
  expect(linux).toHaveBeenCalledWith(false);
  expect(isolation).toBe("linux");
  expect(capabilities).toMatchObject({ networkIsolation: true, networkMode: "off", seccompEnabled: true });
});

it.each(["win32", "linux"] as const)("never treats proxy variables as enforcement on %s", platform => {
  const probe = vi.fn(() => ({ available: true, detail: "available" }));
  const result = inspectTerminal({ mode: "workspace-write", networkMode: "restricted", allowNetwork: true },
    { platform, linux: probe, mac: probe, windows: probe });
  expect(result).toMatchObject({ isolation: "unavailable", capabilities: {
    confined: false, networkIsolation: false, probePassed: false, backend: "none", detail: expect.stringContaining("代理")
  } });
  expect(probe).not.toHaveBeenCalled();
});

it("binds command approval to every execution setting and ignores chat-only changes", () => {
  const before = EngineSettingsSchema.parse({ sandbox: { networkMode: "restricted" } }).sandbox;
  for (const change of [
    { allowedDomains: ["fixture.example"] }, { blockedDomains: ["fixture.example"] },
    { networkMode: "full" as const }, { extraWritableRoots: ["/foo"] }, { denySensitiveReads: false },
    { protectGitDir: false }, { excludeSlashTmp: true }, { excludeTmpdirEnvVar: true }, { windowsBackend: "wsl2" as const }
  ]) expect(sameTerminalProfile(before, { ...before, ...change })).toBe(false);
  expect(sameTerminalProfile(before, { ...before, autoSaveChatAssets: true })).toBe(true);
});
