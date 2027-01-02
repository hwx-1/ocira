import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import type { TaskRpcContext } from "./tasks/rpc.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-local-approvals-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "state.db");
const { createTestRuntime } = await import("../testing/daemon-runtime.js");
const { DaemonEvents } = await import("./runtime/daemon-events.js");
const { daemonDb } = await import("../db/sqlite.js");
const { beginAttempt } = await import("../system/task-settlement.js");
const { namedAgentOwner } = await import("./named-agent-runtime.js");
const { engineSettings } = await import("../system/settings.js");
const runtime = createTestRuntime();
const { approvals, state } = runtime.tasks;
const broadcasts: Record<string, unknown>[] = [];
runtime.events.broadcast = event => { broadcasts.push(event); };
engineSettings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "always" } });
afterAll(() => {
  daemonDb.db.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function start(taskId: string, options?: { thread?: string; manual?: boolean; remote?: boolean }) {
  const controller = new AbortController();
  daemonDb.createTask({ id: taskId, prompt: "fixture", workspacePath: home, status: "running",
    ...(options?.thread && { groupId: "group", groupThreadId: options.thread, botId: "member" }),
    requirePlanApproval: options?.manual });
  state.activeTasks.set(taskId, { started: true, controller, delegationOwner: namedAgentOwner(),
    attemptId: beginAttempt(taskId, 1), localWorkspace: !options?.remote, externalOutput: !options?.thread && !options?.remote });
  return controller.signal;
}

function ask(taskId: string, id: string, signal: AbortSignal, origin: "file" | "shell" = "file",
  extra?: Partial<Parameters<typeof approvals.requestApproval>[0]>) {
  return approvals.requestApproval({
    taskId, approvalId: id, riskLevel: "high", actionType: origin === "file" ? "fs.writeFile" : "pty.execCommand",
    summary: id, payload: origin === "file" ? { filePath: "a.md", policyPath: "a.md" } : { command: "pnpm test" }, ...extra
  }, signal, origin, true);
}

async function rpc(method: keyof typeof approvals.routes, params: Record<string, unknown>, context?: Partial<TaskRpcContext>) {
  const reply = vi.fn();
  await approvals.routes[method]!({ method, params, stdio: true, remote: false, connection: {},
    clientOwner: namedAgentOwner, reviewBotResult: vi.fn(), reply, ...context });
  return reply.mock.calls[0]?.[0];
}
const grant = (approvalId: string, extra?: Record<string, unknown>) =>
  ({ approvalId, approved: true, scope: "conversation", ...extra });

test("only a live desktop connection sees the conversation choice and revocation notices", () => {
  const desktop = { readyState: WebSocket.OPEN, send: vi.fn() };
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() };
  const connections = {
    clients: [desktop, socket],
    remotePairingIds: new Map(),
    isStdio: (client: unknown) => client === desktop,
    isAuthed: () => true,
    sendTo: vi.fn()
  };
  const events = new DaemonEvents({ connections } as unknown as ConstructorParameters<typeof DaemonEvents>[0]);
  const request = { type: "approval.required", taskId: "test", approvalId: "local", canAlwaysAllow: true };
  events.emit(request);
  events.emit({ type: "approval.conversationChanged" });
  expect(connections.sendTo.mock.calls).toEqual([[desktop, request], [desktop, { type: "approval.conversationChanged" }]]);
  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(JSON.parse(socket.send.mock.calls[0][0]).params).toEqual({
    type: "approval.required", taskId: "test", approvalId: "local"
  });
});

test("parallel requests share a conversation, without granting a peer task or a different account", async () => {
  const a = start("a"), b = start("b");
  const one = ask("a", "file", a);
  const two = ask("a", "command", a, "shell");
  const peer = ask("b", "peer", b);
  const forced = ask("a", "forced", a, "file", { requireHuman: true });
  expect(await rpc("approval.resolve", grant("file", { taskId: "b", kind: "task", id: "b" }))).toMatchObject({ resolved: true });
  expect(await one).toMatchObject({ approved: true, humanReviewed: true });
  const sibling = await two;
  expect(sibling.approved).toBe(true);
  expect(sibling.humanReviewed).toBeUndefined();
  expect(sibling.conversationGrantCurrent?.()).toBe(true);
  expect(approvals.fileAccess(daemonDb.getTask("a"), a, "a.md")).toBe("allowed");
  expect((await rpc("approval.list", {})).map((item: { approvalId: string }) => item.approvalId).sort()).toEqual(["forced", "peer"]);
  expect(daemonDb.conversationGrant("different-user", { kind: "task", id: "a" })).toBeUndefined();
  expect(daemonDb.conversationGrant(namedAgentOwner(), { kind: "task", id: "b" })).toBeUndefined();
  const later = await ask("a", "future", a);
  expect(later.conversationGrantCurrent?.()).toBe(true);
  expect(broadcasts.filter(e => e.approvalId === "future")).toMatchObject([
    { type: "approval.resolved", approved: true, auto: true, resolvedBy: "policy:conversation" }
  ]);
  await rpc("approval.revokeConversation", { kind: "task", id: "a" });
  expect(sibling.conversationGrantCurrent?.()).toBe(false);
  expect(later.conversationGrantCurrent?.()).toBe(false);
  expect(approvals.fileAccess(daemonDb.getTask("a"), a, "a.md")).toBe("approval");
  const replacement = ask("a", "replacement", a);
  await rpc("approval.resolve", grant("replacement"));
  expect((await replacement).approved).toBe(true);
  expect(later.conversationGrantCurrent?.()).toBe(false);
  for (const approvalId of ["peer", "forced"]) await rpc("approval.resolve", { approvalId, approved: false });
  expect((await peer).approved).toBe(false);
  expect((await forced).approved).toBe(false);
});

test("only live local workspace requests can grant, and a failed write rolls back both decisions", async () => {
  const signal = start("locked");
  const pending = ask("locked", "local", signal);
  expect(daemonDb.getTaskEvents({ taskId: "locked" }).some(row => "canAlwaysAllow" in row.event)).toBe(false);
  expect(await rpc("approval.list", {})).toMatchObject([{ approvalId: "local", canAlwaysAllow: true }]);
  for (const context of [{ stdio: false }, { remote: true }, { clientOwner: () => "wrong-account" }]) {
    expect((await rpc("approval.list", {}, context)).some((item: object) => "canAlwaysAllow" in item)).toBe(false);
    await expect(rpc("approval.resolve", grant("local"), context)).rejects.toThrow();
    await expect(rpc("approval.revokeConversation", { kind: "task", id: "locked" }, context)).rejects.toThrow();
  }
  await expect(rpc("approval.resolve", grant("local", { scope: "global" }))).rejects.toThrow();
  await expect(rpc("approval.resolve", grant("local", { approved: false }))).rejects.toThrow();
  daemonDb.db.exec("CREATE TRIGGER reject_grant BEFORE INSERT ON conversation_approval_grants BEGIN SELECT RAISE(ABORT,'fixture'); END");
  try { await expect(rpc("approval.resolve", grant("local"))).rejects.toThrow("fixture"); }
  finally { daemonDb.db.exec("DROP TRIGGER reject_grant"); }
  expect(daemonDb.getApproval("local")?.status).toBe("pending");
  expect(await rpc("approval.getConversation", { kind: "task", id: "locked" })).toMatchObject({ allowed: false });
  const entry = state.activeTasks.get("locked")!;
  entry.externalOutput = false;
  expect(await rpc("approval.resolve", grant("local"))).toEqual({ resolved: false });
  entry.externalOutput = true;
  await rpc("approval.resolve", { approvalId: "local", approved: true });
  expect(await pending).toEqual({ approved: true, humanReviewed: true });
  expect(await rpc("approval.resolve", grant("local"))).toEqual({ resolved: false });
  expect(await rpc("approval.getConversation", { kind: "task", id: "locked" })).toMatchObject({ allowed: false });
});

test("a grant cannot replace mandatory reviews, authorize external writes or override read-only", async () => {
  const signal = start("protected");
  const first = ask("protected", "safe", signal);
  await rpc("approval.resolve", grant("safe"));
  await first;
  for (const [id, pending] of [
    ["outside", ask("protected", "outside", signal, "file", { payload: { externalOutput: true, filePath: "/outside" } })],
    ["mandatory", ask("protected", "mandatory", signal, "shell", { requireHuman: true })],
    ["plan", ask("protected", "plan", signal, "file", { actionType: "plan.review" })],
    ["untrusted", ask("protected", "untrusted", new AbortController().signal)],
    ["mcp", ask("protected", "mcp", signal, "file", { actionType: "mcp.tool", desktopOnly: true, requireHuman: true })]
  ] as const) {
    expect(broadcasts.find(e => e.approvalId === id)?.canAlwaysAllow).toBeUndefined();
    await expect(rpc("approval.resolve", grant(id))).rejects.toThrow();
    await rpc("approval.resolve", { approvalId: id, approved: false });
    expect((await pending).approved).toBe(false);
  }
  engineSettings.update({ sandbox: { mode: "read-only" } });
  try {
    expect(await ask("protected", "readonly", signal)).toMatchObject({ approved: false, blockedByPolicy: true });
  } finally { engineSettings.update({ sandbox: { mode: "workspace-write" } }); }
});

test("new task ids share a chat grant only with the same local session", async () => {
  daemonDb.createChatSession("chat", "Chat");
  daemonDb.createChatSession("other-chat", "Other");
  function chatTask(id: string, sessionId: string, remote = false) {
    const signal = start(id, { remote });
    daemonDb.appendChatMessage({ taskId: id, sessionId, role: "assistant", content: "task" });
    return signal;
  }
  const first = ask("chat-a", "chat-first", chatTask("chat-a", "chat"));
  await rpc("approval.resolve", grant("chat-first"));
  await first;
  expect(await rpc("approval.getConversation", { kind: "chat", id: "chat" })).toEqual({ allowed: true });
  const second = await ask("chat-b", "chat-next", chatTask("chat-b", "chat"));
  expect(second.conversationGrantCurrent?.()).toBe(true);
  for (const [id, session, remote] of [["chat-c", "other-chat", false], ["chat-d", "chat", true]] as const) {
    const result = ask(id, id, chatTask(id, session, remote));
    expect(approvals.resolveApproval(id, false)).toBe(true);
    await result;
  }
  await rpc("approval.revokeConversation", { kind: "chat", id: "chat" });
  expect(second.conversationGrantCurrent?.()).toBe(false);
});

test("a group grant follows the thread, not the entire group, and ignores mandatory Bot approvals", async () => {
  daemonDb.createBot({ id: "member", name: "Test", expertId: null, avatar: "", persona: "",
    preferredModelId: null, directory: home, projectPath: home });
  daemonDb.createGroup({ id: "group", name: "Test", projectPath: home, isolation: "worktree" });
  daemonDb.addGroupMember("group", "member");
  for (const id of ["left", "right"]) daemonDb.createGroupThread({ id, groupId: "group" });
  const one = ask("group-a", "g-a", start("group-a", { thread: "left" }));
  const two = ask("group-b", "g-b", start("group-b", { thread: "left" }));
  const other = ask("group-c", "g-c", start("group-c", { thread: "right" }));
  const manual = ask("group-d", "g-d", start("group-d", { thread: "left", manual: true }));
  await rpc("approval.resolve", grant("g-a"));
  expect((await one).approved).toBe(true);
  const second = await two;
  expect(second.conversationGrantCurrent?.()).toBe(true);
  expect(await rpc("approval.getConversation", { kind: "groupThread", id: "right" })).toEqual({ allowed: false });
  expect(approvals.resolveApproval("g-c", false)).toBe(true);
  expect(approvals.resolveApproval("g-d", false)).toBe(true);
  await Promise.all([other, manual]);
  daemonDb.removeGroupMember("group", "member");
  expect(second.conversationGrantCurrent?.()).toBe(false);
});

test("deleting a conversation removes its local grant even without SQLite foreign key enforcement", () => {
  const owner = namedAgentOwner();
  const scope = { kind: "chat", id: "to-delete" } as const;
  daemonDb.createChatSession(scope.id, "Delete");
  daemonDb.grantConversation(owner, scope, "old-grant");
  const previous = daemonDb.db.pragma("foreign_keys", { simple: true });
  try {
    daemonDb.db.pragma("foreign_keys = OFF");
    daemonDb.db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(scope.id);
    daemonDb.createChatSession(scope.id, "Reused");
    expect(daemonDb.conversationGrant(owner, scope)).toBeUndefined();
  } finally {
    daemonDb.db.pragma("foreign_keys = " + (previous ? "ON" : "OFF"));
  }
});

test("escalated host terminal approval is desktop-only, ignores conversation grants, and issues escalatedApproved only on local human review", async () => {
  const signal = start("esc-task");
  // Grant conversation-wide approval first to prove escalated commands NEVER reuse it
  const first = ask("esc-task", "esc-grant", signal, "file");
  await rpc("approval.resolve", grant("esc-grant"));
  expect((await first).approved).toBe(true);

  const pending = approvals.requestApproval({
    taskId: "esc-task",
    approvalId: "esc-cmd",
    riskLevel: "high",
    actionType: "pty.execCommand",
    summary: "脱沙箱执行本机命令: xcrun devicectl list devices (需要连接 iOS 真机)",
    payload: { command: "xcrun devicectl list devices", rootPath: home, escalated: true, justification: "需要连接 iOS 真机" },
    escalated: true,
    requireHuman: true,
    desktopOnly: true
  }, signal, "shell", false);

  const required = broadcasts.find(e => e.approvalId === "esc-cmd" && e.type === "approval.required");
  expect(required).toMatchObject({ desktopOnly: true, payload: { escalated: true, justification: "需要连接 iOS 真机" } });
  expect(required?.canAlwaysAllow).toBeUndefined();
  expect(required?.canResumeWithFullAccess).toBeUndefined();

  // Hidden from remote / non-stdio approval lists and cannot be resolved remotely or via conversation scope
  expect((await rpc("approval.list", {}, { remote: true })).some((i: { approvalId: string }) => i.approvalId === "esc-cmd")).toBe(false);
  expect((await rpc("approval.list", {}, { stdio: false })).some((i: { approvalId: string }) => i.approvalId === "esc-cmd")).toBe(false);
  expect(await rpc("approval.list", {})).toContainEqual(expect.objectContaining({ approvalId: "esc-cmd" }));
  await expect(rpc("approval.resolve", { approvalId: "esc-cmd", approved: true }, { remote: true })).rejects.toThrow(/本机桌面端/);
  await expect(rpc("approval.resolve", { approvalId: "esc-cmd", approved: true }, { stdio: false })).rejects.toThrow(/本机桌面端/);
  await expect(rpc("approval.resolve", grant("esc-cmd"))).rejects.toThrow(/不支持始终允许/);

  // DaemonEvents suppresses desktopOnly escalated terminal approvals on plain WebSocket clients
  const desktop = { readyState: WebSocket.OPEN, send: vi.fn() };
  const socket = { readyState: WebSocket.OPEN, send: vi.fn() };
  const connections = {
    clients: [desktop, socket],
    remotePairingIds: new Map(),
    isStdio: (client: unknown) => client === desktop,
    isAuthed: () => true,
    sendTo: vi.fn()
  };
  const events = new DaemonEvents({ connections } as unknown as ConstructorParameters<typeof DaemonEvents>[0]);
  events.emit({ type: "approval.required", taskId: "esc-task", approvalId: "esc-cmd", actionType: "pty.execCommand", desktopOnly: true, payload: { escalated: true } });
  expect(desktop.send).toHaveBeenCalledTimes(1);
  expect(socket.send).not.toHaveBeenCalled();

  // Local stdio human approval issues escalatedApproved + humanReviewed
  expect(await rpc("approval.resolve", { approvalId: "esc-cmd", approved: true })).toEqual({ resolved: true });
  expect(await pending).toEqual({ approved: true, humanReviewed: true, escalatedApproved: true });
});
