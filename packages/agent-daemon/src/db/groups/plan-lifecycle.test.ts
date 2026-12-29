import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import { continuation, StaleGroupPlan, type PlannedWork } from "../../group-plan/state.js";
import { DaemonDatabase } from "../sqlite.js";

const team = "test";
const main = defaultGroupThreadId(team);
const child = "other";
const step: PlannedWork = { key: "edit", kind: "edit", botId: "dev", title: "调整布局",
  instruction: "固定操作区位置", dependencies: [] };
let root: string;
let db: DaemonDatabase;
let file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-plan-test-"));
  file = path.join(root, "test.db");
  db = new DaemonDatabase(file);
  db.createGroup({ id: team, name: "测试", projectPath: root, isolation: "worktree" });
  db.createGroupThread({ id: child, groupId: team });
});
afterEach(() => {
  if (db.db.open) db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function post(threadId: string, sender: "user" | "system" | "bot", content: string,
  meta?: Record<string, unknown>, botId: string | null = null) {
  return db.appendGroupMessage({ groupId: team, threadId, sender, content, meta, taskId: null, kind: "text", botId });
}
function publish(threadId = main) {
  const input = post(threadId, "user", "实现布局");
  return db.publishGroupPlan(team, input.id, "lead", [step], threadId, { notice: () => ({ content: "发布" }) }).plan;
}

it("commits status, board and notice together and rejects stale ABA callbacks after a resume", () => {
  const original = publish();
  const pause = db.transitionGroupPlan(original, { type: "pause", reason: "manual" }, { content: "暂停" });
  const resume = db.transitionGroupPlan(pause.plan, { type: "resume" }, { content: "继续" });
  expect(resume.plan).toMatchObject({ state: "executing", version: original.version + 2, lastMessageId: resume.message!.id });
  expect(resume.message?.meta?.planSnapshot).toMatchObject({ state: "executing", version: 3, sourceId: original.sourceId });
  expect(() => db.transitionGroupPlan(original, { type: "cancel" })).toThrow(StaleGroupPlan);
  expect(() => db.transitionGroupPlan({ ...resume.plan, threadId: child }, { type: "cancel" })).toThrow(StaleGroupPlan);
  expect(() => db.transitionGroupPlan({ ...resume.plan, coordinatorId: "new" }, { type: "cancel" })).toThrow(StaleGroupPlan);

  // Fail the last write, after step cancellation and version change.
  db.db.exec("CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON group_messages WHEN NEW.sender='system' " +
    "BEGIN SELECT RAISE(ABORT,'notice failure'); END");
  expect(() => db.transitionGroupPlan(resume.plan, { type: "cancel" }, { content: "取消" })).toThrow("notice failure");
  expect(db.currentGroupPlan(team)).toEqual(resume.plan);
  expect(db.groupPlanSteps(resume.plan)).toMatchObject([{ status: "queued" }]);
  expect(db.getGroupMessages(team).at(-1)?.id).toBe(resume.message!.id);
});

it("never replaces an adjacent thread's plan or leaves a partial graph when publishing fails", () => {
  const mainPlan = db.transitionGroupPlan(publish(), { type: "pause", reason: "restart" }).plan;
  const other = db.transitionGroupPlan(publish(child), { type: "pause", reason: "manual" }).plan;
  const next = post(main, "user", "开始新目标");
  expect(() => db.publishGroupPlan(team, next.id, "lead", [step], main, { replace: other })).toThrow(StaleGroupPlan);
  expect(() => db.publishGroupPlan(team, next.id, "lead", [step], child, { replace: other })).toThrow(/同一对话/);
  expect(() => db.publishGroupPlan(team, next.id, "lead", [{ ...step, dependencies: [step.key] }], main,
    { replace: mainPlan })).toThrow(/循环/);
  expect(db.currentGroupPlan(team, main)).toEqual(mainPlan);
  expect(db.currentGroupPlan(team, child)).toEqual(other);
  expect(db.groupPlanSteps(mainPlan)[0]?.status).toBe("queued");
  expect(db.getGroupPlanBySource(team, next.id)).toBeUndefined();
  const replacement = db.publishGroupPlan(team, next.id, "lead", [step], main, { replace: mainPlan });
  expect(replacement.changed.map(row => row.status)).toEqual(["cancelled", "queued"]);
  expect(db.currentGroupPlan(team, child)).toEqual(other);
});

it("rechecks delivery evidence before review, acceptance and any subsequent revision", () => {
  const plan = publish();
  const row = db.groupPlanSteps(plan)[0]!;
  db.db.prepare("UPDATE group_board_tasks SET status='completed',output='looks done' WHERE id=?").run(row.id);
  expect(() => db.transitionGroupPlan(plan, { type: "begin_review" })).toThrow(StaleGroupPlan);
  db.db.prepare("UPDATE group_plans SET state='reviewing', review_count=1").run();
  const reviewing = db.currentGroupPlan(team)!;
  expect(() => db.transitionGroupPlan(reviewing, { type: "accept", review: { round: 1, verdict: "PASS", body: "" } }))
    .toThrow(/缺少已核验/);
  db.db.prepare("UPDATE group_plans SET state='paused',pause_reason='blocked',review_json=?").run(
    JSON.stringify({ round: 1, verdict: "BLOCKED", body: "", directive: { action: "plan" } }));
  expect(() => db.transitionGroupPlan(db.currentGroupPlan(team)!, { type: "revise", steps: [step] })).toThrow(/缺少已核验/);
  db.db.prepare("UPDATE group_plans SET review_json='bad-json'").run();
  const invalid = db.currentGroupPlan(team)!;
  expect(continuation(invalid)).toBe("inspect");
  expect(() => db.transitionGroupPlan(invalid, { type: "resume" })).toThrow(StaleGroupPlan);
  expect(db.groupPlanSteps(plan)).toHaveLength(1);
});

it("upgrades legacy plans once, binding only the lead's linked verdict and surviving loss of the chat window", () => {
  const start = (threadId: string, reviewer: string) => {
    const plan = publish(threadId);
    const sourceMessageId = plan.sourceId;
    const review = post(threadId, "system", "reviewing", { sourceMessageId, planState: "reviewing" });
    const answer = post(threadId, "bot", "需要消除工具区回弹并完成复测。\nREVIEW: BLOCKED", { replyToId: review.id }, reviewer);
    post(threadId, "bot", "无关发言。\nREVIEW: PASS", { replyToId: sourceMessageId }, "lead");
    const notice = post(threadId, "system", "任意语言的状态文字", { sourceMessageId, planState: "paused" });
    return { plan, answer, notice };
  };
  const { plan, answer, notice } = start(main, "lead");
  start(child, "someone-else");
  db.db.exec("UPDATE group_plans SET state='paused',review_count=1; UPDATE group_board_tasks SET status='completed'");
  for (const field of ["version", "pause_reason", "review_json", "last_message_id"]) {
    db.db.exec("ALTER TABLE group_plans DROP COLUMN " + field);
  }
  db.close();
  db = new DaemonDatabase(file);
  const upgraded = db.currentGroupPlan(team)!;
  expect(upgraded).toMatchObject({ version: 1, sourceId: plan.sourceId, lastMessageId: notice.id, pauseReason: "blocked",
    lastReview: { round: 1, messageId: answer.id, verdict: "BLOCKED", directive: { action: "work" } } });
  expect(continuation(upgraded)).toBe("repair");
  expect(db.currentGroupPlan(team, child)?.lastReview).toBeUndefined();
  db.db.exec("DELETE FROM group_messages WHERE sender<>'user'");
  db.close();
  db = new DaemonDatabase(file);
  expect(db.currentGroupPlan(team)).toEqual(upgraded);
  expect(db.db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
});

it("preserves only the originally bound v1 verification commit across upgrades and applies v2 to later attempts", () => {
  const input = post(main, "user", "验证布局");
  const plan = db.publishGroupPlan(team, input.id, "lead", [{ ...step, key: "qa", kind: "verify", botId: "qa" }], main).plan;
  const row = db.groupPlanSteps(plan)[0]!;
  const taskId = "test-qa";
  db.createTask({ id: taskId, prompt: "验证", workspacePath: root, baseRef: "a".repeat(40), groupId: team, botId: "qa" });
  db.bindGroupStep({ id: row.id, sourceId: plan.sourceId, threadId: main, version: plan.version }, team, "qa", taskId);
  db.updateTaskStatus(taskId, "completed");
  db.finishGroupBoardTask(row.id, "completed", "验证时也调整了样式");
  const record = (attemptId: string, round: number, sha: string) => {
    const commitSha = sha.repeat(40);
    const event = (value: object) => db.db.prepare("INSERT INTO task_events(task_id,event_json,created_at) VALUES (?,?,?)")
      .run(taskId, JSON.stringify(value), Date.now()).lastInsertRowid;
    event({ type: "worktree.committed", attemptId, commitSha, changedFiles: 2 });
    const seq = event({ type: "task.finished", attemptId });
    const receipt = { status: "completed", evidence: "executor", delivery: "task_branch", commitSha };
    db.db.prepare(`INSERT INTO task_attempts(id,task_id,round,status,receipt_seq,receipt_json,updated_at)
      VALUES (?,?,?,'completed',?,?,?)`).run(attemptId, taskId, round, seq, JSON.stringify(receipt), Date.now());
  };
  const bind = (id: string) => db.db.prepare("UPDATE group_board_tasks SET delivery_attempt_id=? WHERE task_id=?").run(id, taskId);
  const reopen = () => {
    db.close();
    db = new DaemonDatabase(file);
  };
  const valid = () => db.validGroupDelivery(db.getGroupBoardTask(row.id)!);
  record("bound", 1, "b");
  record("unrelated", 2, "c");
  bind("bound");
  expect(valid()).toBe(false);
  db.db.exec("ALTER TABLE task_attempts DROP COLUMN group_delivery_version");
  reopen();
  expect(db.groupStepReceipt(taskId)?.groupDeliveryVersion).toBe(1);
  expect(valid()).toBe(true);
  bind("unrelated");
  expect(valid()).toBe(false);
  record("new", 3, "d");
  bind("new");
  reopen();
  expect(db.groupStepReceipt(taskId)?.groupDeliveryVersion).toBe(2);
  expect(valid()).toBe(false);
  bind("bound");
  expect(valid()).toBe(true);
  db.db.prepare("UPDATE task_attempts SET receipt_seq=NULL WHERE id='bound'").run();
  expect(valid()).toBe(false);
});
