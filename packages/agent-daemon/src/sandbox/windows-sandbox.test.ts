import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { expect, it, vi } from "vitest";
import { EngineSettingsSchema } from "@myagent/protocol-sdk";
import { engineSettings } from "../system/settings.js";
import { daemonDb } from "../db/sqlite.js";
import { BackgroundJobManager } from "./background-jobs.js";
import { PtySandboxRunner } from "./pty-runner.js";
import { windowsSandboxProfile, wrapWithWindowsSandbox } from "./windows-sandbox.js";

it("emits independent filesystem and network settings without using ambient Codex config", () => {
  const a = "C:\\Work\\first";
  const b = "C:\\Work\\second";
  const policy = windowsSandboxProfile("workspace-write", false, [a, b], "C:\\state", "C:\\scratch", ["C:\\engine"]);
  expect(policy).toContain('[windows]\nsandbox = "elevated"');
  expect(policy).toContain(`${JSON.stringify(a)} = "write"`);
  expect(policy).toContain(`${JSON.stringify(b)} = "write"`);
  expect(policy).toContain(`${JSON.stringify("C:\\state")} = "deny"`);
  expect(policy).toContain(`${JSON.stringify("C:\\engine")} = "deny"`);
  expect(policy).toContain("[permissions.ocira.network]\nenabled = false");
  expect(windowsSandboxProfile("read-only", true, [a], "C:\\state", "C:\\scratch"))
    .toContain(`${JSON.stringify(a)} = "read"`);
});

it("preserves nested project metadata as read-only and prioritizes explicit denies", () => {
  const root = "C:\\Work";
  const git = root + "\\.git";
  const agent = root + "\\.agents";
  const policy = windowsSandboxProfile("workspace-write", false, [root], "C:\\state", "C:\\scratch", [agent], [git, agent]);
  expect(policy).toContain(`${JSON.stringify(root)} = "write"`);
  expect(policy).toContain(`${JSON.stringify(git)} = "read"`);
  expect(policy).toContain(`${JSON.stringify(agent)} = "deny"`);
  expect(policy).not.toContain(`${JSON.stringify(agent)} = "read"`);
});

it.skipIf(process.platform !== "win32" || !process.env.OCIRA_REQUIRE_WINDOWS_SANDBOX)(
  "runs Windows native positive and negative filesystem checks with a loopback network fixture", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-windows-fixture-"));
    const workspace = path.join(base, "project");
    fs.mkdirSync(workspace);
    const old = path.join(workspace, "existing.txt");
    fs.writeFileSync(old, "original");
    const git = path.join(workspace, ".git");
    fs.mkdirSync(git);
    const config = path.join(git, "config");
    fs.writeFileSync(config, "fixture-config");
    const outside = path.join(base, "outside.txt");
    fs.writeFileSync(outside, "outside");
    const socket = net.createServer(conn => conn.end("ocira-network-fixture"));
    const workId = "ocira-windows-native-" + path.basename(base);
    daemonDb.createTask({ id: workId, prompt: "native sandbox fixture", workspacePath: workspace, status: "running" });
    const settings = vi.spyOn(engineSettings, "get").mockReturnValue(EngineSettingsSchema.parse({
      sandbox: { mode: "workspace-write", allowNetwork: false },
      approval: { policy: "always" }
    }));
    const runner = new PtySandboxRunner(() => undefined, async () => ({ approved: true, humanReviewed: true }));
    const jobs = new BackgroundJobManager(() => undefined);
    let jobId: string | undefined;
    const quote = (p: string) => "'" + p.replaceAll("'", "''") + "'";
    const launch = async (mode: "read-only" | "workspace-write", allowNetwork: boolean, command: string) => {
      const spec = wrapWithWindowsSandbox(command, { workspaceRoot: workspace, extraRoots: [], mode, allowNetwork });
      try {
        return await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(spec.file, spec.args, { cwd: workspace, env: spec.env, stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "", stderr = "";
          child.stdout.on("data", d => { stdout += String(d); });
          child.stderr.on("data", d => { stderr += String(d); });
          child.once("error", reject);
          const timeout = setTimeout(() => child.kill(), 25_000);
          child.once("error", () => clearTimeout(timeout));
          child.once("close", status => {
            clearTimeout(timeout);
            resolve({ status, stdout, stderr });
          });
        });
      } finally { spec.cleanup(); }
    };
    try {
      await new Promise<void>((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
      const port = (socket.address() as net.AddressInfo).port;
      const probe = [
        '$tcp = [Net.Sockets.TcpClient]::new()',
        "try {",
        `  try { $tcp.Connect("127.0.0.1", ${port}) } catch { Write-Output "ocira-network-blocked" }`,
        '  if ($tcp.Connected) { $tcp.GetStream().ReadTimeout = 3000; $reader = [IO.StreamReader]::new($tcp.GetStream()); Write-Output ($reader.ReadToEnd()) }',
        "} finally { $tcp.Dispose() }"
      ].join("\n");
      const online = await launch("read-only", true, probe);
      expect(online.status, online.stderr).toBe(0);
      expect(online.stdout).toContain("ocira-network-fixture");
      const read = await launch("read-only", false, [
        '$ErrorActionPreference = "Stop"',
        `if ((Get-Content -Raw -LiteralPath ${quote(old)}) -ne "original") { exit 10 }`,
        `try { [IO.File]::WriteAllText(${quote(old)}, "unexpected"); exit 11 } catch {}`,
        probe,
        'Write-Output "ocira-readonly-ok"'
      ].join("; "));
      expect(read.status, read.stderr).toBe(0);
      expect(read.stdout).toContain("ocira-readonly-ok");
      expect(read.stdout).toContain("ocira-network-blocked");
      expect(read.stdout).not.toContain("ocira-network-fixture");
      expect(fs.readFileSync(old, "utf8")).toBe("original");
      const write = await launch("workspace-write", false, [
        '$ErrorActionPreference = "Stop"',
        `[IO.File]::WriteAllText(${quote(old)}, "updated")`,
        `try { [IO.File]::WriteAllText(${quote(outside)}, "unexpected"); exit 13 } catch {}`,
        `if ((Get-Content -Raw -LiteralPath ${quote(config)}) -ne "fixture-config") { exit 14 }`,
        `try { [IO.File]::WriteAllText(${quote(config)}, "unexpected"); exit 15 } catch {}`,
        'Write-Output "ocira-workspace-ok"'
      ].join("; "));
      expect(write.status, write.stderr).toBe(0);
      expect(write.stdout).toContain("ocira-workspace-ok");
      expect(fs.readFileSync(old, "utf8")).toBe("updated");
      expect(fs.readFileSync(outside, "utf8")).toBe("outside");
      expect(fs.readFileSync(config, "utf8")).toBe("fixture-config");

      // Check the actual app entry point, not just an independently launched CLI.
      const tool = runner.createExecTool(workspace, workId, jobs);
      const call = { toolCallId: "native", messages: [] };
      const foreground = await tool.execute!({ command: probe + '; Write-Output "ocira-foreground-ok"', reason: "native fixture" }, call);
      expect(foreground).toMatchObject({ exitCode: 0, output: expect.stringContaining("ocira-foreground-ok") });
      expect(foreground).toMatchObject({ output: expect.stringContaining("ocira-network-blocked") });
      const background = await tool.execute!({ command: probe + '; Write-Output "ocira-background-ok"', reason: "native fixture", background: true }, call);
      expect(background).toMatchObject({ status: "running", jobId: expect.any(String) });
      jobId = (background as { jobId: string }).jobId;
      await vi.waitFor(() => {
        expect(jobs.output(jobId!)).toMatchObject({ status: "completed", exitCode: 0, content: expect.stringContaining("ocira-background-ok") });
        expect(jobs.output(jobId!)).toMatchObject({ content: expect.stringContaining("ocira-network-blocked") });
      }, { timeout: 25_000 });
    } finally {
      if (socket.listening) await new Promise<void>(resolve => socket.close(() => resolve()));
      if (jobId && daemonDb.getJob(jobId)?.status === "running") jobs.kill(jobId);
      settings.mockRestore();
      await vi.waitFor(() => fs.rmSync(base, { recursive: true, force: true }));
    }
  }, 120_000
);
