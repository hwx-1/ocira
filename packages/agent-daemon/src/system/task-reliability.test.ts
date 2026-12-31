import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { compactInterventions, issueCode, taskReliability } from "./task-reliability.js";

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE task_attempts(task_id TEXT, receipt_seq INTEGER, receipt_json TEXT, status TEXT, updated_at INTEGER);
    CREATE TABLE task_events(seq INTEGER PRIMARY KEY, task_id TEXT, event_json TEXT);
  `);
});
afterEach(() => db.close());

it("distinguishes a changed checkout from a permission refusal", () => {
  expect(issueCode("只读分析或复测产生了文件改动，未作为交付。")).toBe("delivery");
  expect(issueCode("只读沙箱禁止修改文件")).toBe("permission");
});

it("separates lead review corrections from completed workers, including legacy pauses", () => {
  db.exec("CREATE TABLE group_messages(id INTEGER PRIMARY KEY, sender TEXT, meta TEXT)");
  const insert = db.prepare("INSERT INTO group_messages(sender,meta) VALUES(?,?)");
  const emit = (state: string, continuation?: string, result?: string, sender = "system") =>
    insert.run(sender, JSON.stringify({ planSnapshot: { state, continuation },
      reviewCorrection: result && { issue: "format", result }, private: "secret" }));
  emit("paused", "review");
  emit("paused", "retry");
  emit("paused", "review", "invalid");
  emit("paused", "repair", "BLOCKED");
  emit("completed", undefined, "PASS");
  emit("completed", undefined, "PASS", "bot");
  insert.run("system", "not json");
  const report = taskReliability(db);
  expect(report.total).toBe(0);
  expect(report.reviews).toEqual({ affected: 4, rechecked: 3, passed: 1, blocked: 1, invalid: 2 });
  expect(JSON.stringify(report)).not.toContain("secret");
  for (let i = 0; i < report.limit; i++) emit("executing");
  expect(taskReliability(db).reviews).toBeUndefined();
});

function append(seq: number, status: string, interventions?: unknown, error?: string) {
  db.prepare("INSERT INTO task_attempts VALUES(?,?,?,?,?)").run("task", seq, JSON.stringify({ interventions }), status, seq);
  db.prepare("INSERT INTO task_events VALUES(?,?,?)").run(seq, "task", JSON.stringify({ error }));
}

it.each([
  ["本轮存在未完成节点（2 个）。原因：报告验证失败，但未观察到对应的失败命令", "verification"],
  ["没有观察到通过的验证命令或符合要求的静态检查", "verification"],
  ["本步骤要求修改文件，但未取得相对于任务基线的新提交。已停止后续派发。", "delivery"],
  ["本步骤要求修改文件，但未取得相对于任务基线的新提交（共调用 43 次查询/只读工具，但未执行任何文件写入，工作区无改动）。已停止后续派发。", "delivery"],
  ["本步骤要求修改文件，但未取得相对于任务基线的新提交（执行期间有 1 次操作审批被拒绝，本地 0 次文件写入）。", "permission"],
  ["本轮存在未完成节点（2 个）：检查网络、配置认证。原因：命令执行失败（退出码 7）", "check"],
  ["后台命令尚未结束或缺少退出码", "background"],
  ["验证命令失败", "check"],
  ["目标服务拒绝认证或访问", "authorization"],
  ["终端命令未获执行授权", "permission"],
  ["执行环境中找不到命令（退出码 127）", "environment"]
])("classifies legacy evidence %s", (message, code) => expect(issueCode(message)).toBe(code));

it("counts a settled attempt once per category, even after several internal actions", () => {
  append(1, "completed", { actions: ["background", "verification", "verification"] });
  append(2, "failed", { actions: ["delivery", "delivery"], issue: "delivery" }, "private /path/secret");
  append(3, "waiting_input", { issue: "authorization" });
  append(4, "failed", undefined, "报告验证失败，未观察到失败命令 /path/secret");
  append(5, "cancelled");
  append(6, "interrupted");
  append(7, "running");
  append(8, "completed");
  const report = taskReliability(db);
  expect(report).toMatchObject({ total: 7, completed: 2, failed: 2, waiting: 1, cancelled: 1, interrupted: 1, retried: 2, recovered: 1 });
  expect(report.issues).toEqual(expect.arrayContaining([
    { code: "delivery", affected: 1, retried: 1, recovered: 0, failed: 1, waiting: 0 },
    { code: "verification", affected: 2, retried: 1, recovered: 1, failed: 1, waiting: 0 },
    { code: "background", affected: 1, retried: 1, recovered: 1, failed: 0, waiting: 0 },
    { code: "authorization", affected: 1, retried: 0, recovered: 0, failed: 0, waiting: 1 }
  ]));
  expect(JSON.stringify(report)).not.toContain("secret");
});

it("limits history, ignores corrupt metadata and does not cross task boundaries", () => {
  append(1, "failed", { issue: "delivery" });
  for (let i = 2; i < 500; i++) append(i, "completed");
  append(500, "failed", 42, "验证命令失败");
  append(501, "failed", { actions: ["secret"], issue: "secret" }, "验证命令失败");
  db.exec("UPDATE task_events SET task_id='other' WHERE seq=501");
  const report = taskReliability(db);
  expect(report).toMatchObject({ total: 500, completed: 498, failed: 2, retried: 0 });
  expect(report.issues.map(i => i.code)).toEqual(["check", "other"]);
  expect(compactInterventions("failed", { actions: ["verification", "verification"] }, "自动提交失败 /path/secret"))
    .toEqual({ actions: ["verification"], issue: "delivery" });
});
