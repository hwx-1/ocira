import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import { migrateGroupDeliveryVersion } from "../db/schema/group-plan-history.js";
import { daemonDb as db } from "../db/sqlite.js";
import { beginAttempt, prepareRecovery, settleAttempt } from "./task-settlement.js";
import { deliverySnapshot, verifiedHistory } from "../sandbox/worktree-transaction.js";
import { failureStreak, type StepFailureRecord } from "./delivery-diagnostic.js";
import { resolveReview } from "../group-plan/review.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-suite-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));


function fixture(kind: "edit" | "verify" | "analysis" = "edit") {
  const checkout = fs.mkdtempSync(path.join(root, "delivery-"));
  const id = path.basename(checkout);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "fixture");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@invalid");
  const write = (value: string) => fs.writeFileSync(path.join(checkout, "result"), value);
  write("initial");
  git("add", "result");
  git("commit", "-qm", "initial");
  const base = git("rev-parse", "HEAD");
  const threadId = defaultGroupThreadId(id);
  db.createGroup({ id, name: id, projectPath: checkout, isolation: "worktree" });
  const input = db.appendGroupMessage({ groupId: id, threadId, sender: "user", taskId: null, kind: "text", content: "test", botId: null });
  const { plan } = db.publishGroupPlan(id, input.id, "lead", [{ key: "test", kind, botId: "dev", title: "test", instruction: "test", dependencies: [] }], threadId);
  const row = db.groupPlanSteps(plan)[0]!;
  db.createTask({ id, prompt: "test", groupId: id, botId: "dev", workspacePath: checkout, worktreePath: checkout,
    isolation: "worktree", branchName: "fixture", baseRef: base, worktreeState: "active" });
  db.bindGroupStep({ id: row.id, threadId, sourceId: plan.sourceId, version: plan.version }, id, "dev", id);
  db.updateTaskStatus(id, "running");
  const task = db.getTask(id)!;
  const attemptId = beginAttempt(id, task.round);
  const finish = () => settleAttempt(task, { attemptId, status: "completed", commit: true, transcript: { content: "result" } });
  const valid = () => db.validGroupDelivery(db.getGroupBoardTask(row.id)!);
  return { id, plan, row, git, base, task, checkout, write, finish, valid, proof: () => db.groupStepReceipt(id) };
}

it("delivers a new edit and reuses only its bound reachable history", () => {
  const f = fixture();
  f.write("new");
  expect(f.finish()?.status).toBe("completed");
  expect(f.valid()).toBe(true);
  const snap = deliverySnapshot(f.checkout, f.base);
  expect(verifiedHistory(f.checkout, "fixture", f.base, snap.headSha, snap.treeSha, snap.baseTree, ["wrong"], true)).toBe(false);
  db.db.prepare("UPDATE tasks SET base_ref=? WHERE id=?").run(snap.headSha, f.id);
  expect(f.valid()).toBe(false);
});

it("pins a pre-upgrade commit once without relaxing the checks on a new attempt", () => {
  const old = fixture();
  old.write("before upgrade");
  expect(old.finish()?.status).toBe("completed");
  const withoutSnapshot = (id: string) => db.db.prepare(`UPDATE task_attempts
    SET operation_id=NULL,receipt_json=json_remove(receipt_json,'$.baseRef','$.baseTree') WHERE task_id=?`).run(id);
  withoutSnapshot(old.id);
  expect(old.valid()).toBe(false);
  db.db.exec("ALTER TABLE task_attempts DROP COLUMN legacy_group_base");
  migrateGroupDeliveryVersion(db.db);
  expect(old.valid()).toBe(true);
  const next = fixture();
  next.write("after upgrade");
  expect(next.finish()?.status).toBe("completed");
  withoutSnapshot(next.id);
  migrateGroupDeliveryVersion(db.db);
  expect(next.valid()).toBe(false);
  db.db.prepare("UPDATE tasks SET base_ref=? WHERE id=?").run(old.git("rev-parse", "HEAD"), old.id);
  expect(old.valid()).toBe(false);
});

it.each([false, true])("does not fabricate an edit from zero changes or a prior HEAD (%s)", prior => {
  const f = fixture();
  if (prior) { f.write("previous"); f.git("commit", "-qam", "previous"); }
  const head = f.git("rev-parse", "HEAD");
  expect(f.finish()?.status).toBe("failed");
  expect(f.proof()?.diagnostic?.git).toMatchObject({ headSha: head, baseRef: f.base, worktreePath: f.checkout, changedFiles: Number(prior) });
  expect(f.git("rev-parse", "HEAD")).toBe(head);
});

it.each(["verify", "analysis"] as const)("accepts clean %s without a new commit", kind => {
  const f = fixture(kind);
  expect(f.finish()?.status).toBe("completed");
  expect(f.valid()).toBe(true);
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
});

it.each(["branch", "index", "lock", "readonly"])('preserves uncommitted drafts on %s failure', mode => {
  const f = fixture(mode === "readonly" ? "verify" : "edit");
  if (mode === "branch") f.git("switch", "-qc", "wrong");
  if (mode === "index") { f.write("staged"); f.git("add", "result"); }
  if (mode === "lock") fs.writeFileSync(path.join(f.checkout, ".git/refs/heads/fixture.lock"), "locked");
  f.write("draft");
  expect(f.finish()?.status).toBe("failed");
  expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  expect(fs.readFileSync(path.join(f.checkout, "result"), "utf8")).toBe("draft");
  if (mode === "index") expect(f.git("show", ":result")).toBe("staged");
  if (mode === "lock") expect(f.proof()?.diagnostic?.git).toMatchObject({ stage: "commit", code: "GIT_LOCKED" });
  if (mode === "branch") expect(f.proof()?.diagnostic?.git).toMatchObject({ actualBranch: "wrong", code: "BRANCH_MISMATCH" });
});

it("interrupts once without staging or replacing a draft", () => {
  const f = fixture();
  f.write("draft");
  const recover = prepareRecovery(f.task)!;
  expect(recover()?.status).toBe("interrupted");
  expect(recover()).toBeUndefined();
  expect(f.git("diff", "--cached")).toBe("");
  expect(f.git("diff")).toContain("draft");
});

it("counts only consecutive equal cause/tree/base and escalates before model retry", () => {
  const diagnostic = { cause: "commit_failed" as const, git: { baseRef: "base", treeSha: "tree" }, summary: "lock" };
  const entry: StepFailureRecord = { ...diagnostic, baseRef: "base", failedAt: 1, error: "lock", taskId: "id", attempt: 1 };
  expect(failureStreak([entry, { ...entry, git: { treeSha: "other" } }], diagnostic)).toBe(1);
  const failureCount = failureStreak([entry, entry], diagnostic);
  expect(resolveReview(undefined, 1, [{ id: "step", title: "edit", retryable: true, failureCount, repeatedCause: true }]).event)
    .toEqual({ type: "pause", reason: "invalid_delivery" });
});


it("pins a retry to the first baseline after the workspace advances", () => {
  const f = fixture();
  expect(f.finish()?.status).toBe("failed");
  const paused = db.transitionGroupPlan(f.plan, { type: "pause", reason: "execution_failed" }).plan;
  const resumed = db.transitionGroupPlan(paused, { type: "resume" }).plan;
  f.write("later");
  f.git("commit", "-qam", "later");
  const retry = f.id + "-retry";
  db.createTask({ id: retry, groupId: f.id, botId: "dev", prompt: "retry", workspacePath: f.checkout });
  db.bindGroupStep({ id: f.row.id, sourceId: resumed.sourceId, threadId: resumed.threadId, version: resumed.version }, f.id, "dev", retry);
  expect(db.groupDependencyCommits(retry)).toEqual([f.base]);
  expect(db.getGroupBoardTask(f.row.id)?.failureHistory?.[0]).toMatchObject({ attempt: 1, taskId: f.id, baseRef: f.base });
});
