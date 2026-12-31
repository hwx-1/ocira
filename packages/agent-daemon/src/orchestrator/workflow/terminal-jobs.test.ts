import { expect, it, vi } from "vitest";
import { assessVerification, classifyToolReceipt, isValidationCommand } from "../dependency-handoff.js";
import { latestTerminals, operationProblems } from "../operation-evidence.js";
import { reconcileTerminalJobs } from "./terminal-jobs.js";

const command = 'export PATH="$HOME/.nvm/versions/node/v24.14.0/bin:$PATH"; pnpm bundle:ios --platform ios';
const launch = (id: string, input = command) => classifyToolReceipt("pty_execCommand", input,
  { status: "running", jobId: id });
const job = { taskId: "mine", id: "job-private", status: "completed", command, exitCode: 0, logTail: "PRIVATE_LOG" };
const check = (entries: ReturnType<typeof launch>[]) => assessVerification("[VERIFY_PASSED]", "构建 iOS", entries);

it("recognizes real launch forms without accepting piped, masked or unrelated commands", () => {
  for (const cmd of [command, "zsh -lic 'pnpm test'", "/bin/bash -lc 'npm run build'", "cd app && pnpm --filter core test"]) {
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
