import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";

/** 审批中心的一次性决策与拒绝反馈续跑上下文（不启动 HTTP/WS）。 */
test("approval resolves once and rejection feedback reaches next round context", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-approval-feedback-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "approval.db");
  const { DaemonControlHub } = await import("./ws-server.js");
  const { daemonDb } = await import("../db/sqlite.js");
  const { engineSettings } = await import("../system/settings.js");

  const taskId = "task_approval_test";
  daemonDb.createTask({ id: taskId, prompt: "原始需求", workspacePath: home, status: "running" });

  const pendingApprovals = new Map<string, unknown>();
  const broadcasts: Array<Record<string, unknown>> = [];
  const fake = {
    pendingApprovals,
    activeTasks: new Map(),
    broadcast: (event: Record<string, unknown>, seq?: number) => {
      assert.equal(typeof seq, "number");
      broadcasts.push({ ...event, seq });
    },
    hasOnlineClients: () => true
  };
  const requestApproval = (DaemonControlHub.prototype as unknown as {
    requestApproval: (this: unknown, params: Record<string, unknown>) => Promise<{ approved: boolean; feedback?: string }>;
  }).requestApproval;
  const resolveApproval = (DaemonControlHub.prototype as unknown as {
    resolveApproval: (this: unknown, id: string, approved: boolean, by?: string, content?: string, feedback?: string) => boolean;
  }).resolveApproval;

  const decisionPromise = requestApproval.call(fake, {
    approvalId: "plan_approval_test",
    taskId,
    riskLevel: "high",
    actionType: "plan.review",
    summary: "测试计划",
    payload: { plan: { goalSummary: "g", nodes: [] }, round: 1 }
  });
  assert.equal(pendingApprovals.size, 1);
  assert.equal(resolveApproval.call(fake, "plan_approval_test", false, "client", undefined, "先补测试"), true);
  assert.equal(resolveApproval.call(fake, "plan_approval_test", true, "client"), false);
  const decision = await decisionPromise;
  assert.equal(decision.approved, false);
  assert.equal(decision.feedback, "先补测试");

  const resolved = broadcasts.filter((event) => event.type === "approval.resolved");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].feedback, "先补测试");

  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "by-risk" } });
  const stillAsks = requestApproval.call(fake, {
    approvalId: "full_access_policy", taskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "需要审批的命令", payload: { command: "pnpm test" }
  });
  assert.equal(pendingApprovals.has("full_access_policy"), true);
  assert.equal(resolveApproval.call(fake, "full_access_policy", false), true);
  assert.equal((await stillAsks).approved, false);

  engineSettings.update({ sandbox: { mode: "read-only" }, approval: { policy: "never" } });
  const denied = await requestApproval.call(fake, {
    approvalId: "readonly_policy", taskId, actionType: "fs.writeFile", riskLevel: "medium",
    summary: "当前档位不允许写入", payload: { filePath: "example.txt", policyPath: "example.txt" }
  });
  assert.equal(denied.approved, false);
  assert.match(denied.feedback ?? "", /只读/);
  assert.equal(pendingApprovals.has("readonly_policy"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "readonly_policy" && e.type === "approval.required"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "readonly_policy" && e.type === "approval.resolved" && e.approved === false), true);
  assert.equal(daemonDb.getApproval("readonly_policy")?.status, "rejected");

  daemonDb.appendTaskEvent(taskId, { type: "task.follow_up", prompt: "本轮新指令", round: 2 });
  const build = (DaemonControlHub.prototype as unknown as {
    buildFollowUpContext: (this: unknown, task: unknown, prompt: string, round: number) => { prompt: string };
  }).buildFollowUpContext;
  const { prompt } = build.call({}, daemonDb.getTask(taskId), "本轮新指令", 2);
  assert.match(prompt, /原始需求/);
  assert.match(prompt, /先补测试/);
  assert.match(prompt, /本轮新指令/);
});
