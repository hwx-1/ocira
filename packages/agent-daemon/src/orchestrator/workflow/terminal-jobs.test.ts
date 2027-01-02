import { expect, it, vi } from "vitest";
import { assessVerification, classifyToolReceipt, isValidationCommand } from "../dependency-handoff.js";
import { latestTerminals, operationProblems } from "../operation-evidence.js";
import { reconcileTerminalJobs, type NativeLaunchCheck } from "./terminal-jobs.js";

const command = 'export PATH="$HOME/.nvm/versions/node/v24.14.0/bin:$PATH"; pnpm bundle:ios --platform ios';
const launch = (id: string, input = command) => classifyToolReceipt("pty_execCommand", input,
  { status: "running", jobId: id });
const job = { taskId: "mine", id: "job-private", status: "completed", command, exitCode: 0, logTail: "PRIVATE_LOG" };
const check = (entries: ReturnType<typeof launch>[]) => assessVerification("[VERIFY_PASSED]", "构建 iOS", entries);

it("recognizes real launch forms without accepting piped, masked or unrelated commands", () => {
  for (const cmd of [
    command,
    "zsh -lic 'pnpm test'",
    "/bin/bash -lc 'npm run build'",
    "cd app && pnpm --filter core test",
    "pnpm tauri build",
    "cargo tauri build",
    "xcrun xcodebuild -scheme Ocira test",
    "./gradlew assembleDebug",
    "./gradlew connectedAndroidTest",
    "./hvigorw assembleHap"
  ]) {
    expect(isValidationCommand(cmd), cmd).toBe(true);
  }
  for (const cmd of [command + " || true", command + "; true", command + " | tee file", "echo 'pnpm test'",
    "zsh -lic 'pnpm test; echo ok'", "pnpm test --help", "node -v", "export PATH=$(pwd):$PATH; pnpm test"]) {
    expect(isValidationCommand(cmd), cmd).toBe(false);
  }
});

it("settles the actual running job, without forwarding its arguments, identifier or output", async () => {
  const entries = [launch(job.id)];
  expect(check(entries).reason).toBe(operationProblems.pending);
  const inspect = vi.fn(() => job);
  expect(await reconcileTerminalJobs("mine", entries, inspect)).toBe(1);
  expect(check(entries)).toEqual({ passed: true, evidence: "command" });
  expect(entries[0].target).toBe("pnpm");
  expect(JSON.stringify(entries)).not.toMatch(/job-private|PRIVATE_LOG|\.nvm/u);
  expect(await reconcileTerminalJobs("mine", entries, inspect)).toBe(0);
  expect(inspect).toHaveBeenCalledOnce();
});

it.each([{ taskId: "foreign" }, { id: "other" }, { command: "pnpm test" }, { status: "running" },
  { status: "unknown" }, { exitCode: null }])("disallows ambiguous or foreign evidence %j", async change => {
  const entries = [launch(job.id)];
  expect(await reconcileTerminalJobs("mine", entries, () => ({ ...job, ...change }))).toBe(0);
  expect(check(entries).passed).toBe(false);
});

it("keeps a second live job distinct even when its command is identical to a completed check", async () => {
  const entries = [launch("pending"), launch(job.id)];
  await reconcileTerminalJobs("mine", entries, (_, id) => id === job.id ? job : undefined);
  expect(check(entries)).toMatchObject({ passed: false, reason: operationProblems.pending });
  expect(latestTerminals(entries)).toHaveLength(2);
});

it("does not overwrite an observed failure and uses the final log for operation evidence", async () => {
  const entries = [launch(job.id), classifyToolReceipt("job.status", job.id, { status: "failed", exitCode: 2 }, command)];
  const inspect = vi.fn(() => job);
  await reconcileTerminalJobs("mine", entries, inspect);
  expect(inspect).not.toHaveBeenCalled();
  expect(check(entries).passed).toBe(false);
  const probe = "zsh -lic 'node -v'";
  const version = [launch(job.id, probe)];
  await reconcileTerminalJobs("mine", version, () => ({ ...job, command: probe, logTail: "v24.14.0\n" }));
  expect(assessVerification("[VERIFY_PASSED]", "新终端验证 Node 版本 v24.14.0", version, { kind: "operation" }).passed).toBe(true);
});

it("does not wait on a cancelled run", async () => {
  const controller = new AbortController();
  controller.abort();
  const inspect = vi.fn(() => job);
  await expect(reconcileTerminalJobs("mine", [launch(job.id)], inspect, controller.signal, 10_000))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(inspect).not.toHaveBeenCalled();
});

const desktop = "pnpm desktop:dev";
const withToolchain = 'export CARGO_HOME=/tmp/rust RUSTUP_HOME=/tmp/toolchain; export PATH="$CARGO_HOME/bin:$PATH"; ' + desktop;
const nativeCheck = (entries: ReturnType<typeof launch>[], proof?: NativeLaunchCheck, marker = "[VERIFY_PASSED]") =>
  assessVerification(marker, "核验运行环境", entries, { kind: "operation", requestedCommand: desktop, nativeReady: proof?.ready });

it("isolates native readiness from other probes, build failures and unrelated jobs", async () => {
  const proof: NativeLaunchCheck = { command: desktop };
  const cmd = 'export PATH="$HOME/bin:$PATH"\nsource "$HOME/.nvm/nvm.sh" >/dev/null 2>&1; nvm use 22 >/dev/null 2>&1\npnpm desktop:dev';
  const run = (command: string, output = "zsh:1: no matches found: *.bak") =>
    classifyToolReceipt("pty_execCommand", command, { exitCode: 1, output });
  const entries = [
    run("ls -la ~/.cargo 2>&1; ls /opt/homebrew/bin | grep -Ei 'rust|cargo|bun' 2>&1"),
    run('ls -la packages | head; echo "---"; grep -rn "file" packages --include=*.ts | head; find . -name "blink.bin"'),
    run("grep -n foo ~/.zshrc; tail -5 ~/.zshrc; ls ~/.zshrc.bak* 2>&1"),
    run('sleep 60; tail -12 ~/logs/build.log; ps aux | grep -c "[b]uild-sidecar"'),
    run(desktop, "missing dependency"), launch(job.id, cmd)
  ];
  await reconcileTerminalJobs("mine", entries, () => ({ ...job, command: cmd, status: "running",
    exitCode: null, nativeLaunchReady: true }), undefined, 0, proof);
  expect(nativeCheck(entries, proof).passed).toBe(true);
  expect(nativeCheck(entries).passed).toBe(false);
  // Regression task_1dfce128: read-only probes after a confirmed launch (empty grep/pgrep,
  // window queries, scratch Swift probes) exit 1 as a normal "not found" and never veto it.
  for (const probe of ["ls missing", "pgrep -fl blink-sidecar", "grep -n 'window' ~/logs/app.log | tail -5",
    "osascript -e 'tell application \"System Events\" to get name of every window of process \"Blink\"'",
    "swift /tmp/window-probe.swift", "lsof -i :1420 2>/dev/null"]) {
    expect(nativeCheck([...entries, run(probe)], proof).passed, probe).toBe(true);
  }
  // A code test belongs to its own verification goal, never to desktop startup.
  for (const after of [run("pnpm test"), run("cargo build"), run("ls $(pnpm build)"), run("bash -c 'grep x y'"),
    run("find . -name '*.bak' -delete"), run("ls > listing.txt"), run("./scripts/check.sh"), run("ls", "HTTP 401")]) {
    expect(nativeCheck([...entries, after], proof).passed, JSON.stringify(after.target ?? after)).toBe(true);
    expect(check([after]).passed).toBe(false);
  }
  for (const blocker of [run("pnpm test"), run("pnpm build"), run("ls; pnpm test | head"),
    run("ls $(pnpm build)"), run("find . -delete"), run("ls", "HTTP 401"), launch("other", "cargo build")]) {
    expect(nativeCheck([blocker, ...entries], proof).passed).toBe(true);
  }
  expect(nativeCheck([entries[0], classifyToolReceipt("pty_execCommand", desktop, { exitCode: 0 })]).passed).toBe(true);
  expect(nativeCheck([...entries, run(desktop)], proof).passed).toBe(false);
});

it("requires the actual unmasked desktop command even with toolchain setup", () => {
  const run = (cmd: string, exitCode = 0) => classifyToolReceipt("pty_execCommand", cmd, { exitCode });
  for (const cmd of [desktop, withToolchain, "source /tmp/env.sh && " + desktop,
    'PATH="$HOME/.cargo/bin:$PATH" ' + desktop, "zsh -lic '" + withToolchain + "'"]) {
    expect(nativeCheck([run(cmd)]).passed, cmd).toBe(true);
    expect(nativeCheck([run(cmd, 1), run("node -v")]).passed, cmd).toBe(false);
  }
  for (const cmd of ["pnpm --version", "echo " + desktop, "pnpm dev", desktop + " --help",
    "bash -nc '" + desktop + "'", "PATH=$(pwd) " + desktop, "true && " + desktop, withToolchain + "; true",
    desktop + " || true", desktop + " | tee log", desktop + " &"]) {
    expect(nativeCheck([run(cmd)]).passed, cmd).toBe(false);
  }
});

it("accepts a live desktop process only for the current verified launch, never as a settled check", async () => {
  const proof: NativeLaunchCheck = { command: desktop };
  const entries = [launch(job.id, withToolchain)];
  const running = { ...job, command: withToolchain, status: "running", exitCode: null, nativeLaunchReady: true };
  expect(nativeCheck(entries, proof).reason).toBe(operationProblems.pending);
  expect(await reconcileTerminalJobs("mine", entries, () => running, undefined, 0, proof)).toBe(0);
  expect(nativeCheck(entries, proof)).toEqual({ passed: true, evidence: "operation" });
  expect(entries[0].status).toBe("pending");
  expect(check(entries).passed).toBe(false);
  expect(nativeCheck(entries, proof, "[VERIFY_FAILED]").passed).toBe(false);
  expect(nativeCheck(entries, proof, "").passed).toBe(true);
  expect(nativeCheck([launch(job.id, withToolchain)], proof).passed).toBe(false);
  expect(nativeCheck([...entries, launch("other", withToolchain)], proof).passed).toBe(false);
  expect(JSON.stringify(entries)).not.toMatch(/job-private|PRIVATE_LOG|CARGO_HOME|toolchain/u);
  await reconcileTerminalJobs("mine", entries, () => ({ ...running, status: "killed", exitCode: -1 }), undefined, 0, proof);
  expect(proof.ready).toBeUndefined();
  expect(nativeCheck(entries, proof).passed).toBe(false);
});

it.each([{ taskId: "foreign" }, { id: "other" }, { command: desktop }, { nativeLaunchReady: false },
  { status: "terminating" }, { exitCode: 1 }])("rejects unconfirmed native startup %j", async change => {
  const proof: NativeLaunchCheck = { command: desktop };
  const entries = [launch(job.id, withToolchain)];
  await reconcileTerminalJobs("mine", entries, () => ({ ...job, command: withToolchain,
    status: "running", exitCode: null, nativeLaunchReady: true, ...change }), undefined, 0, proof);
  expect(proof.ready).toBeUndefined();
  expect(nativeCheck(entries, proof).passed).toBe(false);
});

it("waits for an owned build past the old cutoff and never waits on a different target", async () => {
  const entries = [launch(job.id), launch("other", "npm run dev")];
  const progress = vi.fn();
  let calls = 0;
  const now = vi.spyOn(Date, "now").mockImplementation(() => calls * 50_000);
  try {
    const inspect = vi.fn(() => ++calls === 1 ? { ...job, status: "running", exitCode: null } : job);
    await reconcileTerminalJobs("mine", entries, inspect, undefined, 600_000, undefined,
      { target: command, onWaiting: progress });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenCalledWith(1);
    expect(entries.map(entry => entry.status)).toEqual(["ok", "pending"]);
  } finally { now.mockRestore(); }
});
