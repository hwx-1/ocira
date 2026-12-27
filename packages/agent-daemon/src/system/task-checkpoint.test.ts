import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-checkpoint-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let checkpoints: typeof import("./task-checkpoint.js");
let attempts: typeof import("./task-settlement.js");
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.sqlite"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  attempts = await import("./task-settlement.js");
  checkpoints = await import("./task-checkpoint.js");
}, 30_000);
afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function create(id: string) {
  db.createTask({ id, prompt: "private text", workspacePath: home, isolation: "local", status: "running",
    execution: { prompt: "private text", attachmentIds: [] } });
  return attempts.beginAttempt(id, 1);
}
const progress = [
  { status: "completed" as const, verification: "command" as const, output: "do not transfer" },
  { status: "running" as const, mayHaveSideEffects: true, title: "private description" }
];

it("keeps host facts across interruption and a model switch without injecting model text or authority", async () => {
  const id = "restart";
  const attempt = create(id);
  expect(checkpoints.recordNodeProgress(id, attempt, progress)).toBe(true);
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ round: 1, status: "running", total: 2, completed: 1, verified: 1 });
  const { recoverInterruptedTaskEvents } = await import("./startup-recovery.js");
  recoverInterruptedTaskEvents();
  db.queueTaskFollowUp(id, 1, { prompt: "continue", attachmentIds: [], modelSelection: { preferredModelId: "another" } });
  const next = attempts.beginAttempt(id, 2);
  expect(checkpoints.recordNodeProgress(id, attempt, [])).toBe(false);
  expect(checkpoints.readCheckpoint(id)?.attemptId).toBe(next);
  const message = checkpoints.resumeContext(id, 2);
  expect(message).toContain("1/2");
  expect(message).toContain("中断");
  expect(message).toContain("核对");
  expect(message).not.toMatch(/private|another|do not transfer/);
  expect(message!.length).toBeLessThan(300);
  db.db.prepare("UPDATE tasks SET bot_id = ? WHERE id = ?").run("different-owner", id);
  expect(checkpoints.resumeContext(id, 2)).toBeUndefined();
});

it("uses only the current attempt, structured checks and the matching generation of editable history", () => {
  const id = "edit";
  const old = create(id);
  const current = attempts.beginAttempt(id, 1);
  expect(checkpoints.recordNodeProgress(id, old, progress)).toBe(false);
  checkpoints.recordNodeProgress(id, current, [{ status: "completed", requestedUserInput: true }]);
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ completed: 0, total: 1 });
  const receipt = attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId: current,
    checks: [{ key: "digest", runner: "test", status: "failed", exitCode: 1 }],
    transcript: { content: "private text" } });
  expect(receipt?.pending.at(-1)?.event.checkpoint).toMatchObject({
    status: "failed", passedChecks: 0, totalChecks: 1, delivery: "draft", attemptId: current
  });
  expect(receipt?.pending.at(-1)?.event.receiptSummary).toContain("检查通过 0/1");
  expect(JSON.stringify(checkpoints.readCheckpoint(id))).not.toContain("private");
  db.rewindTask(id, 1, 0, { prompt: "replacement", attachmentIds: [] });
  expect(checkpoints.readCheckpoint(id)).toBeUndefined();
  expect(db.db.prepare("SELECT receipt_json FROM task_attempts WHERE id = ?").get(current)).toBeTruthy();
});

it("rolls back checkpoint completion with the event and never transfers a pending question as a completed step", () => {
  const id = "rollback";
  const attemptId = create(id);
  db.db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON task_events BEGIN SELECT RAISE(ABORT, 'failure'); END");
  try { expect(() => attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId })).toThrow("failure"); }
  finally { db.db.exec("DROP TRIGGER fail"); }
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ status: "running" });
  attempts.prepareRecovery(db.getTask(id)!, attemptId)?.();
  expect(checkpoints.readCheckpoint(id)).toMatchObject({ status: "completed", delivery: "workspace" });
  expect(checkpoints.recordNodeProgress(id, attemptId, progress)).toBe(false);
});

it("binds read-only pages to one live attempt and its historical host receipts, never another scope", async () => {
  const { createTaskHistoryReader } = await import("./task-history-reader.js");
  const { estimateContextTokens } = await import("../context/compaction.js");
  const id = "archive";
  let attemptId = create(id);
  for (let round = 1; round <= 9; round++) {
    const failed = round === 2;
    const transcript = { content: failed ? "FAILED_RESPONSE_DO_NOT_REPLAY" : "正文".repeat(900) + "结论",
      toolSummary: "password=should_not_escape" };
    checkpoints.recordNodeProgress(id, attemptId, progress);
    attempts.settleAttempt(db.getTask(id)!, { status: failed ? "failed" : "completed", attemptId, transcript });
    db.queueTaskFollowUp(id, round, { prompt: "private-injection", rawPrompt: "第" + (round + 1) + "轮", attachmentIds: [] });
    db.updateTaskStatus(id, "running");
    attemptId = attempts.beginAttempt(id, round + 1);
  }
  // Add an eleventh round: 2 and 3 are outside the recent 7, but still inspectable.
  attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId });
  db.queueTaskFollowUp(id, 10, { prompt: "继续", rawPrompt: "继续", attachmentIds: [] });
  db.updateTaskStatus(id, "running");
  const active = attempts.beginAttempt(id, 11);
  const signal = new AbortController();
  const tool = createTaskHistoryReader(db.getTask(id)!, active, signal.signal)!;
  expect(tool.parameters.safeParse({ round: 2, taskId: "another" }).success).toBe(false);
  const read = (round: number, offset = 0) => tool.execute!({ round, offset }, { toolCallId: "check", messages: [] });
  const failed = await read(2);
  expect(failed).toMatchObject({ available: true, host: { status: "failed", possibleChanges: true } });
  expect(JSON.stringify(failed)).not.toContain("FAILED_RESPONSE");
  const old = await read(3);
  expect(old).toMatchObject({ available: true, host: { status: "completed", nodes: [1, 2] } });
  expect(estimateContextTokens(old)).toBeLessThanOrEqual(800);
  expect(JSON.stringify(old)).not.toMatch(/private-injection|should_not_escape/);
  expect("nextOffset" in old && old.nextOffset).toBeGreaterThan(0);
  if ("nextOffset" in old && typeof old.nextOffset === "number") expect(await read(3, old.nextOffset)).toMatchObject({ available: true });
  for (const r of [1, 4, 11, 99]) expect(await read(r)).toEqual({ available: false });
  db.appendTaskTranscript({ taskId: id, round: 3, role: "assistant", content: "unbound reply", status: "completed" });
  expect(await read(3)).not.toHaveProperty("text");
  expect(await read(3, 1)).toEqual({ available: false });
  db.db.prepare("UPDATE tasks SET archived_at=123 WHERE id=?").run(id);
  expect(await read(3)).toEqual({ available: false });
  db.db.prepare("UPDATE tasks SET archived_at=NULL, group_id='different' WHERE id=?").run(id);
  expect(await read(3)).toEqual({ available: false });
  db.db.prepare("UPDATE tasks SET group_id=NULL WHERE id=?").run(id);
  attempts.beginAttempt(id, 11);
  expect(await read(3)).toEqual({ available: false });
  signal.abort();
  await expect(read(3)).rejects.toThrow();
});

it("carries only bounded current-generation references over short follow-ups, never authority or command text", async () => {
  const id = "local-chain", owner = "desktop-owner";
  const execution = (rawPrompt: string) => ({ prompt: "INJECTED", rawPrompt, attachmentIds: [] });
  db.createTask({ id, prompt: "private", workspacePath: home, status: "running", execution: execution("初始目标") });
  let attemptId = attempts.beginAttempt(id, 1, undefined, owner);
  const advance = (from: number, prompt: string, as = owner) => {
    db.queueTaskFollowUp(id, from, execution(prompt));
    db.updateTaskStatus(id, "running");
    return attempts.beginAttempt(id, from + 1, undefined, as);
  };
  attempts.settleAttempt(db.getTask(id)!, { status: "completed", attemptId,
    checks: [{ key: "hidden", runner: "INTERNAL_COMMAND", status: "passed", exitCode: 0 }] });
  attemptId = advance(1, "切换目标");
  const replaced = attemptId;
  db.createApproval({ id: "replaced", taskId: id, attemptId, actionType: "fs.writeFile", summary: "PRIVATE", payload: {} });
  db.resolveApproval("replaced", false);
  attemptId = attempts.beginAttempt(id, 2, undefined, owner);
  expect(checkpoints.recordPossibleChanges(id, replaced)).toBe(false);
  expect(checkpoints.recordPossibleChanges(id, attemptId)).toBe(true);
  checkpoints.recordNodeProgress(id, attemptId, [{ status: "running" }]);
  db.createApproval({ id: "lost", taskId: id, attemptId, actionType: "fs.writeFile",
    summary: "PRIVATE", payload: { content: "RAW_APPROVAL_PAYLOAD" } });
  const { recoverInterruptedTaskEvents } = await import("./startup-recovery.js");
  recoverInterruptedTaskEvents();
  for (let round = 3; round <= 15; round++) {
    attemptId = advance(round - 1, "继续");
    const text = checkpoints.resumeContext(id, round, { owner, attemptId })!;
    expect(text).toContain("第 1 轮当时检查通过 1/1");
    expect(text).toContain("过期1");
    expect(text).toContain("未结目标参见第 2 轮");
    expect(text).toContain("副作用");
    expect(text).not.toMatch(/拒绝|PRIVATE|RAW_|INTERNAL_|INJECTED|desktop-owner|切换目标/);
    expect(text.length).toBeLessThan(300);
    expect(checkpoints.resumeContext(id, round, { owner: "another", attemptId })).toBeUndefined();
    expect(checkpoints.resumeContext(id, round, { owner, attemptId: replaced })).toBeUndefined();
    expect(checkpoints.resumeContext(id, round)).toBeUndefined();
    attempts.settleAttempt(db.getTask(id)!, { status: "failed", attemptId });
  }
  db.rewindTask(id, 2, 0, execution("重写"));
  db.updateTaskStatus(id, "running");
  attemptId = attempts.beginAttempt(id, 2, undefined, owner);
  expect(checkpoints.resumeContext(id, 2, { owner, attemptId })).not.toMatch(/过期|副作用|未结目标/);
  attempts.settleAttempt(db.getTask(id)!, { status: "failed", attemptId });
  attemptId = advance(2, "继续", "another");
  expect(checkpoints.resumeContext(id, 3, { owner: "another", attemptId })).toBeUndefined();
});

it("ties file receipts to an approved, live host invocation, never an approval or a later attempt alone", () => {
  const id = "file-receipt";
  const attemptId = create(id);
  const record = (approvalId: string, actionType = "fs.writeFile") => {
    db.createApproval({ id: approvalId, taskId: id, attemptId, actionType,
      summary: "private path", payload: { filePath: "private.txt", unifiedDiff: "secret" } });
  };
  expect(checkpoints.recordPossibleChanges(id, attemptId)).toBe(true);
  record("write-1");
  expect(checkpoints.recordFileWrite(id, attemptId, "write-1")).toBe(false);
  db.resolveApproval("write-1", true);
  expect(checkpoints.readCheckpoint(id)).not.toHaveProperty("appliedFileWrites");
  expect(checkpoints.recordFileWrite(id, attemptId, "write-1")).toBe(true);
  expect(checkpoints.recordFileWrite(id, attemptId, "write-1")).toBe(false);
  record("cmd", "pty.execCommand");
  db.resolveApproval("cmd", true);
  expect(checkpoints.recordFileWrite(id, attemptId, "cmd")).toBe(false);
  record("write-2");
  db.resolveApproval("write-2", true);
  const point = checkpoints.readCheckpoint(id);
  expect(point).toMatchObject({ appliedFileWrites: 1, possibleChanges: true, totalChecks: 0, completed: 0 });
  expect(checkpoints.receiptSummary(point)).toContain("文件工具已写入 1 次");
  expect(JSON.stringify(point)).not.toMatch(/private|secret|write-1/);
  const next = attempts.beginAttempt(id, 1);
  expect(checkpoints.recordFileWrite(id, attemptId, "write-2")).toBe(false);
  expect(checkpoints.recordFileWrite(id, next, "write-2")).toBe(false);
  expect(checkpoints.readCheckpoint(id)).not.toHaveProperty("appliedFileWrites");
});

it("prefers the actual delivery over the starting Git revision and never claims a clean worktree", async () => {
  const { gitResumeNotice, sampleTaskGit } = await import("./task-git-checkpoint.js");
  const head = "1".repeat(40), start = "2".repeat(40);
  expect(gitResumeNotice(head, start, { head, index: "changed" })).toMatch(/上轮交付提交一致.*有差异.*未核对工作区/);
  expect(gitResumeNotice(start, head, { head })).toMatch(/上轮交付提交不同.*暂存区未核对/);
  expect(gitResumeNotice(head)).toBe("当前 Git 版本未核对。");
  expect(gitResumeNotice("invalid revision", start, { head })).toBe("");
  // This directory is nested inside the checkout. It is not itself a Git root.
  expect(await sampleTaskGit(path.resolve("src"), true, new AbortController().signal)).toBeUndefined();
  expect(await sampleTaskGit(path.resolve("../.."), true, AbortSignal.abort())).toBeUndefined();
});

it("keeps the originating DAG failure on the terminal receipt", () => {
  const id = "dag-failure";
  const attemptId = create(id);
  const failure = { nodeId: "check", stage: "retest" as const, summary: "未取得通过验证的凭据" };
  const result = attempts.settleAttempt(db.getTask(id)!, { status: "failed", attemptId, failure, error: failure.summary });
  expect(result?.pending.find(item => item.event.type === "task.finished")?.event).toMatchObject({ status: "failed", failure });
});
