import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { captureFiles } from "../delivery/evidence.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-settle-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
let recover: typeof import("../system/startup-recovery.js").recoverInterruptedTaskEvents;

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", root);
  vi.stubEnv("DAEMON_DB_PATH", path.join(root, "isolated.db"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime } = await import("../testing/daemon-runtime.js"));
  ({ recoverInterruptedTaskEvents: recover } = await import("../system/startup-recovery.js"));
  const { remoteManager } = await import("../system/remote.js");
  vi.spyOn(remoteManager, "notifyEvent").mockResolvedValue(undefined);
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup(id: string, gitTask = false) {
  const events: Record<string, unknown>[] = [];
  const cwd = path.join(root, id);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  fs.mkdirSync(cwd);
  if (gitTask) {
    git("init", "-q", "-b", "fixture");
    git("config", "user.name", "Ocira Tests");
    git("config", "user.email", "tests@invalid");
    git("commit", "-qm", "base", "--allow-empty");
    fs.writeFileSync(path.join(cwd, "draft"), "verified\n");
  }
  const workerId = "worker_" + id;
  db.createWorker({ id: workerId, taskId: id, projectPath: cwd, agentKind: "builtin" });
  db.createTask({ id, prompt: "test", workerId, workspacePath: cwd, ...(gitTask ? {
    isolation: "worktree", worktreePath: cwd, branchName: "fixture", baseRef: git("rev-parse", "HEAD"), worktreeState: "active"
  } as const : {}) });
  const { instruction } = db.enqueueWorkerInstruction(workerId, { prompt: "test" });
  db.markWorkerInstruction(instruction.id, { state: "running", round: 1 });
  const hub = createTestRuntime();
  hub.workers.workerCurrentInstruction.set(workerId, instruction.id);
  Object.assign(hub.events, {
    emit: (e: Record<string, unknown>) => events.push(e),
    scheduleRowsChanged: vi.fn()
  });
  hub.terminal.keepAwake.release = vi.fn();
  hub.groupEvents.relayGroupEvent = vi.fn();
  hub.workers.relayWorkerEvent = vi.fn();
  hub.workers.emitWorkerStatus = vi.fn();
  Object.assign(hub.tasks.state, { activeTasks: new Map([[id, { started: true, preparationStarted: gitTask }]]) });
  return { hub, events, git, instruction, cwd,
    replay: () => db.getTaskEvents({ taskId: id }).filter(r => r.event.type === "task.finished"),
    done: () => hub.tasks.lifecycle.finishTask(id, "completed") };
}

it.each(["unrelated", "ignored", "invalid", "unchanged", "verified", "denied", "missing-input"] as const)(
  "checks the declared SVG against the pre-execution baseline and Git snapshot (%s)", async kind => {
    const id = "svg-" + kind;
    const { cwd, git, done, hub, replay } = setup(id, true);
    const before = git("rev-parse", "HEAD");
    const file = "dialog.svg";
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="2" height="2"/></svg>';
    if (kind === "unchanged") fs.writeFileSync(path.join(cwd, file), svg);
    if (kind === "denied") fs.unlinkSync(path.join(cwd, "draft"));
    const task = hub.tasks.state.activeTasks.get(id)!;
    task.fileBaseline = captureFiles(cwd, {
      inputs: kind === "missing-input" ? ["absent.md"] : [], outputs: [file]
    }, true, () => kind === "denied" ? "blocked" : "allowed");
    task.transcript = { content: "设计稿已经完成" };
    if (kind === "ignored") fs.writeFileSync(path.join(cwd, ".gitignore"), "*.svg\n");
    if (kind === "missing-input") expect(task.fileBaseline?.advisoryMissingInputs).toEqual(["absent.md"]);
    if (["verified", "ignored", "invalid", "missing-input"].includes(kind)) {
      fs.writeFileSync(path.join(cwd, file), kind === "invalid" ? "<html/>" : svg);
    }
    done();
    const receipt = replay()[0].event;
    if (kind === "verified" || kind === "missing-input") {
      expect(receipt).toMatchObject({ status: "completed", finalAnswer: "设计稿已经完成", commitSha: git("rev-parse", "HEAD"),
        files: { required: 1, missing: 0, outcome: "satisfied" } });
      expect(git("show", "HEAD:dialog.svg")).toBe(svg);
    } else {
      expect(receipt).toMatchObject({ status: "failed", files: { required: 1, missing: 1, dirty: kind !== "denied",
        reason: kind === "denied" ? "policy_denied" : "missing_output" } });
      if (kind === "ignored") expect(String(receipt.error)).toContain(".gitignore");
      expect(receipt.finalAnswer).toBeUndefined();
      expect(String(receipt.receiptSummary).includes("请检查未提交的改动")).toBe(kind !== "denied");
      expect(git("rev-parse", "HEAD")).toBe(before);
      expect(git("diff", "--cached", "--name-only")).toBe("");
    }
  });

it("pins GitHub review worktrees to the verified commit, never a new checkout HEAD or another remote", async () => {
  const { createWorktree, discardWorktree } = await import("../sandbox/git-worktree.js");
  const { cwd, git } = setup("source-pin", true);
  git("remote", "add", "origin", "git@github.com:Test/Project.git");
  const headSha = git("rev-parse", "HEAD");
  const pin = { repository: "test/project", headSha };
  git("add", "--", "draft");
  git("commit", "-qm", "later");
  const worktree = createWorktree(cwd, "check-pinned", pin);
  try {
    expect(worktree.baseRef).toBe(headSha);
    expect(fs.existsSync(path.join(worktree.worktreePath, "draft"))).toBe(false);
  } finally { discardWorktree(worktree); }
  git("remote", "set-url", "origin", "https://example.org/test/project");
  expect(() => createWorktree(cwd, "wrong-repo", pin)).toThrow();
  git("remote", "set-url", "origin", "https://github.com/test/project.git");
  expect(() => createWorktree(cwd, "bad-ref", { ...pin, headSha: "HEAD" })).toThrow();
  expect(() => createWorktree(cwd, "missing-src", { ...pin, headSha: "1".repeat(40) })).toThrow();
}, 45_000);

it("rejects a stale Bot acceptance when a verified branch changes, preserving both draft and receipt", async () => {
  const { runView } = await import("../system/bot-runtime.js");
  const { decideBotRun } = await import("../system/bot-review.js");
  const id = "review-branch";
  const { done, git, cwd } = setup(id, true);
  db.db.prepare("UPDATE tasks SET bot_id='owner' WHERE id=?").run(id);
  db.createBotRun({ id, automationId: "qa", botId: "owner", triggerType: "manual", projectPath: cwd, prompt: "check" });
  db.updateBotRun(id, { status: "running", taskId: id });
  done();
  const view = () => runView(db.getBotRun(id)!);
  const { attemptId } = view().review!;
  const sha = git("rev-parse", "HEAD");
  expect(view().checkpoint?.commitSha).toBe(sha);
  fs.writeFileSync(path.join(cwd, "draft"), "manual edit\n");
  expect(() => decideBotRun(id, attemptId, "accepted")).toThrow();
  expect(view().review?.state).toBe("pending");
  expect(fs.readFileSync(path.join(cwd, "draft"), "utf8")).toBe("manual edit\n");
  fs.writeFileSync(path.join(cwd, "draft"), "verified\n");
  expect(decideBotRun(id, attemptId, "accepted").changed).toBe(true);
  expect(git("rev-parse", "HEAD")).toBe(sha);
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
}, 45_000);

// Fail only after all earlier writes in the transaction have been attempted.
function rejectFinal(fn: () => void) {
  db.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json,'$.type')='task.finished' BEGIN SELECT RAISE(ABORT,'simulated event failure'); END");
  try { fn(); } finally { db.db.exec("DROP TRIGGER fault"); }
}

it("rolls back plan requests and leaves a rejected decision retryable until both events persist", async () => {
  const id = "approval_atomic";
  const { hub, events } = setup(id);
  const approvalId = "ap_" + id;
  const request = () => hub.tasks.approvals.requestApproval({ taskId: id, approvalId, actionType: "plan.review", riskLevel: "high",
    summary: "review", payload: { round: 2, plan: { goalSummary: "g", nodes: [] } } });
  const fault = (type: string, act: () => void) => {
    db.db.exec(`CREATE TEMP TRIGGER fault BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json,'$.type')='${type}' BEGIN SELECT RAISE(ABORT,'event failed'); END`);
    try { expect(act).toThrow("event failed"); } finally { db.db.exec("DROP TRIGGER fault"); }
  };
  db.db.exec("CREATE TEMP TRIGGER fault BEFORE INSERT ON task_events WHEN json_extract(NEW.event_json,'$.type')='approval.required' BEGIN SELECT RAISE(ABORT,'event failed'); END");
  try { await expect(request()).rejects.toThrow("event failed"); } finally { db.db.exec("DROP TRIGGER fault"); }
  expect(db.getApproval(approvalId)).toBeUndefined();
  expect(hub.tasks.approvals["pendingApprovals"].size).toBe(0);
  expect(events).toHaveLength(0);
  const decision = request();
  const reject = () => hub.tasks.approvals.resolveApproval(approvalId, false, "client", undefined, "补测试");
  fault("plan.review_resolved", reject);
  expect(db.getApproval(approvalId)?.status).toBe("pending");
  expect(hub.tasks.approvals["pendingApprovals"].has(approvalId)).toBe(true);
  expect(events.map(e => e.type)).toEqual(["approval.required", "plan.review_required"]);
  expect(reject()).toBe(true);
  expect(reject()).toBe(false);
  expect(await decision).toMatchObject({approved: false, feedback: "补测试"});
  expect(db.getApproval(approvalId)?.status).toBe("rejected");
  const replay = db.getTaskEvents({ taskId: id });
  expect(events.map(e => e.type)).toEqual(["approval.required", "plan.review_required", "approval.resolved", "plan.review_resolved"]);
  expect(events.map(e => e.seq)).toEqual(replay.map(r => r.seq));
  expect(replay.at(-1)?.event).toMatchObject({round: 2, approved: false, feedback: "补测试"});
});

it("atomically records terminal state, instruction, mailbox and replay before publication", () => {
  const id = "settle_atomic";
  const { done, instruction, events, replay } = setup(id);
  rejectFinal(done);
  expect.soft(db.getTask(id)?.status).toBe("running");
  expect.soft(db.getWorkerInstruction(instruction.id)?.state).toBe("running");
  expect.soft(db.findMailboxByRequestId("worker_done:" + instruction.id, "coordinator")).toBeUndefined();
  expect.soft(events).toHaveLength(0);
  expect(replay()).toHaveLength(0);
  recover();
  expect(db.getTask(id)?.status).toBe("completed");
  expect(db.getWorkerInstruction(instruction.id)?.state).toBe("done");
  expect(replay().map(r => r.event.status)).toEqual(["completed"]);
  recover();
  expect(replay()).toHaveLength(1);
});

it("retries a rolled-back Git receipt while running without re-executing Git or dispatching twice", async () => {
  const id = "live_retry";
  const { hub, events, git, replay, done } = setup(id, true);
  hub.tasks.workers.continueWorkerInstructions = vi.fn();
  rejectFinal(done);
  expect(events).toEqual([]);
  expect(hub.tasks.workers.continueWorkerInstructions).not.toHaveBeenCalled();
  expect(hub.tasks.receipts["receiptTimers"].size).toBe(1);
  const head = git("rev-parse", "HEAD");
  await vi.waitFor(() => expect(replay()).toHaveLength(1), {timeout: 20_000});
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(hub.tasks.receipts["receiptTimers"].size).toBe(0);
  expect(events.filter(e => e.type === "task.finished")).toHaveLength(1);
  expect(hub.tasks.workers.continueWorkerInstructions).toHaveBeenCalledTimes(1);
  expect(replay()[0].event).toMatchObject({status: "completed", commitSha: head});
}, 45_000);

it("rejects an earlier callback for a reused round even if the prompt and instruction match", async () => {
  const { beginAttempt, settleAttempt } = await import("../system/task-settlement.js");
  const id = "same_round";
  const { instruction, replay } = setup(id);
  const task = db.getTask(id)!;
  const old = beginAttempt(id, 1, instruction.id);
  const fresh = beginAttempt(id, 1, instruction.id);
  expect(settleAttempt(task, {status: "completed", attemptId: old})).toBeUndefined();
  expect(replay()).toEqual([]);
  expect(settleAttempt(task, {status: "failed", attemptId: fresh})?.status).toBe("failed");
  expect(settleAttempt(task, {status: "completed", attemptId: old})).toBeUndefined();
  expect(replay().map(r => r.event.attemptId)).toEqual([fresh]);
});

it("records the intermediate verdict for queued work without closing the whole task", async () => {
  const { beginAttempt, settleAttempt } = await import("../system/task-settlement.js");
  const id = "turn_receipt";
  const { instruction, replay } = setup(id);
  const attemptId = beginAttempt(id, 1, instruction.id);
  const receipt = settleAttempt(db.getTask(id)!, {
    status: "completed", attemptId, continueNext: true, transcript: { content: "first result" }
  });
  expect(receipt?.continueNext).toBe(true);
  const events = db.getAllTaskEvents(id).map(row => row.event);
  expect(events).toContainEqual(expect.objectContaining({
    type: "task.round_settled", status: "completed", round: 1, attemptId, finalAnswer: "first result"
  }));
  expect(replay()).toHaveLength(0);
});

it("publishes one sequenced receipt even if finish is called twice", () => {
  const { done, events, replay } = setup("once");
  done();
  done();
  const live = events.filter(e => e.type === "task.finished");
  expect(live).toHaveLength(1);
  expect(replay()).toHaveLength(1);
  expect(live[0]).toMatchObject({ status: "completed", seq: replay()[0].seq, attemptId: expect.any(String) });
  expect(replay()[0].event.attemptId).toBe(live[0].attemptId);
});

it.each([false, true])("reconciles the exact Git result without replaying git commit (drift=%s)", drift => {
  const id = "settle_git_" + drift;
  const { git, events, replay, done, cwd } = setup(id, true);
  rejectFinal(done);
  const head = git("rev-parse", "HEAD");
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
  expect.soft(db.getTask(id)?.status).toBe("running");
  expect.soft(events.some(e => e.type === "task.finished" || e.type === "worktree.committed")).toBe(false);
  if (drift) fs.appendFileSync(path.join(cwd, "draft"), "later edit\n");
  recover();
  recover();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("rev-list", "--count", "HEAD")).toBe("2");
  expect(replay()).toHaveLength(1);
  expect(replay()[0].event.status).toBe(drift ? "interrupted" : "completed");
  const committed = db.getTaskEvents({taskId: id}).filter(r => r.event.type === "worktree.committed");
  if (!drift) {
    expect(committed).toHaveLength(1);
    expect(committed[0].event.commitSha).toBe(head);
    expect(committed[0].seq).toBeLessThan(replay()[0].seq);
    const receipt = replay()[0].event;
    expect(receipt.operationId).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.operationId).not.toEqual(receipt.attemptId);
    expect(git("show", "-s", "--format=%B", "HEAD")).toContain("Ocira-Operation: " + receipt.operationId);
    const rewind = () => db.rewindTask(id, 1, 0, { prompt: "edit", attachmentIds: [] });
    expect(rewind).toThrow(/协作任务/);
    expect(replay()).toHaveLength(1);
    // Exercise the independent task rewrite with the same committed Git receipt.
    db.db.prepare("UPDATE tasks SET worker_id=NULL WHERE id=?").run(id);
    rewind();
    expect(db.db.prepare("SELECT kind FROM history_changes WHERE local_id=?").all(id)).toEqual([{ kind: "rewrite" }]);
    const saved = db.db.prepare("SELECT receipt_json FROM task_attempts WHERE id = ?").get(receipt.attemptId) as {receipt_json: string};
    expect(JSON.parse(saved.receipt_json)).toMatchObject({operationId: receipt.operationId, commitSha: head});
    expect(db.getTaskEvents({taskId: id}).filter(r => r.event.type === "task.finished")).toEqual([]);
  } else {
    expect(fs.readFileSync(path.join(cwd, "draft"), "utf8")).toContain("later edit");
    expect(replay()[0].event.error).toMatch(/核对|检查/);
  }
}, 45_000);

it("rolls back startup expiry and interruptions with their replay entries", () => {
  const id = "startup_fault";
  const { replay, instruction } = setup(id);
  db.createApproval({ id: "startup_approve", taskId: id, actionType: "terminal.input", summary: "test", payload: {} });
  rejectFinal(() => expect(() => recover()).toThrow(/simulated event failure/));
  expect.soft(db.getTask(id)?.status).toBe("running");
  expect.soft(db.getApproval("startup_approve")?.status).toBe("pending");
  expect.soft(db.getTaskEvents({ taskId: id })).toHaveLength(0);
  recover();
  expect(replay().map(r => r.event.status)).toEqual(["interrupted"]);
  expect(db.getWorkerInstruction(instruction.id)?.state).not.toBe("running");
});

it("cannot wait forever when an executor claims to need input but supplied no question", () => {
  const id = "empty_question";
  const { hub, replay } = setup(id);
  hub.tasks.lifecycle.finishTask(id, "waiting_input");
  expect(db.getTask(id)?.status).toBe("failed");
  expect(replay()[0].event.error).toMatch(/问题/);
});

it("preserves an actionable question and the latest receipt across replay pruning", () => {
  const id = "prune";
  const { hub, replay } = setup(id);
  hub.tasks.state.activeTasks.get(id)!.input = { requestId: "e6b7a21e-8c22-49e9-a572-fcf302ca63ce", round: 1,
      sections: [{ nodeId: "node", questions: [{question: "选择哪一个目录？"}] }] };
  hub.tasks.lifecycle.finishTask(id, "waiting_input");
  const receiptSeq = replay()[0].seq;
  for (let i=0; i<8; i++) db.appendTaskEvent("another_task", { type: "pty.stdout", chunk: String(i) });
  db.pruneTaskEvents(3);
  expect(db.lastInputEvent(id)).toMatchObject({status: "waiting_input", input: hub.tasks.state.activeTasks.get(id)!.input});
  expect(db.getTaskEvents({taskId: id, sinceSeq: receiptSeq})).toHaveLength(0);
  expect(db.getTaskEvents({taskId: "another_task"})).toHaveLength(3);
});

it("reports true pruning separately from sparse task sequence numbers", () => {
  const id = "gap-window";
  const { done } = setup(id);
  const before = db.appendTaskEvent(id, { type: "task.started" });
  db.appendTaskEvent("other", { type: "task.started" });
  db.appendTaskEvent(id, { type: "pty.stdout", chunk: "text" });
  done();
  const page = db.getTaskEventWindow({ taskId: id, sinceSeq: before, limit: 1 });
  expect(page.historyPruned).toBe(false);
  expect(page.hasMore).toBe(true);
  expect(page.nextSinceSeq).toBe(before + 2);
  db.appendTaskEvent("other", { type: "pty.stdout", chunk: "noise" });
  db.pruneTaskEvents(1);
  const after = db.getTaskEventWindow({taskId: id,sinceSeq: before,limit: 1});
  expect(after.historyPruned).toBe(true);
  expect(after.snapshot).toMatchObject({taskId: id, status: "completed", round: 1});
  expect(after.events.map(r=>r.event.type)).toEqual(["task.finished"]);
});

it("records one Bot alert for the approval and its companion plan, and invalidates it on resolution", async () => {
  const { beginAttempt } = await import("../system/task-settlement.js");
  const { claimDesktopReminder, confirmDesktopReminder } = await import("../system/bot-reminders.js");
  const id = "bot_plan_reminder";
  const { hub, events, instruction, cwd } = setup(id);
  db.createBot({ id: "qa-owner", name: "QA", avatar: "Q", expertId: "test", persona: "",
    preferredModelId: null, directory: path.join(root, "bots", "qa"), projectPath: cwd });
  db.createBotAutomation({ id, botId: "qa-owner", name: id, prompt: "check", enabled: true, triggerType: "manual",
    projectPath: cwd, isolation: "local", schedule: null, timezone: "UTC", nextRunAt: null,
    webhookToken: null, webhookSigningKey: null, webhookFilter: {}, requireSignature: true });
  db.db.prepare("UPDATE tasks SET bot_id='qa-owner' WHERE id=?").run(id);
  db.createBotRun({ id, automationId: id, botId: "qa-owner", triggerType: "manual", projectPath: cwd, prompt: "check" });
  db.updateBotRun(id, { status: "running", taskId: id });
  hub.tasks.state.activeTasks.get(id)!.attemptId = beginAttempt(id, 1, instruction.id);
  const request = () => hub.tasks.approvals.requestApproval({ taskId: id, approvalId: "qa-plan", actionType: "plan.review", riskLevel: "high",
    summary: "private command", payload: { round: 1, plan: { goalSummary: "g", nodes: [] } } });
  db.db.exec("CREATE TEMP TRIGGER reject_reminder BEFORE INSERT ON bot_reminders BEGIN SELECT RAISE(ABORT,'outbox failed'); END");
  try { await expect(request()).rejects.toThrow("outbox failed"); } finally { db.db.exec("DROP TRIGGER reject_reminder"); }
  expect(db.getApproval("qa-plan")).toBeUndefined();
  expect(db.getBotRun(id)?.status).toBe("running");
  expect(events).toHaveLength(0);
  const decision = request();
  expect(events.filter(e => e.botReminder === true).map(e => e.type)).toEqual(["approval.required", "plan.review_required"]);
  expect(db.db.prepare("SELECT source_seq,kind FROM bot_reminders WHERE run_id=?").all(id))
    .toEqual([{ kind: "approval", source_seq: events[0].seq }]);
  const claimed = claimDesktopReminder();
  expect(claimed).toMatchObject({ kind: "approval", token: expect.any(String) });
  expect(hub.tasks.approvals.resolveApproval("qa-plan", false, "client")).toBe(true);
  expect(await decision).toMatchObject({ approved: false });
  expect(confirmDesktopReminder(claimed.token!, false)).toBe(false);
});

it("commits non-strict worktree tasks when checks are environment-blocked and avoids pausing workers on deterministic check failures", () => {
  // 1. Blocked check on a normal worktree task commits to the isolated branch with an explicit review notice and keeps worker active.
  const blockedId = "check_blocked_normal";
  const blocked = setup(blockedId, true);
  const blockedActive = blocked.hub.tasks.state.activeTasks.get(blockedId)!;
  blockedActive.transcript = { content: "代码已完成，环境缺少 pytest。" };
  blockedActive.verified = [{ key: "pytest", runner: "pytest", status: "blocked", reason: "command_not_found", exitCode: 127 }];
  blocked.done();
  const blockedReceipt = blocked.replay()[0].event;
  expect(blockedReceipt).toMatchObject({
    status: "completed",
    finalAnswer: "代码已完成，环境缺少 pytest。",
    commitSha: blocked.git("rev-parse", "HEAD"),
    checkpoint: { totalChecks: 1, passedChecks: 0, unverifiedChecks: 1 }
  });
  expect(String(blockedReceipt.receiptSummary)).toContain("请人工核对");
  expect(db.getWorker("worker_" + blockedId)?.paused).toBe(0);

  // 2. Superseded blocked check + later passed check counts only the active passed check.
  const supId = "check_superseded_normal";
  const sup = setup(supId, true);
  const supActive = sup.hub.tasks.state.activeTasks.get(supId)!;
  supActive.transcript = { content: "已改用 pnpm test 验证通过。" };
  supActive.verified = [
    { key: "old", runner: "vitest", status: "blocked", reason: "command_not_found", exitCode: 127, superseded: true },
    { key: "new", runner: "pnpm", status: "passed", exitCode: 0 }
  ];
  sup.done();
  expect(sup.replay()[0].event).toMatchObject({
    status: "completed",
    checkpoint: { totalChecks: 1, passedChecks: 1 }
  });
  expect(sup.replay()[0].event.checkpoint).not.toHaveProperty("unverifiedChecks");

  // 3. Genuine failed check blocks auto-commit with clear diagnostics, without pausing the worker as interrupted.
  const failId = "check_failed_normal";
  const fail = setup(failId, true);
  const failActive = fail.hub.tasks.state.activeTasks.get(failId)!;
  failActive.transcript = { content: "尝试完成" };
  failActive.verified = [{ key: "unit", runner: "pnpm", status: "failed", reason: "command_failed", exitCode: 1 }];
  fail.done();
  const failReceipt = fail.replay()[0].event;
  expect(failReceipt).toMatchObject({ status: "failed" });
  expect(String(failReceipt.error)).toContain("pnpm");
  expect(String(failReceipt.error)).toContain("退出码 1");
  expect(db.getWorker("worker_" + failId)?.paused).toBe(0);
}, 45_000);

it.each([true, false])("applies final-version Prettier checks to ordinary project delivery (rechecked=%s)", async recheck => {
  const { reportChecks } = await import("../testing/report-checks.js");
  const { beginAttempt, settleAttempt } = await import("../system/task-settlement.js");
  const { reviewWorktree } = await import("../sandbox/worktree-transaction.js");
  const id = "project-report-" + recheck;
  const cwd = fs.mkdtempSync(path.join(root, id));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "project");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@invalid");
  fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ devDependencies: { prettier: "3" } }));
  git("add", "--", "package.json");
  git("commit", "-qm", "initial");
  const baseRef = git("rev-parse", "HEAD");
  db.createTask({ id, prompt: "写入排查报告并验证", workspacePath: cwd, isolation: "worktree",
    worktreePath: cwd, branchName: "project", baseRef, worktreeState: "active" });
  const attemptId = beginAttempt(id, 1);
  const name = "investigation.md";
  const fileBaseline = captureFiles(cwd, { inputs: ["package.json"], outputs: [name] }, true, () => "allowed");
  fs.writeFileSync(path.join(cwd, name), "draft");
  const checks = await reportChecks(cwd, name, recheck);
  const checkedRevision = reviewWorktree({ repoRoot: cwd, worktreePath: cwd, branch: "project", baseRef });
  const receipt = settleAttempt(db.getTask(id)!, { status: "completed", attemptId, commit: true, checkedRevision,
    fileBaseline, checks, transcript: { content: "报告已核实" } });
  const proof = JSON.parse((db.db.prepare("SELECT receipt_json FROM task_attempts WHERE id=?")
    .get(attemptId) as { receipt_json: string }).receipt_json);
  expect(receipt?.status).toBe(recheck ? "completed" : "failed");
  expect(proof.checks.filter((c: { superseded?: boolean }) => c.superseded)).toHaveLength(1);
  expect(proof.checks[0]).toMatchObject({ status: "failed", superseded: true });
  if (!recheck) expect(proof.checks[1].superseded).toBeUndefined();
  if (recheck) {
    expect(proof.files.outcome).toBe("satisfied");
    expect(git("diff", "--name-only", baseRef, "HEAD")).toBe(name);
    expect(git("show", "HEAD:" + name)).toBe("verified report");
  } else {
    expect(git("rev-parse", "HEAD")).toBe(baseRef);
    expect(fs.readFileSync(path.join(cwd, name), "utf8")).toBe("verified report\n");
  }
}, 15_000);
