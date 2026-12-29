import { expect, it, vi } from "vitest";
import { prepareTerminalLaunch } from "./terminal-launch.js";

const read = { mode: "read-only", allowNetwork: false } as const;
const full = { mode: "full-access", allowNetwork: true } as const;
const launcher = (file: string) => ({ file, args: ["fixture"], networkIsolated: true, cleanup: vi.fn() });
const fixture = () => ({
  platform: "linux" as NodeJS.Platform, linux: vi.fn(() => ({ ...launcher("bwrap"), backend: "linux-bwrap" as const })),
  linuxEnv: vi.fn(() => ({ PATH: "/usr/bin" })),
  seatbelt: vi.fn(() => null),
  windows: vi.fn(() => ({ ...launcher("codex.exe"), backend: "windows-restricted-token" as const, env: { CODEX_HOME: "fixture" }, envOverride: { CODEX_HOME: "fixture" } })),
  childEnv: vi.fn(() => ({ PATH: "/host" }))
});

it("does not prepare a raw shell when isolation is required or has disappeared", () => {
  const b = fixture();
  for (const [isolation, profile, required] of [
    ["unavailable", read, false], ["unrestricted", read, false], ["unrestricted", full, true],
    ["linux", full, false], ["seatbelt", read, true]
  ] as const) {
    expect(() => prepareTerminalLaunch(isolation, profile, "/fixture", [], "fixture", required, b))
      .toThrow(/系统终端沙箱/);
  }
  expect(b.childEnv).not.toHaveBeenCalled();
});

it("keeps Linux filesystem roots and offline policy in the kernel adapter", () => {
  const b = fixture();
  expect(prepareTerminalLaunch("linux", read, "/fixture", ["/extra"], "fixture", true, b))
    .toMatchObject({ file: "bwrap", pipeOnly: true, env: { PATH: "/usr/bin" } });
  expect(b.linux).toHaveBeenCalledWith("fixture", expect.objectContaining({
    workspaceRoot: "/fixture", extraRoots: ["/extra"], allowNetwork: false, mode: "read-only"
  }));
  expect(b.childEnv).not.toHaveBeenCalled();
});

it("uses only the Windows wrapper environment and does not retry an unavailable runner", () => {
  const b = fixture();
  const workspace = { mode: "workspace-write", allowNetwork: false } as const;
  expect(prepareTerminalLaunch("windows", workspace, "C:\\Fixture", [], "fixture", true, b))
    .toMatchObject({ file: "codex.exe", pipeOnly: true, env: { CODEX_HOME: "fixture" } });
  b.windows.mockImplementationOnce(() => { throw new Error("runtime not configured"); });
  expect(() => prepareTerminalLaunch("windows", workspace, "C:\\Fixture", [], "fixture", true, b))
    .toThrow(/命令未执行/);
  expect(b.childEnv).not.toHaveBeenCalled();
  expect(b.seatbelt).not.toHaveBeenCalled();
});

it("allows a native launcher only for explicit full access", () => {
  const b = { ...fixture(), platform: "win32" as const };
  expect(prepareTerminalLaunch("unrestricted", full, "C:\\Fixture", [], "fixture", false, b))
    .toMatchObject({ file: "powershell.exe", args: ["-Command", "fixture"], pipeOnly: false });
  expect(b.windows).not.toHaveBeenCalled();
});


it("defaults to a system shell on Linux and retains the host's selected shell", () => {
  const b = fixture();
  try {
    vi.stubEnv("SHELL", undefined);
    expect(prepareTerminalLaunch("unrestricted", full, "/fixture", [], "fixture", false, b))
      .toMatchObject({ file: "/bin/sh", args: ["-lc", "fixture"] });
    expect(prepareTerminalLaunch("unrestricted", full, "/fixture", [], "fixture", false, { ...b, platform: "darwin" }))
      .toMatchObject({ file: "/bin/zsh" });
    vi.stubEnv("SHELL", "/bin/bash");
    expect(prepareTerminalLaunch("unrestricted", full, "/fixture", [], "fixture", false, b))
      .toMatchObject({ file: "/bin/bash" });
  } finally { vi.unstubAllEnvs(); }
});

it("rejects missing or mismatched network enforcement and releases the wrapper", () => {
  const cleanup = vi.fn();
  const b = { ...fixture(), platform: "darwin" as const, seatbelt: vi.fn(() => ({
    file: "fixture", args: [], cleanup, backend: "seatbelt" as const, networkIsolated: false
  })) };
  const policy = { ...read, networkMode: "restricted" as const };
  expect(() => prepareTerminalLaunch("seatbelt", policy, "/fixture", [], "test", true, b)).toThrow(/代理/);
  expect(b.seatbelt).not.toHaveBeenCalled();
  expect(() => prepareTerminalLaunch("seatbelt", read, "/fixture", [], "test", true, b)).toThrow(/系统终端沙箱/);
  expect(cleanup).toHaveBeenCalledOnce();
});
