import { expect, it, vi } from "vitest";
import { terminalIsolation, terminalIsolationUnavailableMessage } from "./terminal-isolation.js";

it.each(["read-only", "workspace-write"] as const)("requires kernel enforcement for %s", mode => {
  const linux = vi.fn(() => true);
  const mac = vi.fn(() => false);
  expect(terminalIsolation({ mode, allowNetwork: false }, { platform: "linux", linux, mac })).toBe("linux");
  expect(linux).toHaveBeenCalledWith(false);
  linux.mockReturnValue(false);
  expect(terminalIsolation({ mode, allowNetwork: false }, { platform: "linux", linux, mac })).toBe("unavailable");
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "win32", linux, mac })).toBe("unavailable");
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "darwin", linux, mac })).toBe("unavailable");
  mac.mockReturnValue(true);
  expect(terminalIsolation({ mode, allowNetwork: true }, { platform: "darwin", linux, mac })).toBe("seatbelt");
});

it("only explicitly unrestricted profiles allow native shell execution", () => {
  const linux = vi.fn(), mac = vi.fn();
  expect(terminalIsolation({ mode: "full-access", allowNetwork: true }, { platform: "win32", linux, mac })).toBe("unrestricted");
  expect(linux).not.toHaveBeenCalled();
  expect(mac).not.toHaveBeenCalled();
});


it.each([false, true])("uses only a configured native Windows runner (network=%s)", allowNetwork => {
  const linux = vi.fn(), mac = vi.fn(), windows = vi.fn(() => true);
  expect(terminalIsolation({ mode: "workspace-write", allowNetwork }, { platform: "win32", linux, mac, windows })).toBe("windows");
  windows.mockReturnValue(false);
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
