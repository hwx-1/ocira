import { afterAll, expect, it } from "vitest";
import { daemonDb as db } from "../db/sqlite.js";
import { beginAttempt, settleAttempt } from "./task-settlement.js";
import { recordWorkflow, priorWorkflow } from "./workflow-checkpoint.js";
import { readCheckpoint } from "./task-checkpoint.js";
import { CONTINUE_WORKFLOW, workflowSnapshot } from "../orchestrator/workflow/resume.js";
import type { RuntimeDagNode } from "../orchestrator/workflow/contracts.js";

const owner = "local-owner";
const round = (rawPrompt: string) => ({ rawPrompt, prompt: rawPrompt, desktopOwner: owner,
  attachmentIds: [], autoWorkflow: true });
afterAll(() => db.db.close());

function fixture(id: string, next = CONTINUE_WORKFLOW, prompt = "核对环境，执行操作再交付报告") {
  const execution = round(prompt);
  db.createTask({ id, prompt: execution.prompt, workspacePath: process.cwd(), status: "running", execution });
  const active = { owner, attemptId: beginAttempt(id, 1, undefined, owner) };
  const nodes: RuntimeDagNode[] = ["write", "verify", "report"].map((name, i) => {
    const plan = { id: name, expertId: "general-assistant", title: name, instruction: "private instruction " + i,
      dependsOn: i === 0 ? [] : i === 1 ? ["write"] : ["write", "verify"], isVerificationStep: i === 1 };
    const status = i ? "failed" : "completed";
    db.upsertDagNode({ id: id + ":" + name, taskId: id, expertId: plan.expertId,
      status, inputPayload: JSON.stringify(plan), outputPayload: i ? "internal failure" : "第一步的交付" });
    return { ...plan, retryCount: 0, status, skipped: i === 2 };
  });
  recordWorkflow(id, 1, active, workflowSnapshot(nodes)!);
  const receipt = settleAttempt(db.getTask(id)!, { status: "failed", attemptId: active.attemptId,
    transcript: { content: "错误成功声明", failureReport: "验证失败，已保留当前结果", publish: true } });
  expect(receipt?.finalAnswer).toBe("验证失败，已保留当前结果");
  expect(receipt?.pending.map(e => e.event.type)).toContain("task.final_answer");
  expect(receipt?.pending.at(-1)?.event.status).toBe("failed");
  expect(db.listTaskTranscript(id).at(-1)?.content).toBe("验证失败，已保留当前结果");
  db.queueTaskFollowUp(id, 1, round(next));
  db.updateTaskStatus(id, "running");
  return { owner, attemptId: beginAttempt(id, 2, undefined, owner) };
}

it("keeps only the pending subgraph, never exposes or reuses old proof as a new receipt", () => {
  const id = "check-graph";
  const active = fixture(id);
  const restored = priorWorkflow(id, 2, active)!;
  expect(restored.plan.nodes.map(n => [n.id, n.dependsOn])).toEqual([["verify", []], ["report", ["verify"]]]);
  expect(restored.context).toContain("第一步的交付");
  expect(restored.context).not.toMatch(/private instruction|internal failure/);
  expect(restored.originalRequest).toBe("核对环境，执行操作再交付报告");
  expect(readCheckpoint(id, 2)?.verified).toBe(0);
  expect(JSON.stringify(db.db.prepare("SELECT continuity FROM task_checkpoints WHERE task_id=?").all(id)))
    .not.toMatch(/private instruction|第一步的交付|internal failure/);
  expect(priorWorkflow(id, 2, { ...active, owner: "other" })).toBeUndefined();
  expect(priorWorkflow(id, 2, { ...active, attemptId: "stale" })).toBeUndefined();
  db.db.prepare("UPDATE dag_nodes SET input_payload=replace(input_payload, 'private', 'tampered') WHERE task_id=?").run(id);
  expect(priorWorkflow(id, 2, active)).toBeUndefined();
});

it("keeps legacy terminal transcripts diagnostic when continuing a failed task without an index", () => {
  const legacy = (id: string, prompt: string) => {
    const active = fixture(id, "继续", prompt);
    db.db.prepare("UPDATE task_checkpoints SET continuity=json_remove(continuity, '$.workflow') WHERE task_id=? AND round=1").run(id);
    return active;
  };
  const id = "legacy-log";
  const active = legacy(id, "➜  app git:(main) tool install\nHTTP 401 Unauthorized\n➜  app git:(main)");
  const restored = priorWorkflow(id, 2, active)!;
  expect(restored.reportOnly).toBe(true);
  expect(restored.plan.nodes.map(n => n.id)).toEqual(["summary_only"]);
  expect(restored.context).not.toMatch(/private instruction|tool install/);
  expect(priorWorkflow(id, 2, { ...active, owner: "other" })).toBeUndefined();
  expect(priorWorkflow("legacy-action", 2, legacy("legacy-action", "执行 tool install"))).toBeUndefined();
});

it("does not revive a graph on a new goal, an edited round, a changed workspace or owner", () => {
  const other = fixture("other-goal", "改为总结，不再执行");
  expect(priorWorkflow("other-goal", 2, other)).toBeUndefined();
  const active = fixture("switch-root", "继续");
  expect(priorWorkflow("switch-root", 2, active)).toBeTruthy();
  db.db.prepare("UPDATE tasks SET workspace_path='other' WHERE id=?").run("switch-root");
  expect(priorWorkflow("switch-root", 2, active)).toBeUndefined();
  const edited = fixture("edited");
  settleAttempt(db.getTask("edited")!, { status: "failed", attemptId: edited.attemptId });
  db.rewindTask("edited", 1, 0, round("改写历史"));
  expect(priorWorkflow("edited", 2, edited)).toBeUndefined();
});

it("keeps earlier handoffs across repeated failures without replaying the completed writer", () => {
  const id = "retry-twice";
  let active = fixture(id);
  for (const roundNo of [2, 3]) {
    const recovery = priorWorkflow(id, roundNo, active)!;
    const nodes = recovery.plan.nodes.map((node, i): RuntimeDagNode => {
      const prefix = "r" + roundNo + "_";
      const plan = { ...node, id: prefix + node.id, dependsOn: node.dependsOn.map(dep => prefix + dep) };
      db.upsertDagNode({ id: id + ":" + plan.id, taskId: id, expertId: plan.expertId,
        status: "failed", inputPayload: JSON.stringify(plan) });
      return { ...plan, status: "failed", skipped: i > 0, retryCount: 0 };
    });
    recordWorkflow(id, roundNo, active, workflowSnapshot(nodes, roundNo - 1)!);
    settleAttempt(db.getTask(id)!, { status: "failed", attemptId: active.attemptId });
    db.queueTaskFollowUp(id, roundNo, round("继续"));
    db.updateTaskStatus(id, "running");
    active = { owner, attemptId: beginAttempt(id, roundNo + 1, undefined, owner) };
  }
  const last = priorWorkflow(id, 4, active)!;
  expect(last.plan.nodes.map(n => n.id)).toEqual(["verify", "report"]);
  expect(last.context).toContain("第一步的交付");
  expect(last.originalRequest).toBe("核对环境，执行操作再交付报告");
  db.db.prepare("UPDATE dag_nodes SET output_payload='changed' WHERE id=?").run(id + ":write");
  expect(priorWorkflow(id, 4, active)).toBeUndefined();
});

it("never publishes a proposed success message if host checks fail after execution", () => {
  const id = "guard";
  db.createTask({ id, prompt: "任务", workspacePath: process.cwd(), status: "running", execution: round("任务") });
  const attemptId = beginAttempt(id, 1, undefined, owner);
  const receipt = settleAttempt(db.getTask(id)!, { status: "completed", attemptId,
    checks: [{ key: "test", runner: "vitest", status: "failed", exitCode: 1 }],
    transcript: { content: "已全部通过", publish: true } });
  expect(receipt?.status).toBe("failed");
  expect(receipt?.finalAnswer).toBeUndefined();
  expect(db.listTaskTranscript(id).at(-1)?.content).toBe("");
});
