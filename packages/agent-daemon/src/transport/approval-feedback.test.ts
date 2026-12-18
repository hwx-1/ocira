import { vi as fixtureMock } from "vitest";
fixtureMock.mock("../sandbox/codex-guardian-source.js", () => ({
  loadGuardianSource: async () => ({ policy: "fixture only", template: "{{ tenant_policy_config }} {{ extra_policy }}" })
}));
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";

/** 审批中心的一次性决策与拒绝反馈续跑上下文（不启动 HTTP/WS）。 */
test("approval resolves once and rejection feedback reaches next round context", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-approval-feedback-"));
  process.env.MYAGENT_HOME = home;
  process.env.DAEMON_DB_PATH = path.join(home, "approval.db");
  const { DaemonControlHub } = await import("./ws-server.js");
  const { daemonDb } = await import("../db/sqlite.js");
  const { engineSettings } = await import("../system/settings.js");

  const taskId = "task_approval_test";
  daemonDb.createTask({ id: taskId, prompt: "原始需求", workspacePath: home, status: "running",
    execution: { prompt: "原始需求", rawPrompt: "新建 docs/notes.md", attachmentIds: [],
      modelSelection: { endpointId: "official-fixture", source: "official" } } });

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
    requestApproval: (this: unknown, params: Record<string, unknown>, signal?: AbortSignal, origin?: "shell" | "file", confined?: boolean, bytes?: number, guardianTerminal?: boolean) => Promise<{ approved: boolean; feedback?: string }>;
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

  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });
  const local = { taskId, actionType: "pty.execCommand", riskLevel: "high", summary: "运行测试", payload: { command: "pnpm test" } };
  assert.equal((await requestApproval.call(fake, { ...local, approvalId: "local_preset" }, undefined, "shell")).approved, true);
  assert.equal(pendingApprovals.has("local_preset"), false);
  assert.deepEqual(daemonDb.db.prepare("SELECT resolved_by FROM approvals WHERE id = ?").get("local_preset"), { resolved_by: "policy:local-auto" });
  assert.equal(broadcasts.some(e => e.approvalId === "local_preset" && e.type === "approval.required"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "local_preset" && e.type === "approval.resolved" && e.auto === true && e.approved === true), true);

  const { createWorkspaceTools } = await import("../sandbox/fs-safe.js");
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const workspaceTools = createWorkspaceTools({ primary: project, extra: [] }, taskId, req =>
    requestApproval.call(fake, { ...req, approvalId: "local_file" }, undefined, "file"));
  const writeFile = workspaceTools["fs.writeFile"].execute!;
  const context = { toolCallId: "file", messages: [] };
  assert.match(JSON.stringify(await writeFile({ filePath: "../outside.txt", newContent: "blocked", reason: "fixture" }, context)), /工作区/);
  assert.equal(fs.existsSync(path.join(home, "outside.txt")), false);
  assert.equal(daemonDb.getApproval("local_file"), undefined);
  await writeFile({ filePath: "inside.txt", newContent: "applied", reason: "fixture" }, context);
  assert.equal(fs.readFileSync(path.join(project, "inside.txt"), "utf8"), "applied");
  assert.equal(broadcasts.some(e => e.approvalId === "local_file" && e.type === "approval.required"), false);

  const external = { taskId, actionType: "fs.writeFile", riskLevel: "medium", summary: "新建外部文件",
    payload: { filePath: "/tmp/report.txt", externalOutput: true } };
  assert.deepEqual(await requestApproval.call(fake, { ...external, approvalId: "external_full" }, undefined, "file"),
    { approved: true, autoExternal: true });
  assert.equal(pendingApprovals.has("external_full"), false);
  for (const policy of ["workspace-auto", "never"] as const) {
    engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy } });
    const outputApproval = requestApproval.call(fake, {
      taskId, approvalId: `external_${policy}`, actionType: "fs.writeFile", riskLevel: "medium",
      summary: "确认导出", payload: { filePath: "/tmp/report.txt", externalOutput: true }
    }, undefined, "file");
    assert.equal(pendingApprovals.has(`external_${policy}`), true);
    assert.equal(resolveApproval.call(fake, `external_${policy}`, true, "client", "ignored"), true);
    assert.deepEqual(await outputApproval, { approved: true, humanReviewed: true });
  }
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });
  daemonDb.createTask({ id: "untrusted", prompt: "external event", workspacePath: home, status: "running", untrustedEvent: true });
  for (const [approvalId, overrides, origin] of [
    ["fake_origin", { localOrigin: "shell" }, undefined],
    ["external_task", { taskId: "untrusted" }, "shell"],
    ["external_mcp", { actionType: "mcp.tool" }, undefined],
    ["must_review", { requireHuman: true }, "shell"]
  ] as const) {
    const result = requestApproval.call(fake, { ...local, approvalId, ...overrides }, undefined, origin);
    assert.equal(pendingApprovals.has(approvalId), true);
    assert.equal(resolveApproval.call(fake, approvalId, false), true);
    assert.equal((await result).approved, false);
  }

  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk", reviewer: "codex-guardian" } });
  const reviewTools = createWorkspaceTools({ primary: project, extra: [] }, taskId, (req, bytes) =>
    requestApproval.call(fake, { ...req, approvalId: "review_new_doc" }, undefined, "file", undefined, bytes));
  const { modelPool } = await import("../model-pool/gateway.js");
  const guardian = vi.spyOn(modelPool, "generateStructuredWithFallback").mockResolvedValue({
    object: { risk_level: "low", user_authorization: "high", outcome: "allow", rationale: "fixture" }, usedEndpoint: "official-fixture"
  });
  const doc = "docs/notes.md";
  const applied = await reviewTools["fs.writeFile"].execute!({ filePath: doc, newContent: "fixture", reason: "notes" }, context);
  assert.deepEqual(applied, { status: "applied", filePath: doc, root: "project" });
  assert.equal(fs.readFileSync(path.join(project, doc), "utf8"), "fixture");
  assert.equal(pendingApprovals.has("review_new_doc"), false);
  assert.deepEqual(daemonDb.db.prepare("SELECT resolved_by FROM approvals WHERE id=?").get("review_new_doc"), { resolved_by: "reviewer:codex-guardian" });
  assert.deepEqual(broadcasts.filter(e => e.approvalId === "review_new_doc").map(e => [e.type, e.reviewStatus]), [
    ["approval.review_started", "inProgress"], ["approval.resolved", "approved"]
  ]);
  assert.equal(broadcasts.some(e => e.approvalId === "review_new_doc" && ("payload" in e || "patch" in e)), false);

  assert.equal(guardian.mock.calls[0]?.[0].exactEndpoint, true);
  assert.equal(guardian.mock.calls[0]?.[0].source, "official");
  guardian.mockResolvedValueOnce({
    object: { risk_level: "high", user_authorization: "high", outcome: "allow", rationale: "fixture" }, usedEndpoint: "official-fixture"
  });
  const gated = await requestApproval.call(fake, {
    taskId, approvalId: "guardian_block", actionType: "fs.writeFile", riskLevel: "medium",
    summary: "fixture", payload: { policyPath: "docs/blocked.md", unifiedDiff: "+new" }
  }, undefined, "file", undefined, 8);
  assert.equal(gated.approved, false);
  assert.equal(pendingApprovals.has("guardian_block"), false);
  assert.deepEqual(broadcasts.filter(e => e.approvalId === "guardian_block").map(e => e.reviewStatus), ["inProgress", "denied"]);
  const controller = new AbortController();
  guardian.mockImplementationOnce(() => {
    controller.abort();
    return new Promise(() => {});
  });
  const aborted = await requestApproval.call(fake, {
    taskId, approvalId: "guardian_aborted", actionType: "fs.writeFile", riskLevel: "medium",
    summary: "fixture", payload: { policyPath: "docs/cancelled.md", unifiedDiff: "+new" }
  }, controller.signal, "file", undefined, 8);
  assert.equal(aborted.approved, false);
  assert.equal(pendingApprovals.has("guardian_aborted"), false);
  assert.deepEqual(broadcasts.filter(e => e.approvalId === "guardian_aborted").map(e => e.reviewStatus), ["inProgress", "aborted"]);
  const { namedAgentOwner } = await import("./named-agent-runtime.js");
  const terminal = new AbortController();
  fake.activeTasks.set(taskId, { controller: terminal, delegationOwner: namedAgentOwner(), externalOutput: true });
  engineSettings.update({ sandbox: { allowNetwork: false } });
  const terminalRequest = { taskId, approvalId: "guardian_terminal", actionType: "pty.execCommand", riskLevel: "high",
    summary: "inspect", payload: { command: "/usr/bin/stat docs/notes.md" } };
  const terminalDecision = await requestApproval.call(fake, terminalRequest, terminal.signal, "shell", false, undefined, true);
  assert.deepEqual(terminalDecision, { approved: true, reviewedConfinedTerminal: true });
  assert.deepEqual(broadcasts.filter(e => e.approvalId === "guardian_terminal").map(e => e.reviewStatus), ["inProgress", "approved"]);
  const unproven = requestApproval.call(fake, { ...terminalRequest, approvalId: "guardian_unproven",
    payload: { ...terminalRequest.payload, guardianTerminal: true } }, terminal.signal, "shell");
  assert.equal(pendingApprovals.has("guardian_unproven"), true);
  assert.equal(resolveApproval.call(fake, "guardian_unproven", false), true);
  assert.equal((await unproven).approved, false);
  fake.activeTasks.delete(taskId);
  guardian.mockRestore();

  const manual = requestApproval.call(fake, {
    taskId, approvalId: "review_outside", actionType: "fs.writeFile", riskLevel: "medium",
    summary: "outside", payload: { filePath: "/tmp/notes.md", policyPath: doc, externalOutput: true }
  }, undefined, "file", undefined, 8);
  assert.equal(pendingApprovals.has("review_outside"), true);
  assert.equal(resolveApproval.call(fake, "review_outside", false), true);
  assert.equal((await manual).approved, false);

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
}, 15_000);
