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

const reportPath = "plans/verified-report.md";
const local = "./node_modules/.bin/prettier";
function localWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-local-check-"));
  fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "plans"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ devDependencies: { prettier: "3.0.0" } }));
  fs.writeFileSync(path.join(root, local), "fixture", { mode: 0o755 });
  const file = path.join(root, reportPath);
  fs.writeFileSync(file, "unformatted");
  const ledger = new WorkspaceChecks([root]);
  const run = (command: string, exitCode: number, extra = {}) => ledger.observe(
    "pty.execCommand", { command, ...extra }, async () => ({ exitCode }));
  return { root, file, ledger, run };
}

it("reconciles the six real report checks on the final bytes without discharging any unrelated failure", async () => {
  const { assessOutcome, isRecoverableCheckInLoop } = await import("./assess-outcome.js");
  const { file, ledger, run, root } = localWorkspace();
  try {
    await run("pnpm prettier --check " + reportPath, 1);
    await ledger.observe("pty.execCommand", {
      command: local + " --write " + reportPath + " && " + local + " --check " + reportPath
    }, async () => {
      fs.writeFileSync(file, "formatted");
      return { exitCode: 0 };
    });
    await run("pnpm repo:check", 0);
    await run("pnpm format:check", 0);
    expect((await ledger.verify()).slice(0, 2).map(c => [c.status, c.superseded])).toEqual([
      ["failed", undefined], ["stale", undefined]
    ]);
    await run(local + " --check " + reportPath, 0);
    await run("pnpm typecheck", 0);
    const checks = await ledger.verify();
    expect(checks.map(c => [c.status, !!c.superseded])).toEqual([
      ["failed", true], ["stale", true], ...Array(4).fill(["passed", false])
    ]);
    expect(JSON.stringify(checks)).not.toContain(reportPath);
    expect(checks.filter(isRecoverableCheckInLoop)).toEqual([]);
    for (const strictChecks of [false, true]) {
      expect(assessOutcome({ status:"completed", round:1, checks, strictChecks }).status).toBe("completed");
    }
    fs.writeFileSync(file, "changed again");
    expect((await ledger.verify()).some(c => c.superseded)).toBe(false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.each(["script", "bin", "cwd", "flag", "target", "shell", "write failure", "different project", "reversed"])(
  "does not discard a real failure when a local runner is ambiguous (%s)", async kind => {
    const { root, ledger, run } = localWorkspace();
    try {
      const check = local + " --check " + reportPath;
      if (kind === "script") fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
        devDependencies: { prettier:"3.0.0" }, scripts:{ prettier:"prettier --check . && pnpm lint" }
      }));
      if (kind === "reversed") await run(check, 0);
      await run(kind === "write failure" ? local + " --write " + reportPath + " && " + check :
        "pnpm prettier --check " + reportPath, 1);
      if (kind === "bin") fs.writeFileSync(path.join(root, local), "changed-binary");
      if (kind === "different project") fs.writeFileSync(path.join(root, "package.json"), '{"devDependencies":{"prettier":"4.0.0"}}');
      if (kind !== "reversed") await run(kind === "flag" ? check + " --ignore-unknown" :
        kind === "target" ? check + ".other" : kind === "shell" ? "CI=1 " + check : check, 0, kind === "cwd" ? { cwd:"other" } : {});
      expect((await ledger.verify()).some(c => c.status === "failed" && !c.superseded)).toBe(true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
);

it("requires the matching check to start after the error, including for a late background job", async () => {
  const { root, ledger, run } = localWorkspace();
  try {
    await ledger.observe("pty.execCommand", {command:"pnpm prettier --check " + reportPath},
      async () => ({ status:"running", jobId:"slow" }));
    await run(local + " --check " + reportPath, 0);
    await ledger.observe("job.status", { jobId:"slow" }, async () => ({ status:"failed", exitCode:1 }));
    expect((await ledger.verify())[0].superseded).toBeUndefined();
    await run("pnpm exec prettier --check " + reportPath, 0);
    expect((await ledger.verify())[0]).toMatchObject({ status:"failed", superseded:true });
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it.each(["all", "partial", "different", "failed formatter", "changed", "script modified", "cwd"] as const)(
  "matches the second eight-command retry only when every component was reverified (%s)", async variant => {
    const { assessOutcome, describeCheckReason } = await import("./assess-outcome.js");
    const { file, root, run, ledger } = localWorkspace();
    try {
      const scripts = { "format:check": "prettier --check .", "repo:check": "node scripts/check.mjs",
        "test:scripts": "node --test scripts/*.test.mjs", "typecheck": "tsc --noEmit" };
      const pkg = () => fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
        devDependencies: { prettier: "3" }, scripts
      }));
      pkg();
      const original = "pnpm format:check && pnpm repo:check";
      await run(original, 1);
      await ledger.observe("pty.execCommand", { command: "pnpm exec prettier --write " + reportPath + " && " + original },
        async () => {
          fs.writeFileSync(file, "formatted");
          return { exitCode: variant === "failed formatter" ? 1 : 0 };
        });
      if (variant === "script modified") { scripts["repo:check"] = "tsc --noEmit"; pkg(); }
      await run("pnpm typecheck", 0);
      await ledger.observe("pty.execCommand", {command: "pnpm test:scripts"},
        async () => ({ exitCode: -1, output: "[Timeout] 命令执行超时" }));
      await run("pnpm repo:check", 0);
      if (variant !== "partial") await run(variant === "different" ? "pnpm format:check -- src" :
        "pnpm format:check", 0, variant === "cwd" ? { cwd: "other" } : {});
      await run("node --test scripts/repo-contract.test.mjs", 0);
      if (variant === "all") await run("pnpm repo:check && pnpm format:check && pnpm typecheck", 0);
      if (variant === "changed") fs.appendFileSync(file, "after");
      const checks = await ledger.verify();
      expect(describeCheckReason(checks[0])).toContain(original);
      // A single test file cannot discharge an interrupted full test suite.
      expect(checks[3]).toMatchObject({ status: "blocked", reason: "timeout" });
      expect(checks[3].superseded).toBeUndefined();
      if (variant === "all") {
        expect(checks).toHaveLength(8);
        expect(checks.slice(0, 2).map(c => [c.status, c.superseded])).toEqual([["failed", true], ["stale", true]]);
        expect(assessOutcome({ status: "completed", round: 1, strictChecks: true, checks }).status).toBe("failed");
        await run("pnpm test:scripts", 0);
        expect(assessOutcome({ status: "completed", round: 1, strictChecks: true,
          checks: await ledger.verify() }).status).toBe("completed");
      } else {
        expect(checks.some(c => !c.superseded && c.status === "failed")).toBe(true);
        expect(assessOutcome({ status: "completed", round: 1, checks }).status).toBe("failed");
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
);

it("matches a standalone formatter to a fresh check in a docs-only chain, keeping platform failures visible", async () => {
  const { root, file, run, ledger } = localWorkspace();
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      devDependencies: { prettier: "3" },
      scripts: { "format:check": "prettier --check .", "repo:check": "node scripts/check.mjs", "test:scripts": "node --test" }
    }));
    await run("pnpm repo:check --docs-only && pnpm format:check", 1);
    await run("pnpm test:scripts", 1);
    await ledger.observe("pty.execCommand", { command: "pnpm exec prettier --write " + reportPath }, async () => {
      fs.writeFileSync(file, "formatted");
      return { exitCode: 0 };
    });
    await run("pnpm repo:check && pnpm format:check", 0);
    expect((await ledger.verify()).slice(0, 3).some(r => r.superseded)).toBe(false);
    await run("pnpm exec prettier --check " + reportPath + " && pnpm format:check && pnpm repo:check --docs-only && pnpm repo:check", 0);
    const results = await ledger.verify();
    expect(results.map(c => [c.status, !!c.superseded])).toEqual([
      ["failed", true], ["failed", false], ["stale", true], ["passed", false], ["passed", false]
    ]);
    expect(JSON.stringify(results)).not.toContain(reportPath);
    expect(JSON.stringify(results)).not.toContain("--docs-only");
    fs.writeFileSync(file, "edited again");
    expect((await ledger.verify()).some(c => c.superseded)).toBe(false);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it.each(["-w", "--write", "--write --"])("links Prettier %s only to the same local targets", async write => {
  const { root, file, ledger, run } = localWorkspace();
  try {
    await ledger.observe("pty.execCommand", { command: "pnpm prettier " + write + " " + reportPath }, async () => {
      fs.writeFileSync(file, "formatted");
      return { exitCode: 0 };
    });
    await run(local + " --check " + reportPath + ".other", 0);
    await run(local + " --check " + reportPath + " --ignore-unknown", 0);
    await run(local + " --check " + reportPath, 0, { cwd: "./other" });
    expect((await ledger.verify())[0]).toMatchObject({ status: "stale" });
    expect((await ledger.verify())[0].superseded).toBeUndefined();
    await run(local + " -c " + reportPath, 0);
    expect((await ledger.verify())[0]).toMatchObject({ status: "stale", superseded: true });
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it("does not treat a no-op write as verification of a draft", async () => {
  const { root, ledger, run } = localWorkspace();
  try {
    await run("pnpm exec prettier --write " + reportPath, 0);
    expect(await ledger.verify()).toEqual([]);
    await run(local + " --check " + reportPath, 0);
    expect(await ledger.verify()).toMatchObject([{ status: "passed", checkLabel: "prettier --check" }]);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it("does not transfer a formatter result across binaries or outside the workspace", async () => {
  const { root, file, ledger, run } = localWorkspace();
  try {
    await run("pnpm prettier -w " + reportPath, 0);
    await run("pnpm prettier --write ../outside.md", 0);
    fs.writeFileSync(file, "changed");
    fs.writeFileSync(path.join(root, local), "different binary");
    await run(local + " --check " + reportPath, 0);
    await run(local + " --check ../outside.md", 0);
    expect((await ledger.verify()).slice(0, 2).map(c => [c.status, !!c.superseded]))
      .toEqual([["stale", false], ["stale", false]]);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it.each([1, -1, 126])("does not discharge an unsuccessful standalone formatter (exit %d)", async exitCode => {
  const { root, ledger, run } = localWorkspace();
  try {
    await run("pnpm exec prettier --write " + reportPath, exitCode);
    await run(local + " --check " + reportPath, 0);
    const [formatter] = await ledger.verify();
    expect(formatter.status).toBe(exitCode === 1 ? "failed" : "blocked");
    expect(formatter.superseded).toBeUndefined();
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it("does not replace full checks with a docs-only invocation or with a partial chain", async () => {
  const { root, run, ledger } = localWorkspace();
  try {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      scripts: { "repo:check": "node scripts/check.mjs", "format:check": "prettier --check ." }
    }));
    await run("pnpm repo:check", 1);
    await run("pnpm repo:check --docs-only && pnpm format:check", 1);
    await run("pnpm run repo:check --docs-only", 0);
    const [full, chain] = await ledger.verify();
    expect(full.superseded).toBeUndefined();
    expect(chain.superseded).toBeUndefined();
    await run("pnpm format:check", 0);
    const checked = await ledger.verify();
    expect(checked[0].superseded).toBeUndefined();
    expect(checked[1].superseded).toBe(true);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it("does not replace the same literal command from a different cwd or environment", async () => {
  const { root, ledger, run } = localWorkspace();
  try {
    await run("pnpm typecheck", 1);
    await run("pnpm typecheck", 0, { cwd: "another" });
    await run("pnpm typecheck", 0, { env: { MODE: "skip" } });
    const checks = await ledger.verify();
    expect(checks).toHaveLength(3);
    expect(checks[0].status).toBe("failed");
    expect(checks[0].superseded).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
