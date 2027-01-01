import { it, expect, vi } from "vitest";
import { WorkspaceChecks } from "./workspace-checks.js";
import * as evidence from "./workspace-evidence.js";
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

it("shares the final snapshot across concurrent job callbacks and host reconciliation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-bind-"));
  const snapshot = { ok: true, digest: "a".repeat(64), fileCount: 1 } as const;
  let publish!: () => void;
  const hashing = new Promise<void>(resolve => { publish = resolve; });
  const hash = vi.spyOn(evidence, "snapshotWorkspace")
    .mockImplementationOnce(async () => { await hashing; return snapshot; })
    .mockResolvedValue(snapshot);
  try {
    const ledger = new WorkspaceChecks([dir]);
    await ledger.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ status: "running", jobId: "a" }));
    const complete = ledger.observe("job.status", { jobId: "a" }, async () => ({ status: "completed", exitCode: 0 }));
    await Promise.resolve();
    expect(hash).toHaveBeenCalledTimes(1);
    const verification = ledger.verify();
    await Promise.resolve();
    expect(hash).toHaveBeenCalledTimes(1);
    publish();
    await complete;
    expect(await verification).toMatchObject([{ status: "passed", exitCode: 0, digest: snapshot.digest }]);
    expect(hash).toHaveBeenCalledTimes(2);
  } finally {
    publish();
    hash.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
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

it("reconciles the six real report checks on the final bytes", async () => {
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
    // The format-then-check chain attests the post-format bytes (task_d9545b53), so it is
    // a passing proof on the final revision and discharges the earlier identical check.
    expect((await ledger.verify()).slice(0, 2).map(c => [c.status, c.superseded])).toEqual([
      ["failed", true], ["passed", undefined]
    ]);
    await run(local + " --check " + reportPath, 0);
    await run("pnpm typecheck", 0);
    const checks = await ledger.verify();
    expect(checks.map(c => [c.status, !!c.superseded])).toEqual([
      ["failed", true], ...Array(5).fill(["passed", false])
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
      const failure = (await ledger.verify()).find(c => c.status === "failed")!;
      // Editing the manifest produces a different revision, even if the tool is renamed.
      expect(!!failure.superseded).toBe(kind === "different project");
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
  "settles the eight-command retry against the final revision (%s)", async variant => {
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
      expect(checks[3]).toMatchObject({ status: "blocked", reason: "timeout" });
      const changed = variant === "changed";
      const formatterFailed = variant === "failed formatter";
      // No passing evidence survives a subsequent edit. An actual failure on
      // the final bytes also remains binding even after several other passes.
      expect(!!checks[3].superseded).toBe(!changed);
      expect(!!checks[0].superseded).toBe(!changed);
      if (formatterFailed) expect(checks[1]).toMatchObject({ status: "failed", exitCode: 1 });
      if (changed) expect(checks.some(c => c.superseded)).toBe(false);
      if (variant === "script modified") expect(checks[1]).toMatchObject({ status: "stale", superseded: true });
      for (const strictChecks of [true, false]) {
        expect(assessOutcome({ status: "completed", round: 1, strictChecks, checks }).status)
          .toBe(changed || formatterFailed ? "failed" : "completed");
      }
      if (variant === "all") {
        expect(checks).toHaveLength(8);
        await run("pnpm test:scripts", 0);
        expect((await ledger.verify())[3]).toMatchObject({ status: "passed", exitCode: 0 });
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
);

it("retires pre-format failures as history without reporting the formatter as a passed check", async () => {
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
    expect((await ledger.verify()).map(r => !!r.superseded)).toEqual([true, true, false]);
    await run("pnpm exec prettier --check " + reportPath + " && pnpm format:check && pnpm repo:check --docs-only && pnpm repo:check", 0);
    const results = await ledger.verify();
    expect(results.map(c => [c.status, !!c.superseded])).toEqual([
      ["failed", true], ["failed", true], ["passed", false], ["passed", false]
    ]);
    expect(JSON.stringify(results)).not.toContain(reportPath);
    expect(JSON.stringify(results)).not.toContain("--docs-only");
    fs.writeFileSync(file, "edited again");
    expect((await ledger.verify()).some(c => c.superseded)).toBe(false);
  } finally { fs.rmSync(root, { recursive:true, force:true }); }
});

it.each(["-w", "--write", "--write --"])("keeps Prettier %s out of verification even when a real check follows", async write => {
  const { root, file, ledger, run } = localWorkspace();
  try {
    await ledger.observe("pty.execCommand", { command: "pnpm prettier " + write + " " + reportPath }, async () => {
      fs.writeFileSync(file, "formatted");
      return { exitCode: 0 };
    });
    expect(await ledger.verify()).toEqual([]);
    await run(local + " --check " + reportPath + ".other", 0);
    await run(local + " --check " + reportPath + " --ignore-unknown", 0);
    await run(local + " --check " + reportPath, 0, { cwd: "./other" });
    expect(await ledger.verify()).toHaveLength(3);
    await run(local + " -c " + reportPath, 0);
    expect((await ledger.verify()).map(r => r.status)).toEqual(Array(4).fill("passed"));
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
    expect((await ledger.verify()).map(c => [c.status, !!c.superseded]))
      .toEqual([["passed", false], ["passed", false]]);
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

// Regression: task_d9545b53. A format-then-verify chain whose only mutation is its own
// formatter must attest the post-format bytes, multiline (`\` continuation) commands and
// harmless `ls` prefixes are still checks, and identity reruns discharge earlier failures.
it("attests a format-then-verify chain on the final bytes and recognizes multiline and prefixed reruns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-d9545b53-"));
  try {
    fs.mkdirSync(path.join(root, "node_modules/.bin"), { recursive: true });
    fs.mkdirSync(path.join(root, "src"));
    for (const bin of ["prettier", "jest"]) fs.writeFileSync(path.join(root, "node_modules/.bin", bin), "fixture", { mode: 0o755 });
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({
      devDependencies: { prettier: "3", jest: "29" }, scripts: { typecheck: "tsc --noEmit", "repo:check": "node check.mjs" }
    }));
    const file = path.join(root, "src/a.ts");
    fs.writeFileSync(file, "export const a=1");
    const ledger = new WorkspaceChecks([root]);
    const run = (command: string, exitCode: number, mutate?: () => void) => ledger.observe("pty.execCommand", { command },
      async () => { mutate?.(); return { exitCode }; });

    await run("pnpm exec jest --runTestsByPath src/a.test.ts", 1);
    await run("pnpm typecheck && pnpm repo:check", 1);
    fs.writeFileSync(file, "export const a = 1");
    await run("pnpm exec prettier --write src/a.ts && pnpm typecheck && pnpm repo:check && pnpm exec prettier --check src/a.ts && pnpm exec jest \\\n  --runTestsByPath src/a.test.ts", 0,
      () => fs.writeFileSync(file, "export const a = 1;\n"));
    let checks = await ledger.verify();
    expect(checks.map(c => [c.status, !!c.superseded])).toEqual([["failed", true], ["failed", true], ["passed", false]]);

    // A later edit re-opens verification; an `ls`-prefixed rerun is still a real check.
    fs.writeFileSync(file, "export const a = 2;\n");
    expect((await ledger.verify())[2]).toMatchObject({ status: "stale" });
    await run("ls -ld node_modules && pnpm typecheck && pnpm repo:check", 0);
    await run("pnpm exec jest \\\n  --runTestsByPath src/a.test.ts", 0);
    checks = await ledger.verify();
    // A current pass makes the old chain historical without claiming it was rerun.
    expect(checks[2]).toMatchObject({ status: "stale", superseded: true });
    await run("pnpm exec prettier --check src/a.ts", 0);
    checks = await ledger.verify();
    expect(checks.every(c => c.status === "passed" || c.superseded)).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("retires a failed check on older bytes even when no local equivalence is available", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-unrelated-"));
  try {
    fs.writeFileSync(path.join(dir, "a.ts"), "draft");
    const ledger = new WorkspaceChecks([dir]);
    await ledger.observe("pty.execCommand", { command: "pnpm test" }, async () => ({ exitCode: 1 }));
    fs.writeFileSync(path.join(dir, "a.ts"), "fixed?");
    await ledger.observe("pty.execCommand", { command: "pnpm lint" }, async () => ({ exitCode: 0 }));
    const checks = await ledger.verify();
    expect(checks[0]).toMatchObject({ status: "failed", superseded: true, exitCode: 1 });
    expect(checks[0].digest).not.toBe(checks[1].digest);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("binds correlated background results to the finished revision and retains concurrent jobs", async () => {
  const { root, ledger } = localWorkspace();
  try {
    const command = "pnpm test";
    for (const jobId of ["a", "b"]) {
      await ledger.observe("pty_execCommand", { command, background: true }, async () => ({ status: "running", jobId }));
    }
    await ledger.observe("job_status", { jobId: "b" }, async () => ({ id: "a", exitCode: 0 }));
    expect((await ledger.verify()).map(c => c.status)).toEqual(["pending", "pending"]);
    await ledger.observe("job_status", {}, async () => ({ jobs: [{ id: "b", command, status: "completed", exitCode: 0 }] }));
    expect((await ledger.verify()).map(c => c.status)).toEqual(["pending", "passed"]);
    await ledger.observe("job_output", { jobId: "a" }, async () => ({ status: "failed", exitCode: 1 }));
    expect((await ledger.verify())[0].superseded).toBeUndefined();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("does not certify overlapping edits or fabricate a pass without a final snapshot", async () => {
  const { root, file, ledger } = localWorkspace();
  try {
    await ledger.observe("pty_execCommand", { command: "pnpm typecheck" }, async () => {
      await ledger.observe("fs.writeFile", {}, async () => fs.writeFileSync(file, "independent change"));
      return { exitCode: 0 };
    });
    expect((await ledger.verify())[0]).toMatchObject({ status: "stale" });
    const limited = new WorkspaceChecks([root], undefined, { snapshotOptions: { maxBytes: 1 } });
    await limited.observe("pty_execCommand", { command: "pnpm test" }, async () => ({ exitCode: 1 }));
    fs.writeFileSync(file, "fixed");
    await limited.observe("pty_execCommand", { command: "pnpm lint" }, async () => ({ exitCode: 0 }));
    const [failure, unverified] = await limited.verify();
    expect(failure.superseded).toBeUndefined();
    expect(unverified).toMatchObject({ status: "blocked", unhashedPass: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("reconciles scoped literal checks, forwards only the original invocation to this attempt", async () => {
  const { root, ledger, run } = localWorkspace();
  try {
    const original = "pnpm --filter @scope/app typecheck";
    await run(original, 1);
    await run("echo checking && ls -ld node_modules 2>&1 && pnpm --filter '@scope/other' typecheck", 0);
    expect((await ledger.verify())[0].superseded).toBeUndefined();
    await run("echo 'checking app' && pnpm --filter '@scope/app' \\\n  run typecheck 2>&1", 0);
    const rows = await ledger.verify();
    expect(rows[0]).toMatchObject({ status: "failed", superseded: true });
    expect(ledger.invocationFor(rows[0].key)).toEqual({ command: original });
    expect(JSON.stringify(rows)).not.toContain("@scope");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("does not let an unrecognized standalone formatter prove verification", async () => {
  const { root, file, ledger, run } = localWorkspace();
  try {
    await run("pnpm --filter @org/app exec eslint --fix src/app.ts", 0);
    expect(await ledger.verify()).toEqual([]);
    await ledger.observe("pty_execCommand", { command: "pnpm lint --fix && pnpm test" },
      async () => { fs.writeFileSync(file, "fixed"); return { exitCode: 0 }; });
    expect(await ledger.verify()).toMatchObject([{ status: "passed", exitCode: 0 }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("keeps denials visible, and does not invalidate a live workspace test for a read-only diagnostic", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-read-"));
  try {
    const ledger = new WorkspaceChecks([root]);
    await ledger.observe("pty.execCommand", { command: "npm test" }, async () => ({ status: "rejected", exitCode: -1 }));
    await ledger.observe("pty.execCommand", { command: "npm run lint" }, async () => ({ status: "denied", exitCode: -1 }));
    const check = { command: "pnpm -w test", readOnly: true };
    await ledger.observe("pty.execCommand", check, async () => ({ status: "running", jobId: "one" }));
    await ledger.observe("pty.execCommand", { command: "git status" }, async () => ({ exitCode: 0 }));
    await ledger.observe("job.status", { jobId: "one" }, async () => ({ status: "completed", exitCode: 0 }));
    const rows = await ledger.verify();
    expect(rows.map(r => [r.status, r.reason, r.superseded])).toEqual([
      ["blocked", "rejected", undefined], ["blocked", "permission_denied", undefined], ["passed", undefined, undefined]
    ]);
    expect(ledger.invocationFor(rows[2].key)).toEqual(check);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.each(["exit", "fast-exit"] as const)("binds an unpolled job to its pre-repair revision before the next write (%s)", async mode => {
  const { root, file } = localWorkspace();
  try {
    const command = "pnpm test -- old";
    const job = { id: "original", command, exitCode: null as number | null, status: "running" };
    const inspectJob = vi.fn(() => job);
    const ledger = new WorkspaceChecks([root], undefined, { inspectJob });
    await ledger.observe("pty.execCommand", { command }, async () => ({ status: "running", jobId: job.id }));
    await ledger.jobFinished("another");
    expect(inspectJob).not.toHaveBeenCalled();
    job.exitCode = 1;
    job.status = "failed";
    const capture = mode === "exit" ? ledger.jobFinished(job.id) : undefined;
    if (capture) expect(inspectJob).toHaveBeenCalledWith(job.id);
    await ledger.observe("fs.writeFile", {}, async () => fs.writeFileSync(file, "repaired"));
    await capture;
    await ledger.observe("pty.execCommand", { command: "pnpm lint" }, async () => ({ exitCode: 0 }));
    const rows = await ledger.verify();
    expect(rows).toMatchObject([
      { jobId: job.id, status: "failed", exitCode: 1, digest: expect.any(String), superseded: true },
      { status: "passed", digest: expect.any(String) }
    ]);
    expect(rows[0].digest).not.toBe(rows[1].digest);
    expect(inspectJob).toHaveBeenCalledOnce();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("requires stable evidence for a check that overlapped a live background formatter", async () => {
  const { root, file, ledger, run } = localWorkspace();
  try {
    const command = "pnpm exec prettier --write plans/verified-report.md && pnpm test";
    await ledger.observe("pty_execCommand", { command }, async () => ({ status: "running", jobId: "format" }));
    fs.writeFileSync(file, "formatted");
    await run("pnpm lint", 0);
    await ledger.observe("job_status", { jobId: "format" }, async () => ({ status: "completed", exitCode: 0 }));
    expect(await ledger.verify()).toMatchObject([{ status: "passed", digest: expect.any(String) }, { status: "stale" }]);
    await run("pnpm lint", 0);
    expect((await ledger.verify()).map(row => row.status)).toEqual(["passed", "passed"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it.each([
  [{ exitCode: 0, status: "completed" }, "passed", undefined, "ok", undefined],
  [{ exitCode: 1, status: "failed" }, "failed", "command_failed", "error", undefined],
  [{ exitCode: 1, sandboxDenied: true }, "blocked", "permission_denied", "error", "permission"],
  [{ exitCode: 0, status: "denied" }, "blocked", "permission_denied", "error", "permission"],
  [{ exitCode: 0, status: "error" }, "blocked", "execution_error", "error", undefined],
  [{ exitCode: 0, status: "unknown" }, "blocked", "execution_error", "error", undefined],
  [{ exitCode: -1, termination: "timeout", output: "HTTP 401" }, "blocked", "timeout", "error", "timeout"],
  [{ exitCode: -1, termination: "cancelled", output: "[Timeout]" }, "blocked", "cancelled", "error", "interrupted"],
  [{ exitCode: -1, status: "rejected" }, "blocked", "rejected", "rejected", "rejected"],
  [{ exitCode: 0, status: "running", jobId: "still-working" }, "pending", "still_running", "pending", undefined]
] as const)("applies the same terminal result to node and workspace evidence %j", async (result, status, reason, tool, issue) => {
  const { classifyToolReceipt } = await import("./dependency-handoff.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-exit-"));
  try {
    const ledger = new WorkspaceChecks([dir]);
    const command = "pnpm test";
    await ledger.observe("pty.execCommand", { command }, async () => result);
    const [receipt] = await ledger.verify();
    const node = classifyToolReceipt("pty_execCommand", command, result);
    expect([receipt.status, receipt.reason, node.status, node.terminal?.issue]).toEqual([status, reason, tool, issue]);
    expect(!!node.executionBlocked).toBe(status === "blocked");
    expect(node.checkKey).toBe(receipt.key);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
