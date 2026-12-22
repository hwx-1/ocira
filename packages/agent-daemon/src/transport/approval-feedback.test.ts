import { vi as fixtureMock } from "vitest";
fixtureMock.mock("../sandbox/codex-guardian-source.js", () => ({
  loadGuardianSource: async () => ({ policy: "fixture only", template: "{{ tenant_policy_config }} {{ extra_policy }}" })
}));
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";
import type { ApprovalDecision } from "../sandbox/approvals.js";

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
  const { namedAgentOwner } = await import("./named-agent-runtime.js");
  const { beginAttempt } = await import("../system/task-settlement.js");
  const controller = new AbortController();
  const entry = { controller, delegationOwner: namedAgentOwner(), attemptId: beginAttempt(taskId, 1), localWorkspace: true, externalOutput: true };
  const fake = {
    __proto__: DaemonControlHub.prototype,
    delegatedSignals: new WeakMap(),
    pendingApprovals,
    activeTasks: new Map([[taskId, entry]]),
    broadcast: (event: Record<string, unknown>, seq?: number) => {
      assert.equal(typeof seq, "number");
      broadcasts.push({ ...event, seq });
    },
    hasOnlineClients: () => true
  };
  const requestApproval = (DaemonControlHub.prototype as unknown as {
    requestApproval: (this: unknown, params: Record<string, unknown>, signal?: AbortSignal, origin?: "shell" | "file", confined?: boolean, bytes?: number, guardianTerminal?: boolean) => Promise<ApprovalDecision>;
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

  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk" } });
  const stillAsks = requestApproval.call(fake, {
    approvalId: "restricted_policy", taskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "受限档位需要审批的命令", payload: { command: "pnpm test" }
  }, controller.signal, "shell");
  assert.equal(pendingApprovals.has("restricted_policy"), true);
  assert.equal(broadcasts.find(e => e.approvalId === "restricted_policy")?.canResumeWithFullAccess, undefined);
  assert.equal(resolveApproval.call(fake, "restricted_policy", false), true);
  assert.equal((await stillAsks).approved, false);

  // 旧版本保存的「完全访问 + 按风险」按完全访问生效，不再弹出人工同意。
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "by-risk" } });
  const inheritedFullAccess = await requestApproval.call(fake, {
    approvalId: "full_access_policy", taskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "完全访问下的本机命令", payload: { command: "pnpm test" }
  }, controller.signal, "shell");
  assert.equal(inheritedFullAccess.approved, true);
  assert.equal(pendingApprovals.has("full_access_policy"), false);

  engineSettings.reset("approval");
  const trustedShell = await requestApproval.call(fake, {
    approvalId: "full_access_trusted_shell", taskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "完全访问下的本机命令", payload: { command: "pnpm test" }
  }, controller.signal, "shell");
  assert.equal(trustedShell.approved, true);
  assert.equal(pendingApprovals.has("full_access_trusted_shell"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "full_access_trusted_shell" && e.type === "approval.required"), false);
  assert.deepEqual(daemonDb.db.prepare("SELECT resolved_by FROM approvals WHERE id = ?").get("full_access_trusted_shell"),
    { resolved_by: "policy:local-auto" });

  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });
  const local = { taskId, actionType: "pty.execCommand", riskLevel: "high", summary: "运行测试", payload: { command: "pnpm test" } };
  assert.equal((await requestApproval.call(fake, { ...local, approvalId: "local_preset" }, controller.signal, "shell")).approved, true);
  assert.equal(pendingApprovals.has("local_preset"), false);
  assert.deepEqual(daemonDb.db.prepare("SELECT resolved_by FROM approvals WHERE id = ?").get("local_preset"), { resolved_by: "policy:local-auto" });
  assert.equal(broadcasts.some(e => e.approvalId === "local_preset" && e.type === "approval.required"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "local_preset" && e.type === "approval.resolved" && e.auto === true && e.approved === true), true);

  const { createWorkspaceTools } = await import("../sandbox/fs-safe.js");
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const workspaceTools = createWorkspaceTools({ primary: project, extra: [] }, taskId, req =>
    requestApproval.call(fake, { ...req, approvalId: "local_file" }, controller.signal, "file"));
  const writeFile = workspaceTools["fs.writeFile"].execute!;
  const context = { toolCallId: "file", messages: [] };
  assert.match(JSON.stringify(await writeFile({ filePath: "../outside.txt", newContent: "blocked", reason: "fixture" }, context)), /工作区/);
  assert.equal(fs.existsSync(path.join(home, "outside.txt")), false);
  assert.equal(daemonDb.getApproval("local_file"), undefined);
  await writeFile({ filePath: "inside.txt", newContent: "applied", reason: "fixture" }, context);
  assert.equal(fs.readFileSync(path.join(project, "inside.txt"), "utf8"), "applied");
  assert.equal(broadcasts.some(e => e.approvalId === "local_file" && e.type === "approval.required"), false);

  // Legacy settings contain only the full-access mode.
  const trustedTools = createWorkspaceTools({ primary: project, extra: [] }, taskId, req =>
    requestApproval.call(fake, { ...req, approvalId: "full_access_file" }, controller.signal, "file"), undefined, () => true);
  const settingsFile = path.join(process.env.MYAGENT_HOME!, "settings.json");
  fs.writeFileSync(settingsFile, JSON.stringify({ sandbox: { mode: "full-access" } }));
  assert.equal((await trustedTools["fs.writeFile"].execute!({ filePath: "trusted.txt", newContent: "ok", reason: "fixture" }, context) as { status: string }).status, "applied");
  assert.equal(pendingApprovals.has("full_access_file"), false);
  assert.equal(fs.readFileSync(path.join(project, "trusted.txt"), "utf8"), "ok");
  const readSettings = await trustedTools["fs.readFile"].execute!({ filePath: settingsFile }, context) as { content?: string; error?: string };
  assert.match(readSettings.content ?? readSettings.error ?? "", /full-access/);
  assert.equal(readSettings.error, undefined);
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });

  const external = { taskId, actionType: "fs.writeFile", riskLevel: "medium", summary: "新建外部文件",
    payload: { filePath: "/tmp/report.txt", externalOutput: true } };
  assert.deepEqual(await requestApproval.call(fake, { ...external, approvalId: "external_full" }, controller.signal, "file"),
    { approved: true, autoLocal: true, autoExternal: true });
  assert.equal(pendingApprovals.has("external_full"), false);
  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } });
  const outputApproval = requestApproval.call(fake, { ...external, approvalId: "external_workspace" }, controller.signal, "file");
  assert.equal(pendingApprovals.has("external_workspace"), true);
  assert.equal(resolveApproval.call(fake, "external_workspace", true, "client", "ignored"), true);
  assert.deepEqual(await outputApproval, { approved: true, humanReviewed: true });
  engineSettings.update({ approval: { policy: "never" } });
  const deniedOutput = await requestApproval.call(fake, { ...external, approvalId: "external_never" }, controller.signal, "file");
  assert.equal(deniedOutput.blockedByPolicy, true);
  assert.equal(pendingApprovals.has("external_never"), false);
  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never" } });
  assert.deepEqual(await requestApproval.call(fake, { ...external, approvalId: "external_full_never" }, controller.signal, "file"),
    { approved: true, autoLocal: true, autoExternal: true });
  engineSettings.update({ approval: { policy: "local-auto" } });
  daemonDb.createTask({ id: "untrusted", prompt: "external event", workspacePath: home, status: "running", untrustedEvent: true });
  for (const [approvalId, overrides, origin] of [
    ["fake_origin", { localOrigin: "shell" }, undefined],
    ["external_task", { taskId: "untrusted" }, "shell"],
    ["external_mcp", { actionType: "mcp.tool" }, undefined],
    ["must_review", { requireHuman: true }, "shell"]
  ] as const) {
    const result = requestApproval.call(fake, { ...local, approvalId, ...overrides }, controller.signal, origin);
    assert.equal(pendingApprovals.has(approvalId), true);
    assert.equal(resolveApproval.call(fake, approvalId, false), true);
    assert.equal((await result).approved, false);
  }

  const staleSignal = new AbortController().signal;
  const stale = requestApproval.call(fake, { ...local, approvalId: "stale" }, staleSignal, "shell");
  assert.equal(resolveApproval.call(fake, "stale", true, "policy:local-auto"), false);
  assert.equal(resolveApproval.call(fake, "stale", false), true);
  assert.equal((await stale).approved, false);

  engineSettings.update({ approval: { policy: "always" } });
  const pending = requestApproval.call(fake, { ...local, approvalId: "upgraded" }, controller.signal, "shell");
  const forced = requestApproval.call(fake, { ...local, approvalId: "forced", requireHuman: true }, controller.signal, "shell");
  assert.equal(broadcasts.find(e => e.approvalId === "upgraded")?.canResumeWithFullAccess, true);
  assert.equal(broadcasts.find(e => e.approvalId === "forced")?.canResumeWithFullAccess, undefined);
  engineSettings.update({ approval: { policy: "local-auto" } });
  assert.equal(resolveApproval.call(fake, "forced", true, "policy:local-auto"), false);
  assert.equal(resolveApproval.call(fake, "forced", false), true);
  assert.equal((await forced).approved, false);
  entry.externalOutput = false;
  assert.equal(resolveApproval.call(fake, "upgraded", true, "policy:local-auto"), false);
  entry.externalOutput = true;
  assert.equal(resolveApproval.call(fake, "upgraded", true, "policy:local-auto"), true);
  assert.deepEqual(await pending, { approved: true, autoLocal: true });
  assert.equal(broadcasts.some(e => e.approvalId === "upgraded" && e.type === "approval.resolved" && e.auto === true), true);

  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "by-risk", reviewer: "codex-guardian" } });
  const reviewTools = createWorkspaceTools({ primary: project, extra: [] }, taskId, (req, bytes) =>
    requestApproval.call(fake, { ...req, approvalId: "review_new_doc" }, controller.signal, "file", undefined, bytes));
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
  }, controller.signal, "file", undefined, 8);
  assert.equal(gated.approved, false);
  assert.equal(pendingApprovals.has("guardian_block"), false);
  assert.deepEqual(broadcasts.filter(e => e.approvalId === "guardian_block").map(e => e.reviewStatus), ["inProgress", "denied"]);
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
  const terminal = new AbortController();
  fake.activeTasks.set(taskId, { ...entry, controller: terminal });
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

  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "never" } });
  const blockedMcp = await requestApproval.call(fake, {
    approvalId: "never_mcp", taskId, actionType: "mcp.tool", riskLevel: "high",
    summary: "MCP with external effects", payload: {}
  });
  assert.equal(blockedMcp.blockedByPolicy, true);
  assert.equal(pendingApprovals.has("never_mcp"), false);
  assert.equal(broadcasts.some(e => e.approvalId === "never_mcp" && e.type === "approval.required"), false);
  assert.equal(daemonDb.getApproval("never_mcp")?.status, "rejected");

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

  // 群聊 / Bot 交互任务遵循全局执行权限预设（工作区可写 / 完全访问），不再逐项弹审批；
  // 但携带不可信事件（untrustedEvent）或越界外部写入仍强制人工审批。
  const groupTaskId = "task_group_perm";
  daemonDb.createTask({
    id: groupTaskId, prompt: "群聊派活任务", workspacePath: process.cwd(),
    botId: "bot_fe", groupId: "grp_1", requirePlanApproval: false, untrustedEvent: false
  });
  daemonDb.updateTaskStatus(groupTaskId, "running");
  daemonDb.createChatSession("chat-1", "local");
  daemonDb.appendChatMessage({ sessionId: "chat-1", role: "assistant", content: "task", taskId });
  assert.equal(daemonDb.taskInConversation(taskId, "chat", "chat-1"), true);
  assert.equal(daemonDb.taskInConversation(groupTaskId, "chat", "chat-1"), false);
  assert.equal(daemonDb.taskInConversation(groupTaskId, "group", "grp_1"), true);
  assert.equal(daemonDb.taskInConversation(taskId, "group", "grp_1"), false);
  const groupController = new AbortController();
  const groupEntry = {
    controller: groupController,
    delegationOwner: namedAgentOwner(),
    attemptId: beginAttempt(groupTaskId, 1),
    localWorkspace: true,
    externalOutput: false
  };
  fake.activeTasks.set(groupTaskId, groupEntry);

  engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } });
  const groupWrite = await requestApproval.call(fake, {
    approvalId: "grp_ws_write", taskId: groupTaskId, actionType: "fs.writeFile", riskLevel: "medium",
    summary: "群聊 Bot 修改工作区文件", payload: { filePath: "src/app.ts", policyPath: "src/app.ts" }
  }, groupController.signal, "file");
  assert.equal(groupWrite.approved, true);
  assert.equal(pendingApprovals.has("grp_ws_write"), false);

  engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } });
  const groupShell = await requestApproval.call(fake, {
    approvalId: "grp_full_shell", taskId: groupTaskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "群聊 Bot 运行测试", payload: { command: "pnpm test" }
  }, groupController.signal, "shell");
  assert.equal(groupShell.approved, true);
  assert.equal(pendingApprovals.has("grp_full_shell"), false);

  // An identical Bot task from remote dispatch or an automatic trigger has no desktop provenance.
  groupEntry.localWorkspace = false;
  const noSource = requestApproval.call(fake, {
    ...local, approvalId: "grp_nonlocal", taskId: groupTaskId
  }, groupController.signal, "shell");
  assert.equal(pendingApprovals.has("grp_nonlocal"), true);
  assert.equal(broadcasts.find(e => e.approvalId === "grp_nonlocal")?.canResumeWithFullAccess, undefined);
  assert.equal(resolveApproval.call(fake, "grp_nonlocal", true, "policy:local-auto"), false);
  assert.equal(resolveApproval.call(fake, "grp_nonlocal", false), true);
  assert.equal((await noSource).approved, false);
  groupEntry.localWorkspace = true;

  // 越界外部输出对群聊/Bot 仍不允许自动放行
  const groupExternal = requestApproval.call(fake, {
    approvalId: "grp_ext_write", taskId: groupTaskId, actionType: "fs.writeFile", riskLevel: "medium",
    summary: "越界写入", payload: { filePath: "/tmp/out.txt", policyPath: "/tmp/out.txt", externalOutput: true }
  }, groupController.signal, "file");
  assert.equal(pendingApprovals.has("grp_ext_write"), true);
  assert.equal(resolveApproval.call(fake, "grp_ext_write", false), true);
  assert.equal((await groupExternal).approved, false);

  // 不可信事件（webhook 等）的 Bot 任务仍强制人工审批
  const untrustedTaskId = "task_bot_untrusted";
  daemonDb.createTask({
    id: untrustedTaskId, prompt: "Webhook 事件", workspacePath: process.cwd(),
    botId: "bot_fe", requirePlanApproval: false, untrustedEvent: true
  });
  daemonDb.updateTaskStatus(untrustedTaskId, "running");
  const untrustedController = new AbortController();
  fake.activeTasks.set(untrustedTaskId, {
    controller: untrustedController,
    delegationOwner: namedAgentOwner(),
    attemptId: beginAttempt(untrustedTaskId, 1),
    localWorkspace: true,
    externalOutput: false
  });
  const untrustedShell = requestApproval.call(fake, {
    approvalId: "bot_untrusted_shell", taskId: untrustedTaskId, actionType: "pty.execCommand", riskLevel: "high",
    summary: "不可信事件终端命令", payload: { command: "pnpm test" }
  }, untrustedController.signal, "shell");
  assert.equal(pendingApprovals.has("bot_untrusted_shell"), true);
  assert.equal(resolveApproval.call(fake, "bot_untrusted_shell", false), true);
  assert.equal((await untrustedShell).approved, false);
}, 15_000);
