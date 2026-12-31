import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { buildNoCommitDiagnostic, collectAttemptExecutionFacts, sanitizeWorkerNote } from "./delivery-diagnostic.js";

function createTestDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE tool_calls (id TEXT PRIMARY KEY, task_id TEXT, tool_name TEXT, created_at INTEGER, attempt_id TEXT);
    CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT);
    CREATE TABLE task_file_operations (id TEXT PRIMARY KEY, attempt_id TEXT, state TEXT);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, task_id TEXT, attempt_id TEXT, status TEXT, resolved_by TEXT);
  `);
  return db;
}

const baseTask = { id: "task_diag", baseRef: "a".repeat(40), branchName: "myagent/worker_test" };

describe("delivery-diagnostic", () => {
  it("classifies governor circuit-breaker stops with full execution counts and worker note", () => {
    const db = createTestDb();
    db.prepare("INSERT INTO tool_calls VALUES ('t1','task_diag','fs.readFile',1,NULL),('t2','task_diag','fs.searchCode',2,'att_1')").run();
    db.prepare("INSERT INTO approvals VALUES ('a1','task_diag','att_1','rejected','policy:denied')").run();

    const { diagnostic, error } = buildNoCommitDiagnostic({
      sqlite: db,
      task: baseTask,
      attemptId: "att_1",
      executionStop: {
        reason: "stalled-no-action",
        nonMutatingSteps: 20,
        productiveDiscoverySteps: 11,
        stalledSteps: 9,
        shellStepsWithoutAction: 2,
        failedToolSteps: 1,
        rejectedToolSteps: 1,
        emptySearchSteps: 5,
        successfulWrites: 0,
        successfulDocuments: 0
      },
      workerTranscript: "FOUNDATION_STATUS: BLOCKED（已定位接入点，未改文件）"
    });

    expect(diagnostic.cause).toBe("governor_stopped");
    expect(diagnostic.execution).toMatchObject({
      toolCalls: 2,
      fileWritesApplied: 0,
      rejectedApprovals: 1,
      rejectedReason: "policy:denied",
      governorStopReason: "stalled-no-action",
      emptySearchSteps: 5
    });
    expect(diagnostic.workerNote).toContain("FOUNDATION_STATUS: BLOCKED");
    expect(error).toContain("未取得相对于任务基线的新提交");
    expect(error).toContain("执行熔断");
    db.close();
  });

  it("classifies step-limit exhaustion separately from governor stops", () => {
    const db = createTestDb();
    const { diagnostic } = buildNoCommitDiagnostic({
      sqlite: db,
      task: baseTask,
      attemptId: "att_2",
      executionStop: {
        reason: "step-limit",
        nonMutatingSteps: 48,
        productiveDiscoverySteps: 40,
        stalledSteps: 8,
        shellStepsWithoutAction: 0,
        failedToolSteps: 0,
        rejectedToolSteps: 0,
        emptySearchSteps: 0,
        successfulWrites: 0,
        successfulDocuments: 0
      }
    });
    expect(diagnostic.cause).toBe("step_limit");
    expect(diagnostic.summary).toContain("步数上限");
    db.close();
  });

  it("classifies denied approvals when no governor stop occurred", () => {
    const db = createTestDb();
    db.prepare("INSERT INTO approvals VALUES ('a1','task_diag','att_3','rejected','policy:denied'),('a2','task_diag','att_3','rejected','policy:denied')").run();

    const { diagnostic } = buildNoCommitDiagnostic({
      sqlite: db,
      task: baseTask,
      attemptId: "att_3"
    });
    expect(diagnostic.cause).toBe("approvals_denied");
    expect(diagnostic.execution?.rejectedApprovals).toBe(2);
    expect(diagnostic.summary).toContain("2 次操作审批被拒绝");
    db.close();
  });

  it("distinguishes writes_not_committed vs worktree_dirty vs no_write_attempted", () => {
    const db = createTestDb();
    db.prepare("INSERT INTO tool_calls VALUES ('t1','task_diag','fs.readFile',1,NULL)").run();

    const cleanNoWrite = buildNoCommitDiagnostic({ sqlite: db, task: baseTask, attemptId: "att_clean" });
    expect(cleanNoWrite.diagnostic.cause).toBe("no_write_attempted");
    expect(cleanNoWrite.diagnostic.summary).toContain("1 次查询/只读工具");

    const ignoredWrite = buildNoCommitDiagnostic({
      sqlite: db,
      task: baseTask,
      attemptId: "att_ignored",
      files: { applied: 2, missing: 0, required: 0, outcome: "satisfied", dirty: false }
    });
    expect(ignoredWrite.diagnostic.cause).toBe("writes_not_committed");
    expect(ignoredWrite.error).toContain("虽有本地文件写入记录");

    const dirtyWrite = buildNoCommitDiagnostic({
      sqlite: db,
      task: baseTask,
      attemptId: "att_dirty",
      files: { applied: 1, missing: 0, required: 0, outcome: "satisfied", dirty: true }
    });
    expect(dirtyWrite.diagnostic.cause).toBe("worktree_dirty");
    expect(dirtyWrite.diagnostic.git?.dirty).toBe(true);
    db.close();
  });

  it("bounds long worker notes cleanly preserving head and tail clues", () => {
    const long = `HEAD_MARKER_${"a".repeat(900)}_MID_${"b".repeat(900)}_TAIL_MARKER`;
    const note = sanitizeWorkerNote(long);
    expect(note).toBeDefined();
    expect(note!.length).toBeLessThanOrEqual(1200);
    expect(note).toContain("HEAD_MARKER");
    expect(note).toContain("TAIL_MARKER");
  });
});

it("keeps a previous attempt's tools and unbound approvals out of the retry", () => {
  const db = createTestDb();
  db.exec(`
    INSERT INTO task_attempts VALUES ('old','task_diag'),('new','task_diag');
    INSERT INTO tool_calls VALUES ('1','task_diag','pty.execCommand',1,'old'),('2','task_diag','fs.readFile',2,NULL),
      ('3','task_diag','fs.readFiles',3,'new');
    INSERT INTO approvals VALUES ('a','task_diag','old','rejected','user'),('b','task_diag',NULL,'rejected','legacy');
  `);
  expect(collectAttemptExecutionFacts(db, 'task_diag', 'new')).toEqual({toolCalls:1, fileWritesApplied:0, rejectedApprovals:0});
  db.close();
});
