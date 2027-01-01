import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runTerminalProcess } from "./terminal-process.js";
import { openSeccompBpfFd } from "./linux-seccomp.js";

it.skipIf(process.platform === "win32")("passes the filter descriptor as fd 3 and closes it exactly once", async () => {
  const filter = openSeccompBpfFd({ arch: "x64", denyNetworkSockets: true })!;
  try {
    const result = await runTerminalProcess({
      file: process.execPath, args: ["-e", "console.log(require('node:fs').readFileSync(3).length)"],
      env: {}, pipeOnly: true, extraFd: filter.fd, cleanup: filter.cleanup
    }, { cwd: process.cwd(), timeoutMs: 5000 });
    expect(result.code).toBe(0);
    expect(Number(result.output)).toBe(fs.fstatSync(filter.fd).size);
  } finally { filter.cleanup(); }
  expect(() => fs.fstatSync(filter.fd)).toThrow();
  const other = fs.openSync(os.devNull, "r");
  try {
    filter.cleanup();
    expect(() => fs.fstatSync(other)).not.toThrow();
  } finally { fs.closeSync(other); }
});

it.skipIf(process.platform === "win32")("cancels a whole foreground process group and returns its exit receipt", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-foreground-"));
  const controller = new AbortController();
  try {
    const result = await runTerminalProcess({
      file: "/bin/sh", args: ["-c", "(sleep 0.4; echo leaked > late) & echo ready; wait"],
      env: { PATH: "/usr/bin:/bin" }, pipeOnly: true, cleanup: () => {}
    }, {
      cwd, signal: controller.signal, timeoutMs: 5000,
      onData: chunk => { if (chunk.includes("ready")) controller.abort(); }
    });
    expect(result).toMatchObject({ termination: "cancelled", signal: "SIGKILL" });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(fs.existsSync(path.join(cwd, "late"))).toBe(false);
  } finally { fs.rmSync(cwd, { force: true, recursive: true }); }
});

it.skipIf(process.platform === "win32")("times out descendants holding the pipes after a signalled shell exits", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-pipes-"));
  try {
    const result = await runTerminalProcess({
      file: "/bin/sh", args: ["-c", "(sleep 0.6; echo leaked > late) & kill -TERM $$"],
      env: { PATH: "/usr/bin:/bin" }, pipeOnly: true, cleanup: () => {}
    }, { cwd, timeoutMs: 200 });
    expect(result).toMatchObject({ termination: "timeout", signal: "SIGTERM" });
    await new Promise(resolve => setTimeout(resolve, 650));
    expect(fs.existsSync(path.join(cwd, "late"))).toBe(false);
  } finally { fs.rmSync(cwd, { force: true, recursive: true }); }
});

it.skipIf(process.platform !== "darwin")("gives terminal and pipe callers the same line breaks while retaining progress updates", async () => {
  for (const pipes of [false, true]) {
    const chunks: string[] = [];
    const result = await runTerminalProcess({
      file: "/bin/sh", args: ["-c", "printf 'start\\nstep\\rend\\nlast\\r'"],
      env: { PATH: "/usr/bin:/bin" }, pipeOnly: false, cleanup: () => {}
    }, { cwd: os.tmpdir(), timeoutMs: 5000, pipes, onData: chunk => chunks.push(chunk) });
    expect(result).toMatchObject({ code: 0, output: "start\nstep\rend\nlast\r" });
    expect(chunks.join("")).toBe(result.output);
  }
});
