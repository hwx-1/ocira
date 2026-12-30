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

it("reconciles finished background jobs on verify and via job.status list calls", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-job-reconcile-"));
  try {
    fs.writeFileSync(path.join(dir, "index.ts"), "export const x = 1;\n");
    let jobState: { status: string; exitCode: number | null } = { status: "running", exitCode: null };
    const ledger = new WorkspaceChecks([dir], undefined, {
      inspectJob: (id) => (id === "job_1" ? jobState : undefined)
    });
    await ledger.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ status: "running", jobId: "job_1" }));
    expect((await ledger.verify())[0]).toMatchObject({ status: "pending", reason: "still_running" });
    jobState = { status: "completed", exitCode: 0 };
    expect((await ledger.verify())[0]).toMatchObject({ status: "passed", exitCode: 0 });

    const listLedger = new WorkspaceChecks([dir]);
    await listLedger.observe("pty.execCommand", { command: "pnpm lint" }, async () => ({ status: "running", jobId: "job_2" }));
    await listLedger.observe("job.status", {}, async () => ({ jobs: [{ id: "job_2", status: "completed", exitCode: 0 }] }));
    expect((await listLedger.verify())[0]).toMatchObject({ status: "passed", exitCode: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("marks exploratory blocked commands as superseded once a later check passes, without forgiving genuine test failures", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-supersede-"));
  try {
    fs.writeFileSync(path.join(dir, "app.ts"), "export const ok = true;\n");
    const ledger = new WorkspaceChecks([dir]);
    await ledger.observe("pty.execCommand", { command: "pytest" }, async () => ({ exitCode: 127, output: "not found" }));
    await ledger.observe("pty.execCommand", { command: "npm test" }, async () => ({ exitCode: -1, output: "[Timeout] 命令执行超时" }));
    await ledger.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ exitCode: 0, output: "ok" }));
    const results = await ledger.verify();
    expect(results).toMatchObject([
      { runner: "pytest", status: "blocked", reason: "command_not_found", superseded: true, exitCode: 127 },
      { runner: "npm", status: "blocked", reason: "timeout", superseded: true, exitCode: -1 },
      { runner: "pnpm", status: "passed", exitCode: 0 }
    ]);

    const failing = new WorkspaceChecks([dir]);
    await failing.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ exitCode: 1, output: "failed" }));
    await failing.observe("pty.execCommand", { command: "pnpm lint" }, async () => ({ exitCode: 0, output: "ok" }));
    const failResults = await failing.verify();
    expect(failResults[0]).toMatchObject({ runner: "pnpm", status: "failed", reason: "command_failed" });
    expect(failResults[0].superseded).toBeUndefined();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("tracks post-check mutations when a non-Git workspace exceeds snapshot limits without fabricating a digest", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-huge-nongit-"));
  try {
    fs.writeFileSync(path.join(dir, "asset.bin"), "a".repeat(2048));
    const ledger = new WorkspaceChecks([dir], undefined, { snapshotOptions: { maxBytes: 128 } });
    await ledger.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ exitCode: 0, output: "ok" }));
    const clean = await ledger.verify();
    expect(clean[0]).toMatchObject({ status: "blocked", reason: "snapshot_limit", unhashedPass: true, exitCode: 0 });
    expect(clean[0].digest).toBeUndefined();

    // A subsequent workspace write flips the unhashed check to stale.
    await ledger.observe("fs.writeFile", { filePath: "asset.bin" }, async () => ({ status: "applied" }));
    const mutated = await ledger.verify();
    expect(mutated[0]).toMatchObject({ status: "stale", reason: "files_changed" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
