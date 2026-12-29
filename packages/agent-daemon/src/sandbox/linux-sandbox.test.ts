import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { terminalStdio } from "./terminal-process.js";
import { isLinuxSandboxAvailable, linuxSandboxArgs, wrapWithLinuxSandbox } from "./linux-sandbox.js";

function runSpec(spec: ReturnType<typeof wrapWithLinuxSandbox>) {
  try {
    return spawnSync(spec.file, spec.args, {
      encoding: "utf8", env: spec.envOverride, timeout: 5_000, stdio: terminalStdio(spec)
    });
  } finally { spec.cleanup(); }
}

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
    const result = runSpec(wrapped);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(path.join(project, "receipt"), "utf8")).toBe("ok");
    expect(fs.readFileSync(outside, "utf8")).toBe("do not mount");
  } finally { fs.rmSync(base, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "linux" || !process.env.OCIRA_REQUIRE_LINUX_SANDBOX)(
  "keeps existing project control metadata read-only in a writable workspace", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-linux-control-"));
    try {
      fs.mkdirSync(path.join(base, ".git"));
      fs.writeFileSync(path.join(base, ".git", "config"), "fixture");
      fs.writeFileSync(path.join(base, ".agents"), "fixture");
      const spec = wrapWithLinuxSandbox(
        "test -r .git/config && test ! -w .git/config && test ! -w .agents && printf ok > receipt",
        { workspaceRoot: base, mode: "workspace-write", allowNetwork: true });
      const result = runSpec(spec);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(base, "receipt"), "utf8")).toBe("ok");
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  }
);

it.skipIf(process.platform !== "linux" || !process.env.OCIRA_REQUIRE_LINUX_NETWORK_NAMESPACE && !isLinuxSandboxAvailable(false))("keeps network-off launches inside their own network namespace", () => {
  const available = isLinuxSandboxAvailable(false);
  if (!available && !process.env.OCIRA_REQUIRE_LINUX_NETWORK_NAMESPACE) return;
  expect(available, "network namespace kernel probe").toBe(true);
  const host = fs.readlinkSync("/proc/self/ns/net");
  const wrap = wrapWithLinuxSandbox("readlink /proc/self/ns/net", { mode: "read-only", allowNetwork: false });
  const output = runSpec(wrap);
  expect(output.status, output.stderr).toBe(0);
  expect(output.stdout.trim()).toMatch(/^net:\[\d+\]$/u);
  expect(output.stdout.trim()).not.toBe(host);
});

it.skipIf(process.platform !== "linux" ||
  (!process.env.OCIRA_REQUIRE_LINUX_NETWORK_NAMESPACE && !isLinuxSandboxAvailable(false)))(
  "reaches the same host listener only when the sandbox enables networking", async () => {
    expect(isLinuxSandboxAvailable(true), "network-enabled sandbox probe").toBe(true);
    const server = net.createServer(socket => socket.end("ocira-network-fixture\n"));
    try {
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const port = (server.address() as net.AddressInfo).port;
      const run = async (allowNetwork: boolean) => {
        // Numeric loopback, a synthetic server and a known response avoid DNS/external-network dependencies.
        const spec = wrapWithLinuxSandbox(
          `/bin/bash -c 'if read -r reply < /dev/tcp/127.0.0.1/${port}; then printf "%s" "$reply"; else printf "%s" blocked; fi'`,
          { mode: "read-only", allowNetwork });
        return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(spec.file, spec.args, {
            cwd: "/", env: spec.envOverride, stdio: terminalStdio(spec),
            signal: AbortSignal.timeout(4_000)
          });
          let stdout = "", stderr = "";
          child.stdout!.on("data", chunk => { stdout += String(chunk); });
          child.stderr!.on("data", chunk => { stderr += String(chunk); });
          child.once("error", reject);
          child.once("close", status => resolve({ status, stdout, stderr }));
        }).finally(spec.cleanup);
      };
      const online = await run(true);
      expect(online.status, online.stderr).toBe(0);
      expect(online.stdout).toBe("ocira-network-fixture");
      expect(isLinuxSandboxAvailable(false), "network-disabled sandbox probe").toBe(true);
      const offline = await run(false);
      expect(offline.status, offline.stderr).toBe(0);
      expect(offline.stdout).toBe("blocked");
    } finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
  }, 12_000
);
