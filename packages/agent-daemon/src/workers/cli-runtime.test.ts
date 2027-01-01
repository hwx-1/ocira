import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { WorkerCliRuntime } from "./cli-runtime.js";

async function withRuntime(run: (runtime: WorkerCliRuntime, cwd: string) => Promise<void>) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker-process-"));
  const runtime = new WorkerCliRuntime(() => {});
  try { await run(runtime, cwd); }
  finally {
    runtime.stopAll();
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32")("ignores late close from a failed spawn when the worker id is reused", () =>
  withRuntime(async (runtime, cwd) => {
    const workerId = "retry";
    const bin = path.join(cwd, "codex");
    const options = { workerId, cwd, command: [bin, "exec", "--json"], spec: "test" };
    expect(() => runtime.start(options)).toThrow(/启动/);
    expect(runtime.info(workerId)).toBeNull();
    fs.writeFileSync(bin, "#!/bin/sh\nsleep 0.1\necho recovered\n", { mode: 0o700 });
    const current = runtime.start(options);
    await expect.poll(() => current.exited).toBe(true);
    expect(current.exitCode).toBe(0);
    expect(runtime.screen(workerId)).toContain("recovered");
  }));

it.skipIf(process.platform === "win32")("opens a true interactive PTY and retains its final screen for review after exit", () =>
  withRuntime(async (runtime, cwd) => {
    const workerId = "interactive";
    const session = runtime.start({ workerId, cwd, command: ["/bin/sh", "-c",
      'test -t 0 && test -t 1 && printf "terminal-%s" "$1"'], spec: "交付" });
    await expect.poll(() => session.exited).toBe(true);
    expect(session.exitCode).toBe(0);
    expect(session.result).toBeUndefined();
    expect(runtime.info(workerId)).toBeNull();
    expect(runtime.screen(workerId)).toContain("terminal-交付");
    expect(runtime.outputBytes(workerId)).toBe(Buffer.byteLength(runtime.rawTail(workerId)!));
    expect(runtime.paste(workerId, "follow up")).toBe(false);
  }));

it.skipIf(process.platform === "win32").each(["stdout", "stderr"])("admits native success only from the protocol stream (%s)", channel =>
  withRuntime(async (runtime, cwd) => {
    const bin = path.join(cwd, "codex");
    const workerId = "native";
    const lines = [
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "已完成" } }),
      JSON.stringify({ type: "turn.completed" })
    ];
    fs.writeFileSync(bin, ["#!/bin/sh", "test ! -t 1 || exit 3", 'test "$3" = "--" || exit 4',
      "printf '%s\\n' '" + lines.join("' '") + "'" + (channel === "stderr" ? " >&2" : ""),
      "echo diagnostic >&2"].join("\n"), { mode: 0o700 });
    const session = runtime.start({ workerId, cwd, command: [bin, "exec", "--json"], spec: "test" });
    expect(runtime.paste(workerId, "another input")).toBe(false);
    await expect.poll(() => session.exited).toBe(true);
    expect(session.exitCode).toBe(0);
    expect(session.result?.text).toBe(channel === "stdout" ? "已完成" : undefined);
    expect(runtime.screen(workerId)).toContain("diagnostic");
  }));
