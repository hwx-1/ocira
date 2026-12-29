import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineSettingsSchema, type EngineSettings } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { daemonDb } from "../db/sqlite.js";
import { engineSettings } from "../system/settings.js";
import { BackgroundJobManager } from "./background-jobs.js";
import { runConfiguredCommand } from "./configured-command.js";
import { SandboxNetworkProxy } from "./network-proxy.js";
import { PtySandboxRunner } from "./pty-runner.js";
import { TerminalOutput } from "./terminal-process.js";
import * as isolation from "./terminal-isolation.js";

const context = { toolCallId: "cmd", messages: [] };
const runner = () => new PtySandboxRunner(() => {}, async () => ({ approved: true, humanReviewed: true }));
let root: string;
let project: string;
let settings: EngineSettings;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-terminal-"));
  project = path.join(root, "project");
  fs.mkdirSync(project);
  settings = EngineSettingsSchema.parse({ sandbox: { mode: "workspace-write", networkMode: "off",
    excludeTmpdirEnvVar: true, excludeSlashTmp: true } });
  vi.spyOn(engineSettings, "get").mockImplementation(() => settings);
  if (process.platform !== "win32") vi.stubEnv("SHELL", "/bin/sh");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { force: true, recursive: true });
});

it("preserves a bounded head and rolling tail for large output", () => {
  const output = new TerminalOutput();
  output.append("a".repeat(7999));
  output.append("b".repeat(16001));
  expect(output.text()).toBe("a".repeat(7999) + "b".repeat(16001));
  output.append("z".repeat(1_000_000));
  expect(output.text()).toBe("a".repeat(7999) + "b\n…[输出过长，已省略中间 1000000 字符]…\n" + "z".repeat(16_000));
});

it.each([false, true])("rejects directory replacement during approval (background=%s)", async background => {
  settings.sandbox.mode = "full-access";
  const job = new BackgroundJobManager(() => {});
  const tool = new PtySandboxRunner(() => {}, async () => {
    fs.renameSync(project, project + "-old");
    fs.mkdirSync(project);
    return { approved: true };
  }).createExecTool(project, "test", job);
  const result = await tool.execute!({ command: "echo fixture > receipt", reason: "fixture", background }, context);
  expect(result).toMatchObject({ status: "rejected", output: expect.stringContaining("授权目录已变化") });
  expect(fs.existsSync(path.join(project, "receipt"))).toBe(false);
});

it.each(["cancel", "change", "error"])("releases the proxy if preparation ends before spawn (%s)", async kind => {
  settings.sandbox.networkMode = "restricted";
  const abort = new AbortController();
  vi.spyOn(isolation, "terminalIsolation").mockReturnValue("seatbelt");
  const stop = vi.spyOn(SandboxNetworkProxy.prototype, "stop");
  vi.spyOn(SandboxNetworkProxy.prototype, "start").mockImplementation(async () => {
    if (kind === "error") throw new Error("fixture");
    if (kind === "cancel") abort.abort();
    if (kind === "change") settings.sandbox.allowedDomains.push("changed.example");
    return { port: 42345, proxyUrl: "http://127.0.0.1:42345" };
  });
  const tool = runner().createExecTool(project, "task", undefined, abort.signal);
  const result = await tool.execute!({ command: "echo fixture > receipt", reason: "fixture" }, context);
  expect(result).toMatchObject({ status: kind === "cancel" ? "cancelled" : "rejected" });
  expect(stop).toHaveBeenCalledOnce();
  expect(fs.existsSync(path.join(project, "receipt"))).toBe(false);
});

it.skipIf(process.platform === "win32")("does not report a failed background spawn as a running job", async () => {
  settings.sandbox.mode = "full-access";
  vi.stubEnv("SHELL", path.join(root, "missing-shell"));
  const events = vi.fn(), activity = vi.fn();
  const jobs = new BackgroundJobManager(events, activity);
  const taskId = randomUUID();
  daemonDb.createTask({ id: taskId, prompt: "test", workspacePath: project, status: "running" });
  const tool = runner().createExecTool(project, taskId, jobs);
  const result = await tool.execute!({ command: "echo fixture", reason: "fixture", background: true }, context);
  expect(result).toMatchObject({ status: "rejected" });
  expect(daemonDb.listJobs(taskId)).toMatchObject([{ status: "failed", pid: null }]);
  expect(events).not.toHaveBeenCalled();
  expect(activity).not.toHaveBeenCalled();
});

describe.skipIf(process.platform !== "darwin")("native Seatbelt terminal sessions", () => {
  it("allows the two project roots and keeps their metadata, siblings and engine secrets protected", async () => {
    const extra = path.join(root, "extra");
    fs.mkdirSync(extra);
    for (const dir of [project, extra]) fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(path.join(daemonConfig.homeDir, "fixture"), "private");
    const run = (command: string) => runner().runCommand(project, "task", command, 5000, undefined, [extra], true);
    expect(await run("printf ok > receipt && printf ok > ../extra/receipt")).toMatchObject({ exitCode: 0 });
    for (const command of ["echo blocked > ../outside", "echo blocked > .git/config", "echo blocked > ../extra/.git/config",
      `cat '${daemonConfig.homeDir}/fixture'`]) {
      expect(await run(command)).toMatchObject({ sandboxDenied: true });
    }
    settings.sandbox.mode = "read-only";
    expect(await run("echo blocked > receipt")).toMatchObject({ sandboxDenied: true });
    expect(fs.readFileSync(path.join(project, "receipt"), "utf8")).toBe("ok");
  });

  it("allows a managed task workspace without opening the surrounding engine home", async () => {
    const cwd = path.join(daemonConfig.homeDir, "workspaces", randomUUID());
    fs.mkdirSync(cwd, { recursive: true });
    const run = (command: string) => runConfiguredCommand(settings.sandbox, cwd, command, 5000);
    expect(await run("printf ok > receipt && cat receipt")).toEqual({ ok: true, output: "ok" });
    expect(await run("echo blocked > ../../other")).toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(daemonConfig.homeDir, "other"))).toBe(false);
  });

  it("clears inherited proxies in offline mode and does not forward daemon credentials", async () => {
    vi.stubEnv("HTTP_PROXY", "http://stale.invalid");
    vi.stubEnv("OPENAI_API_KEY", "fixture-token");
    const result = await runConfiguredCommand(settings.sandbox, project,
      'printf "%s/%s/%s/%s/%s" "$OCIRA_SANDBOX" "$OCIRA_SANDBOX_NETWORK" "$NO_PROXY" "$HTTP_PROXY" "$OPENAI_API_KEY"', 5000);
    expect(result).toEqual({ ok: true, output: "seatbelt/off/*//" });
  });

  it("only permits a direct connection to a local test listener in full network mode", async () => {
    const listener = http.createServer((_req, res) => res.end("fixture"));
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    const { port } = listener.address() as AddressInfo;
    const command = `/usr/bin/curl --noproxy '*' --max-time 2 -sS http://127.0.0.1:${port}/`;
    try {
      for (const networkMode of ["full", "off", "restricted"] as const) {
        settings.sandbox.networkMode = networkMode;
        const result = await runConfiguredCommand(settings.sandbox, project, command, 5000);
        expect(result.ok).toBe(networkMode === "full");
        if (result.ok) expect(result.output).toBe("fixture");
      }
    } finally { listener.close(); }
  }, 10000);

  it("releases a background proxy once when stopping a registered job", async () => {
    settings.sandbox.networkMode = "restricted";
    const taskId = randomUUID();
    daemonDb.createTask({ id: taskId, prompt: "test", workspacePath: project });
    const activity = vi.fn();
    const jobs = new BackgroundJobManager(() => {}, activity);
    const stop = vi.spyOn(SandboxNetworkProxy.prototype, "stop");
    const tool = runner().createExecTool(project, taskId, jobs);
    const job = await tool.execute!({ command: "echo ready; exec sleep 15", reason: "test", background: true }, context);
    expect(job).toMatchObject({ status: "running", pid: expect.any(Number) });
    const { jobId } = job as { jobId: string };
    try {
      await vi.waitFor(() => expect(jobs.output(jobId)).toMatchObject({ content: "ready\n" }));
      expect(stop).not.toHaveBeenCalled();
      expect(jobs.kill(jobId, taskId)).toMatchObject({ status: "terminating" });
      expect(jobs.kill(jobId, taskId)).toMatchObject({ status: "terminating" });
      await vi.waitFor(() => {
        expect(daemonDb.getJob(jobId)?.status).toBe("killed");
        expect(stop).toHaveBeenCalledOnce();
      }, { timeout: 6000 });
      expect(activity.mock.calls).toEqual([[1], [-1]]);
    } finally { jobs.kill(jobId); }
  }, 10000);

  it("uses a separate working proxy for foreground, background, and configured scripts", async () => {
    const taskId = randomUUID();
    daemonDb.createTask({ id: taskId, prompt: "test", workspacePath: project, status: "running" });
    const events = vi.fn(), activity = vi.fn();
    const jobs = new BackgroundJobManager(events, activity);
    const tool = runner().createExecTool(project, taskId, jobs);
    settings.sandbox.networkMode = "restricted";
    const start = vi.spyOn(SandboxNetworkProxy.prototype, "start");
    const stop = vi.spyOn(SandboxNetworkProxy.prototype, "stop");
    const command = 'test "$OCIRA_SANDBOX_NETWORK" = restricted && /usr/bin/curl --max-time 2 -sS http://denied.invalid/';
    const foreground = await tool.execute!({ command, reason: "test" }, context);
    expect(foreground).toMatchObject({ exitCode: 0, output: expect.stringContaining("[SandboxNetworkProxy]") });
    const setup = await runConfiguredCommand(settings.sandbox, project, command, 5000);
    expect(setup).toMatchObject({ ok: true, output: expect.stringContaining("[SandboxNetworkProxy]") });
    const job = await tool.execute!({ command, reason: "test", background: true }, context) as { jobId: string };
    expect(job).toMatchObject({ status: "running", pid: expect.any(Number) });
    await vi.waitFor(() => {
      expect(jobs.output(job.jobId)).toMatchObject({ status: "completed", content: expect.stringContaining("[SandboxNetworkProxy]") });
      expect(stop).toHaveBeenCalledTimes(3);
    }, { timeout: 5000 });
    expect(start).toHaveBeenCalledTimes(3);
    expect(new Set(start.mock.instances).size).toBe(3);
    expect(activity.mock.calls).toEqual([[1], [-1]]);
    expect(events.mock.calls.map(([event]) => event.type)).toEqual(["job.started", "job.finished"]);
  }, 15000);
});
