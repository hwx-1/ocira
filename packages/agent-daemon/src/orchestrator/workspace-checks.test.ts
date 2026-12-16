import { it, expect } from "vitest";
import { WorkspaceChecks } from "./workspace-checks.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

it("binds checks to the exact file contents, keeps independent failures and never stores stdout or raw arguments", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-proof-"));
  try {
    const file = path.join(dir, "a.js");
    fs.writeFileSync(file, "a");
    const ledger = new WorkspaceChecks([dir]);
    const run = (command: string, exitCode: number) => ledger.observe("pty.execCommand", { command },
      async () => ({ exitCode, output: "private-log" }));
    await run("pnpm test -- private-flag", 1);
    await run("pnpm lint", 0);
    await run("echo hi", 0);
    expect((await ledger.verify()).map(item => item.status)).toEqual(["failed", "passed"]);
    await run("pnpm test -- private-flag", 0);
    const first = await ledger.verify();
    expect(first.map(item => item.status)).toEqual(["passed", "passed"]);
    expect(first[0]).toMatchObject({runner: "pnpm", exitCode: 0, digest: expect.any(String)});
    expect(JSON.stringify(first)).not.toContain("private-");
    fs.writeFileSync(file, "b");
    expect((await ledger.verify()).map(item => item.status)).toEqual(["stale", "stale"]);
    await run("pnpm lint", 0);
    expect((await ledger.verify()).map(item => item.status)).toEqual(["stale", "passed"]);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

it("background checks require the matching job's exit code", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-job-"));
  try {
    const ledger = new WorkspaceChecks([dir]);
    await ledger.observe("pty.execCommand", { command: "npm test" }, async () => ({status:"running", jobId:"a"}));
    await ledger.observe("job.status", {jobId:"b"}, async () => ({exitCode:0}));
    expect((await ledger.verify())[0].status).toBe("pending");
    await ledger.observe("job.output", {jobId:"a"}, async () => ({exitCode:0}));
    expect((await ledger.verify())[0].status).toBe("passed");
  } finally {
    fs.rmSync(dir, {recursive:true,force:true});
  }
});
