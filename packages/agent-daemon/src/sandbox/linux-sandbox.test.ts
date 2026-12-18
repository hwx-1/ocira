import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { isLinuxSandboxAvailable, linuxSandboxArgs, wrapWithLinuxSandbox } from "./linux-sandbox.js";

it.skipIf(process.platform !== "linux")("mounts only the selected roots, and requests network isolation when disabled", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-linux-layout-"));
  try {
    const opts = { workspaceRoot: base, mode: "workspace-write" as const, allowNetwork: false };
    const args = linuxSandboxArgs(opts, ["/bin/sh", "-c", "test"]);
    expect(args).toContain("--unshare-net");
    expect(args).toContain("--disable-userns");
    const bind = args.indexOf("--bind");
    expect(args.slice(bind, bind + 3)).toEqual(["--bind", fs.realpathSync(base), fs.realpathSync(base)]);
    expect(args.slice(-4)).toEqual(["--", "/bin/sh", "-c", "test"]);
    expect(() => linuxSandboxArgs({ ...opts, protectedRoots: [path.join(base, "secrets")] }, [])).toThrow(/保护目录/);
    expect(() => linuxSandboxArgs({ ...opts, workspaceRoot: "/" }, [])).toThrow(/保护目录/);
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("real namespace permits project writes and hides sibling files", () => {
  const available = isLinuxSandboxAvailable(true);
  if (!available && !process.env.OCIRA_REQUIRE_LINUX_SANDBOX) return;
  expect(available, "bubblewrap kernel probe").toBe(true);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-linux-real-"));
  const project = path.join(base, "project");
  const outside = path.join(base, "outside");
  fs.mkdirSync(project);
  fs.writeFileSync(outside, "do not mount");
  try {
    const command = `test ! -e '${outside}' && printf ok > receipt && printf sandbox-copy > '${outside}'`;
    const wrapped = wrapWithLinuxSandbox(command, { workspaceRoot: project, mode: "workspace-write", allowNetwork: true });
    const result = spawnSync(wrapped.file, wrapped.args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 5_000 });
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(project, "receipt"), "utf8")).toBe("ok");
    expect(fs.readFileSync(outside, "utf8")).toBe("do not mount");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux")("keeps network-off launches inside their own network namespace", () => {
  const available = isLinuxSandboxAvailable(false);
  if (!available && !process.env.OCIRA_REQUIRE_LINUX_NETWORK_NAMESPACE) return;
  expect(available, "network namespace kernel probe").toBe(true);
  const host = fs.readlinkSync("/proc/self/ns/net");
  const wrap = wrapWithLinuxSandbox("readlink /proc/self/ns/net", { mode: "read-only", allowNetwork: false });
  const output = spawnSync(wrap.file, wrap.args, { encoding: "utf8", env: { PATH: "/usr/bin:/bin" }, timeout: 5_000 });
  expect(output.status, output.stderr).toBe(0);
  expect(output.stdout.trim()).toMatch(/^net:\[\d+\]$/u);
  expect(output.stdout.trim()).not.toBe(host);
});
