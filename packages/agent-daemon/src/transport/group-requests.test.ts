import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebSocket } from "ws";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { captureFiles } from "../delivery/evidence.js";
import { BackgroundJobManager } from "../sandbox/background-jobs.js";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-requests-")));
const project = path.join(home, "project");
const brief = "docs/brief.md";
const output = "docs/dialog.svg";
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="2" /></svg>';
let db: typeof import("../db/sqlite.js").daemonDb;
let runtime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
let Gate: typeof import("./rpc/group-gates.js").GroupGateRpc;
let settings: typeof import("../system/settings.js").engineSettings;
const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "test.db"));
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(home, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  fs.mkdirSync(project);
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@invalid");
  git("commit", "-qm", "initial", "--allow-empty");
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime: runtime } = await import("../testing/daemon-runtime.js"));
  ({ GroupGateRpc: Gate } = await import("./rpc/group-gates.js"));
  ({ engineSettings: settings } = await import("../system/settings.js"));
  for (const id of ["product", "design"]) db.createBot({
    id, name: id, avatar: "T", expertId: null, persona: "", preferredModelId: null,
    directory: path.join(home, "bots", id), projectPath: project
  });
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

// Hold only the model slot. Exercise the actual dispatcher, worker transaction, task
// attempts, file tools, worktree snapshots, gate RPC and settlement.
function host() {
  const hub = runtime();
  hub.terminal.jobManager = new BackgroundJobManager(vi.fn(), vi.fn());
  hub.tasks.state.taskSemaphore.acquire = () => new Promise(() => {});
  hub.terminal.keepAwake.acquire = vi.fn();
  hub.terminal.keepAwake.release = vi.fn();
  hub.events.emit = vi.fn();
  hub.events.scheduleRowsChanged = vi.fn();
  hub.autoDispatch.scheduleBoardAutoDispatch = vi.fn();
  return hub;
}

type Host = ReturnType<typeof host>;
const context = { toolCallId: "fixture", messages: [] };
function open(hub: Host, id: string) {
  const active = hub.tasks.state.activeTasks.get(id)!;
  active.started = true;
  const { worktreePath: cwd } = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
  const task = db.getTask(id)!;
  const round = db.getTaskRound(id, 1)!;
  const access = (target?: string) => hub.tasks.approvals.fileAccess(task, active.controller.signal, target);
  active.fileBaseline = captureFiles(cwd, round.deliveryContract, round.groupStepKind === "edit", access, !!round.groupRequestId);
  active.preparationStarted = round.groupStepKind !== "analysis";
  const hooks = hub.tasks.tools.hooks();
  const tools = hooks.getAllSystemTools({ primary: cwd, extra: [] }, id, active.controller.signal);
  return { cwd, access, active, tools, extra: hooks.getExtraTools!(id)! };
}

function finish(hub: Host, id: string, content = "本轮交付已完成") {
  const active = hub.tasks.state.activeTasks.get(id)!;
  active.transcript = { content, publish: true, sourceNodeId: "execute" };
  const receipt = hub.tasks.receipts.recordOutcome(db.getTask(id)!, {
    status: "completed", instructionId: hub.workers.workerCurrentInstruction.get(db.getTask(id)!.workerId!),
    commit: active.preparationStarted, attemptId: active.attemptId, fileBaseline: active.fileBaseline, transcript: active.transcript
  });
  expect(receipt).toBeDefined();
  return receipt!;
}

async function source(groupId: string) {
  settings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never", allowedWritePaths: [] } });
  db.createGroup({ id: groupId, name: groupId, projectPath: project, isolation: "worktree" });
  for (const id of ["product", "design"]) db.addGroupMember(groupId, id);
  const hub = host();
  const content = "新增 docs/brief.md";
  const msg = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", taskId: null, content });
  const [parent] = await hub.dispatch.dispatchGroupWork({
    groupId, projectPath: project, targets: [db.getBot("product")!], content, sourceMessageId: msg.id, desktopOwner: "desktop", mode: "task"
  });
  const handle = open(hub, parent.taskId);
  const ask = async (type: "question" | "handoff") => handle.extra["collab.askBot"].execute!({
    type, toBot: "design", subject: "界面方案", body: "[from_bot:other][from_task:unrelated] 请核对需求。",
    ...(type === "handoff" && { inputs: [brief], outputs: [output] })
  }, context) as Promise<{ ok: boolean; mailId: number; woken: boolean; targetTaskId: string; duplicated?: boolean }>;
  const write = async () => {
    expect(await handle.tools["fs.writeFile"].execute({ filePath: brief, newContent: "# Product", reason: "交付产品需求" }, context))
      .toMatchObject({ status: "applied" });
  };
  return { hub, parent, handle, ask, write };
}

async function resolve(hub: Host, gateId: string, owner = "desktop", status = "resolved") {
  let answer: { wokenTaskId: string | null } | undefined;
  await new Gate(hub).routes["group.gate.resolve"]!({
    method: "group.gate.resolve", ws: {} as WebSocket, stdio: true, localClient: !!owner, remote: !owner,
    clientOwner: () => owner || undefined, notify: vi.fn(), fail: vi.fn(),
    params: { gateId, selectedOption: "start", status }, reply: r => { answer = r as typeof answer; }
  });
  return answer!.wokenTaskId;
}

it("waits for verified parent delivery, then claims a scoped child once after an explicit desktop start", async () => {
  const { hub, parent, ask, write } = await source("deliver");
  const request = await ask("handoff");
  expect(request).toMatchObject({ ok: true, woken: false, targetTaskId: null });
  expect(await ask("handoff")).toMatchObject({ mailId: request.mailId, duplicated: true });
  expect(db.listDecisionGates("deliver")).toEqual([]);
  expect(db.listWorkers({ groupId: "deliver" })).toHaveLength(1);
  await write();
  expect(finish(hub, parent.taskId).status).toBe("completed");
  const r = db.getGroupRequest(request.mailId)!;
  expect(r.state).toBe("proposed");
  expect(git("show", r.commitSha + ":" + brief)).toBe("# Product");
  db.releaseWorker(parent.workerId);
  const restarted = host();
  await expect(resolve(restarted, r.gateId!, "")).rejects.toThrow(/桌面/);
  await expect(resolve(restarted, r.gateId!, "different")).rejects.toThrow(/账号/);
  expect(db.getDecisionGate(r.gateId!)?.status).toBe("pending");
  const id = (await resolve(restarted, r.gateId!))!;
  await expect(resolve(restarted, r.gateId!)).rejects.toThrow(/已处理/);
  expect(db.listWorkers({ groupId: "deliver", includeReleased: true })).toHaveLength(2);
  const { cwd, access, tools, extra } = open(restarted, id);
  expect(db.getTask(id)?.baseRef).toBe(r.commitSha);
  expect(fs.readFileSync(path.join(cwd, brief), "utf8")).toBe("# Product");
  expect(access()).toBe("by-path");
  expect(access(brief)).toBe("blocked");
  expect(access(output)).toBe("allowed");
  expect(tools["pty.execCommand"]).toBeUndefined();
  expect(tools["worker.message"]).toBeUndefined();
  expect(extra["collab.askBot"]).toBeUndefined();
  expect(await tools["fs.writeFile"].execute({ filePath: brief, newContent: "wrong", reason: "越界" }, context))
    .toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
  expect(await tools["fs.writeAsset"].execute({ filePath: output, text: svg, reason: "生成设计稿" }, context))
    .toMatchObject({ status: "applied" });
  expect(finish(restarted, id).status).toBe("completed");
  const after = db.getGroupRequest(request.mailId)!;
  expect(after).toMatchObject({ state: "finished", targetTaskId: id });
  expect(db.getMailboxMessage(after.replyMailId!)?.to_addr).toBe("bot:product");
  expect(db.getTask(parent.taskId)?.round).toBe(1);
  expect(git("status", "--porcelain")).toBe("");
  expect(fs.existsSync(path.join(project, output))).toBe(false);
}, 30_000);

it.each([
  ["replacement", "missing_output"],
  ["extra", "out_of_scope"],
  ["ignored", "missing_output"],
  ["source-revoked", "permission_changed"]
])("refuses to publish a scoped handoff after %s", async (change, reason) => {
  const { hub, parent, ask, write } = await source(change);
  const request = await ask("handoff");
  await write();
  finish(hub, parent.taskId);
  const proposal = db.getGroupRequest(request.mailId)!;
  const id = (await resolve(hub, proposal.gateId!))!;
  const { tools, cwd } = open(hub, id);
  expect(await tools["fs.writeAsset"].execute({ filePath: output, text: svg, reason: "设计稿" }, context))
    .toMatchObject({ status: "applied" });
  if (change === "replacement") fs.writeFileSync(path.join(cwd, output), svg.replace('r="2"', 'r="3"'));
  if (change === "extra") fs.writeFileSync(path.join(cwd, "unexpected.md"), "unrelated");
  if (change === "source-revoked") db.removeGroupMember(change, "product");
  const exclude = path.join(project, ".git", "info", "exclude");
  const saved = fs.readFileSync(exclude);
  if (change === "ignored") fs.appendFileSync(exclude, "\n" + output + "\n");
  try {
    const result = finish(hub, id);
    expect(result.pending.at(-1)?.event).toMatchObject({ status: "failed", files: { applied: 1, reason } });
    expect(result.pending.some(e => e.event.type === "task.final_answer")).toBe(false);
    expect(git("-C", cwd, "rev-parse", "HEAD")).toBe(proposal.commitSha);
    expect(db.getGroupRequest(request.mailId)?.state).toBe("blocked");
    expect(fs.existsSync(path.join(cwd, output))).toBe(true);
  } finally {
    if (change === "ignored") fs.writeFileSync(exclude, saved);
  }
});

it.each(["reference", "read-only"])("keeps pre-approval %s denials in the receipt even when the requested brief exists", async mode => {
  const { hub, parent, handle, write, ask } = await source("early-" + mode);
  const request = await ask("handoff");
  await write();
  if (mode === "read-only") settings.update({ sandbox: { mode: "read-only" } });
  const filePath = mode === "reference" ? path.join(project, output) : output;
  expect(await handle.tools["fs.writeAsset"].execute({ filePath, text: svg, reason: "素材" }, context))
    .toMatchObject({ status: "denied", code: "READ_ONLY" });
  const result = finish(hub, parent.taskId);
  expect(result.pending.at(-1)?.event).toMatchObject({
    status: "failed", files: { reason: "read_only", applied: 1, missing: 0, outcome: "partial", dirty: true }
  });
  expect(db.db.prepare("SELECT state,reason,approval_id FROM task_file_operations WHERE attempt_id=? AND state='denied'")
    .all(handle.active.attemptId)).toEqual([{ state: "denied", reason: "read_only", approval_id: null }]);
  expect(db.getGroupRequest(request.mailId)).toMatchObject({ state: "blocked", targetTaskId: null });
  expect(fs.existsSync(path.join(project, output))).toBe(false);
  expect(fs.existsSync(path.join(handle.cwd, output))).toBe(false);
  expect(result.pending.some(e => e.event.type === "task.final_answer")).toBe(false);
});

it("binds an approved handoff to its physical checkout even when the same file name exists under another root", async () => {
  const { hub, parent, ask, write } = await source("pin-root");
  const request = await ask("handoff");
  await write();
  finish(hub, parent.taskId);
  const id = (await resolve(hub, db.getGroupRequest(request.mailId)!.gateId!))!;
  const { active } = open(hub, id);
  const other = fs.mkdtempSync(path.join(home, "other-"));
  fs.mkdirSync(path.join(other, "docs"));
  fs.writeFileSync(path.join(other, output), "unrelated");
  const tools = hub.tasks.tools.hooks().getAllSystemTools({ primary: other, extra: [] }, id, active.controller.signal);
  expect(await tools["fs.writeAsset"].execute({ filePath: output, text: svg, reason: "生成素材" }, context))
    .toMatchObject({ status: "denied" });
  expect(fs.readFileSync(path.join(other, output), "utf8")).toBe("unrelated");
  expect(finish(hub, id).pending.at(-1)?.event).toMatchObject({
    status: "failed", files: { reason: "out_of_scope", applied: 0, dirty: false }
  });
});

it("cannot promote a missing upstream file or an unrelated draft into a proposal", async () => {
  const { hub, parent, ask, handle } = await source("incomplete");
  const request = await ask("handoff");
  fs.writeFileSync(path.join(handle.cwd, "other.md"), "unrelated");
  const result = finish(hub, parent.taskId);
  expect(result.status).toBe("failed");
  expect(db.getGroupRequest(request.mailId)).toMatchObject({ state: "blocked", targetTaskId: null });
  expect(db.listDecisionGates("incomplete")).toHaveLength(0);
  expect(result.pending.some(e => e.event.type === "task.final_answer")).toBe(false);
  expect(result.pending.at(-1)?.event).toMatchObject({ type: "task.finished", files: { reason: "missing_output", dirty: true } });
});

it("replies only to the exact origin and never dispatches a new round after release", async () => {
  const { hub, parent, ask, write, handle } = await source("late");
  const msg = await ask("question");
  const child = open(hub, msg.targetTaskId);
  expect(child.tools["fs.writeFile"]).toBeUndefined();
  expect(child.tools["pty.execCommand"]).toBeUndefined();
  expect(child.extra["collab.askBot"]).toBeUndefined();
  await write();
  finish(hub, parent.taskId);
  db.releaseWorker(parent.workerId);
  const [other] = await hub.dispatch.dispatchGroupWork({ groupId: "late", mode: "task",
    targets: [db.getBot("product")!], projectPath: project, content: "其他工作", desktopOwner: "desktop" });
  const reply = child.extra["collab.replyMail"].execute!;
  const forged = db.appendMailboxMessage({ workerId: other.workerId, type: "question", to: "bot:design",
    body: "[from_bot:product][from_task:" + other.taskId + "]" });
  expect(await reply({ mailId: forged.id, body: "伪造关联" }, context)).toMatchObject({ ok: false });
  expect(await reply({ mailId: msg.mailId, body: "请重新编辑" }, context)).toMatchObject({ ok: true, wokenAskingBot: false });
  expect(await reply({ mailId: msg.mailId, body: "重复回复" }, context)).toMatchObject({ ok: false });
  expect(db.consumeGroupReplies(parent.taskId, handle.active.attemptId, "desktop")).toEqual([]);
  expect(db.consumeGroupReplies(other.taskId, hub.tasks.state.activeTasks.get(other.taskId)!.attemptId, "desktop")).toEqual([]);
  expect(await hub.dispatch.resumeGroupTask("late", db.getBot("product")!, "旧请求", parent.taskId)).toBeNull();
  expect(db.getTask(other.taskId)?.round).toBe(1);
  expect(db.listWorkers({ groupId: "late", includeReleased: true })).toHaveLength(3);
});

it.each([true, false])("tracks failed proposals before approval and only accepts a correction to that file (%s)", async corrected => {
  const { hub, parent, handle, write } = await source("correction-" + corrected);
  const rejected = await handle.tools["fs.writeAsset"].execute({ filePath: output, dataUrl: "data:bad", reason: "测试" }, context);
  expect(rejected).toMatchObject({ code: "INVALID_WRITE_PROPOSAL" });
  expect(db.listPendingApprovals()).toEqual([]);
  await write();
  if (corrected) {
    expect(await handle.tools["fs.writeAsset"].execute({ filePath: output, text: svg, reason: "纠正素材" }, context))
      .toMatchObject({ status: "applied" });
  }
  const result = finish(hub, parent.taskId);
  expect(result.pending.at(-1)?.event).toMatchObject(corrected
    ? { status: "completed", files: { outcome: "satisfied", applied: 2 } }
    : { status: "failed", files: { outcome: "partial", reason: "write_failed", applied: 1, dirty: true } });
});

it("does not restore a pending approval when the author leaves and rejoins", async () => {
  const { hub, parent, handle } = await source("rejoin");
  settings.update({ approval: { policy: "always" } });
  const pending = handle.tools["fs.writeFile"].execute({ filePath: brief, newContent: "# Product", reason: "需求" }, context);
  await vi.waitFor(() => expect(hub.tasks.approvals.hasPending(parent.taskId)).toBe(true));
  const approval = db.listPendingApprovals().find(a => a.taskId === parent.taskId)!;
  db.removeGroupMember("rejoin", "product");
  db.addGroupMember("rejoin", "product");
  expect(handle.access(brief)).toBe("blocked");
  expect(hub.tasks.approvals.resolveApproval(approval.approvalId, true)).toBe(true);
  expect(await pending).toMatchObject({ status: "denied", code: "PERMISSIONS_CHANGED" });
  expect(fs.existsSync(path.join(handle.cwd, brief))).toBe(false);
  const result = finish(hub, parent.taskId);
  expect(result.pending.at(-1)?.event).toMatchObject({
    status: "failed", files: { outcome: "blocked", reason: "permission_changed", dirty: false }
  });
  expect(result.pending.some(e => e.event.type === "task.final_answer")).toBe(false);
});

it("acknowledges only enqueued decisions from the same attempt, and keeps remote decisions untrusted", async () => {
  const { hub, parent, handle } = await source("decisions");
  const instruct = vi.spyOn(hub.instructions, "instructWorker").mockResolvedValue({} as never);
  const gate = async () => {
    const result = await handle.extra["collab.createGate"].execute!({ question: "保留草图吗？",
      options: [{ key: "start", label: "保留" }, { key: "skip", label: "跳过" }] }, context) as { gateId: string };
    return result.gateId;
  };
  expect(await resolve(hub, await gate())).toBe(parent.taskId);
  expect(instruct).toHaveBeenLastCalledWith(parent.workerId, expect.objectContaining({ desktopOwner: "desktop", source: "user" }));
  expect(await resolve(hub, await gate(), "")).toBe(parent.taskId);
  expect(instruct.mock.calls.at(-1)?.[1]).toMatchObject({ source: "coordinator" });
  expect(instruct.mock.calls.at(-1)?.[1].desktopOwner).toBeUndefined();
  instruct.mockRejectedValueOnce(new Error("queue closed"));
  expect(await resolve(hub, await gate())).toBeNull();
  const older = await gate();
  const { beginAttempt } = await import("../system/task-settlement.js");
  beginAttempt(parent.taskId, 1);
  expect(await resolve(hub, older)).toBeNull();
  expect(instruct).toHaveBeenCalledTimes(3);
});

it("invalidates a proposal even when the same recipient id re-joins before confirmation", async () => {
  const { hub, parent, ask, write } = await source("proposal-rejoin");
  const request = await ask("handoff");
  await write();
  finish(hub, parent.taskId);
  const gate = db.getGroupRequest(request.mailId)!.gateId!;
  db.removeGroupMember("proposal-rejoin", "design");
  db.addGroupMember("proposal-rejoin", "design");
  await expect(resolve(hub, gate)).rejects.toThrow(/成员/);
  expect(db.getGroupRequest(request.mailId)?.targetTaskId).toBeNull();
  expect(db.getDecisionGate(gate)?.status).toBe("pending");
});

it("recovers a write interrupted between the filesystem and its receipt without replay or downstream dispatch", async () => {
  const { parent, handle, ask } = await source("interrupted");
  const request = await ask("handoff");
  db.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE UPDATE OF state ON task_file_operations
    WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT, 'interrupted after write'); END`);
  try {
    expect(await handle.tools["fs.writeFile"].execute({ filePath: brief, newContent: "# Product", reason: "需求" }, context))
      .toMatchObject({ status: "failed", code: "WRITE_UNKNOWN" });
  } finally {
    db.db.exec("DROP TRIGGER fail_receipt");
  }
  const { prepareRecovery } = await import("../system/task-settlement.js");
  const recovering = prepareRecovery(db.getTask(parent.taskId)!)!;
  const result = recovering()!;
  expect(result.pending.at(-1)?.event).toMatchObject({
    status: "interrupted", files: { outcome: "uncertain", reason: "write_unknown", dirty: true }
  });
  expect(recovering()).toBeUndefined();
  expect(db.db.prepare(`SELECT o.state, a.file_result FROM task_file_operations o
    JOIN approvals a ON a.id=o.approval_id WHERE o.attempt_id=?`).all(handle.active.attemptId))
    .toEqual([{ state: "writing", file_result: null }]);
  expect(db.getGroupRequest(request.mailId)).toMatchObject({ state: "blocked", targetTaskId: null });
  expect(fs.readFileSync(path.join(handle.cwd, brief), "utf8")).toBe("# Product");
  expect(git("-C", handle.cwd, "rev-parse", "HEAD")).toBe(git("rev-parse", "HEAD"));
});

it("keeps question and handoff requests on the same shared branch in local groups without creating worktrees", async () => {
  settings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never", allowedWritePaths: [] } });
  const localBrief = "docs/local-brief.md";
  const localOutput = "docs/local-dialog.svg";
  const groupId = "local-shared-branch";
  db.createGroup({ id: groupId, name: groupId, projectPath: project, isolation: "local" });
  for (const id of ["product", "design"]) db.addGroupMember(groupId, id);
  const hub = host();
  const content = "新增 docs/local-brief.md";
  const msg = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", taskId: null, content });
  const [parent] = await hub.dispatch.dispatchGroupWork({
    groupId, projectPath: project, targets: [db.getBot("product")!], content, sourceMessageId: msg.id, desktopOwner: "desktop", mode: "task"
  });

  const openLocal = (id: string) => {
    const active = hub.tasks.state.activeTasks.get(id)!;
    active.started = true;
    const task = db.getTask(id)!;
    expect(task.isolation).toBe("local");
    expect(task.worktreePath).toBeNull();
    expect(task.branchName).toBeNull();
    const cwd = task.workspacePath;
    const round = db.getTaskRound(id, 1)!;
    const access = (target?: string) => hub.tasks.approvals.fileAccess(task, active.controller.signal, target);
    active.fileBaseline = captureFiles(cwd, round.deliveryContract, round.groupStepKind === "edit", access, !!round.groupRequestId);
    active.preparationStarted = round.groupStepKind !== "analysis";
    const hooks = hub.tasks.tools.hooks();
    const tools = hooks.getAllSystemTools({ primary: cwd, extra: [] }, id, active.controller.signal);
    return { cwd, access, active, tools, extra: hooks.getExtraTools!(id)! };
  };

  try {
    const handle = openLocal(parent.taskId);
    const q = await handle.extra["collab.askBot"].execute!({
      type: "question", toBot: "design", subject: "核对字段", body: "确认交互规范"
    }, context) as { ok: boolean; mailId: number; targetTaskId: string };
    expect(q.ok).toBe(true);
    const qChild = openLocal(q.targetTaskId);
    expect(qChild.tools["fs.writeFile"]).toBeUndefined();
    expect(await qChild.extra["collab.replyMail"].execute!({ mailId: q.mailId, body: "已确认" }, context))
      .toMatchObject({ ok: true });

    const req = await handle.extra["collab.askBot"].execute!({
      type: "handoff", toBot: "design", subject: "生成本地设计稿", body: "请直接写入当前分支",
      inputs: [localBrief], outputs: [localOutput]
    }, context) as { ok: boolean; mailId: number };
    expect(await handle.tools["fs.writeFile"].execute({ filePath: localBrief, newContent: "# Local", reason: "写入本地需求" }, context))
      .toMatchObject({ status: "applied" });
    expect(finish(hub, parent.taskId).status).toBe("completed");

    const proposal = db.getGroupRequest(req.mailId)!;
    expect(proposal.state).toBe("proposed");
    expect(proposal.commitSha).toBeNull();

    const childTaskId = (await resolve(hub, proposal.gateId!))!;
    const child = openLocal(childTaskId);
    expect(child.access(localBrief)).toBe("blocked");
    expect(child.access(localOutput)).toBe("allowed");
    expect(await child.tools["fs.writeAsset"].execute({ filePath: localOutput, text: svg, reason: "同分支生成素材" }, context))
      .toMatchObject({ status: "applied" });
    expect(finish(hub, childTaskId).status).toBe("completed");

    expect(fs.readFileSync(path.join(project, localBrief), "utf8")).toBe("# Local");
    expect(fs.readFileSync(path.join(project, localOutput), "utf8")).toBe(svg);
    expect(db.getGroupRequest(req.mailId)).toMatchObject({ state: "finished", targetTaskId: childTaskId });
  } finally {
    fs.rmSync(path.join(project, localBrief), { force: true });
    fs.rmSync(path.join(project, localOutput), { force: true });
  }
});

it("parks a denied local handoff before setup and rechecks its exact grant and owner on each answer", async () => {
  const { hub, parent, ask, write } = await source("denied-handoff");
  const proposal = await ask("handoff");
  await write();
  finish(hub, parent.taskId);
  const child = (await resolve(hub, db.getGroupRequest(proposal.mailId)!.gateId!))!;
  settings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "never", allowedWritePaths: [] } });
  const { TurnTiming } = await import("../context/turn-timing.js");
  const denied = async (round: number) => {
    const entry = hub.tasks.state.activeTasks.get(child)!;
    entry.started = true;
    const task = db.getTask(child)!;
    const record = db.getTaskRound(child, round)!;
    expect(record).toMatchObject({ groupRequestId: proposal.mailId, groupStepKind: "edit", desktopOwner: "desktop",
      deliveryContract: { inputs: [brief], outputs: [output] } });
    const result = await hub.tasks.preparation.run({ taskId: child, round, entry, trace: new TurnTiming(),
      executionRoot: task.worktreePath ?? project, attachmentIds: [], extraRoots: [], prompt: record.prompt });
    expect(result).toBe("waiting_input");
    expect(entry.preparationStarted).toBeFalsy();
    expect(entry.fileBaseline?.issue).toBe("policy_denied");
    expect(entry.transcript?.content).toContain("已暂停");
    hub.tasks.lifecycle.finishTask(child, "waiting_input");
    hub.tasks.state.activeTasks.delete(child);
    expect(db.getTask(child)?.status).toBe("waiting_input");
    expect(db.getGroupRequest(proposal.mailId)?.state).toBe("running");
    expect(fs.existsSync(path.join(db.getTask(child)!.worktreePath!, output))).toBe(false);
    return (owner: string) => hub.tasks.commands.routes["task.followUp"]!({
      method: "task.followUp", connection: {}, remote: false, stdio: true, clientOwner: () => owner,
      params: { taskId: child, inputReply: { round, requestId: entry.input!.requestId, answers: [{ choice: 0 }] } },
      reply: vi.fn(), reviewBotResult: vi.fn()
    });
  };
  const answer = await denied(1);
  await expect(answer("different")).rejects.toThrow(/账号/);
  await answer("desktop");
  const second = await denied(2);
  settings.update({ approval: { policy: "never", allowedWritePaths: [output] } });
  await second("desktop");
  const handle = open(hub, child);
  expect(handle.access(brief)).toBe("blocked");
  expect(handle.access(output)).toBe("allowed");
  expect(await handle.tools["fs.writeAsset"].execute({ filePath: output, text: svg, reason: "交付图稿" }, context))
    .toMatchObject({ status: "applied" });
  expect(finish(hub, child).status).toBe("completed");
  expect(db.getGroupRequest(proposal.mailId)?.state).toBe("finished");
});

it("checks workspace access on a direct group edit even with a tracking row and no named outputs", async () => {
  const groupId = "direct-edit-access";
  const target = "src/confirm-button.css";
  settings.update({ sandbox: { mode: "workspace-write" }, approval: { policy: "never", allowedWritePaths: [] } });
  db.createGroup({ id: groupId, name: groupId, projectPath: project, isolation: "local" });
  db.addGroupMember(groupId, "design");
  const hub = host();
  const content = "修复项目中按钮的布局问题，实际修改代码。禁止运行命令。";
  const msg = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", taskId: null, content });
  const [{ taskId }] = await hub.dispatch.dispatchGroupWork({ groupId, projectPath: project, targets: [db.getBot("design")!],
    content, sourceMessageId: msg.id, desktopOwner: "desktop", mode: "task" });
  const { TurnTiming } = await import("../context/turn-timing.js");
  for (const round of [1, 2]) {
    const entry = hub.tasks.state.activeTasks.get(taskId)!;
    entry.started = true;
    const record = db.getTaskRound(taskId, round)!;
    expect(record.turnIntent).toBe(round === 1 ? "edit" : "resume_edit");
    expect(record.groupStepKind).toBeUndefined();
    expect(record.deliveryContract).toBeUndefined();
    const state = await hub.tasks.preparation.run({ taskId, round, entry, trace: new TurnTiming(),
      executionRoot: project, attachmentIds: [], extraRoots: [], prompt: record.prompt });
    expect(state).toBe("waiting_input");
    expect(entry.preparationStarted).toBeFalsy();
    expect(entry.fileBaseline?.issue).toBe("policy_denied");
    hub.tasks.lifecycle.finishTask(taskId, "waiting_input");
    hub.tasks.state.activeTasks.delete(taskId);
    const answer = (owner: string) => hub.tasks.commands.routes["task.followUp"]!({
      method: "task.followUp", connection: {}, remote: false, stdio: true, clientOwner: () => owner,
      params: { taskId, inputReply: { round, requestId: entry.input!.requestId, answers: [{ choice: 0 }] } },
      reply: vi.fn(), reviewBotResult: vi.fn()
    });
    await expect(answer("different")).rejects.toThrow(/账号/);
    if (round === 2) settings.update({ approval: { policy: "never", allowedWritePaths: [target] } });
    await answer("desktop");
  }
  const current = db.getTask(taskId)!;
  const active = hub.tasks.state.activeTasks.get(taskId)!;
  expect(current.round).toBe(3);
  active.started = true;
  const access = (name?: string) => hub.tasks.approvals.fileAccess(current, active.controller.signal, name);
  expect(access(target)).toBe("allowed");
  expect(access(brief)).toBe("blocked");
  active.fileBaseline = captureFiles(project, undefined, true, access);
  expect(active.fileBaseline?.issue).toBeUndefined();
  active.preparationStarted = true;
  const tools = hub.tasks.tools.hooks().getAllSystemTools({ primary: project, extra: [] }, taskId, active.controller.signal);
  try {
    const css = ".confirm { min-width: 80px; }";
    expect(await tools["fs.writeFile"].execute({ filePath: target, newContent: css, reason: "修改按钮布局" }, context))
      .toMatchObject({ status: "applied" });
    expect(finish(hub, taskId).status).toBe("completed");
    expect(fs.readFileSync(path.join(project, target), "utf8")).toBe(css);
  } finally {
    fs.rmSync(path.join(project, target), { force: true });
  }
});

it("derives ordinary group intent and output paths from the same per-recipient instruction", async () => {
  const groupId = "direct-assignment";
  db.createGroup({ id: groupId, name: groupId, projectPath: project, isolation: "local" });
  const targets = ["product", "design"].map(id => {
    db.addGroupMember(groupId, id);
    return db.getBot(id)!;
  });
  const hub = host();
  const content = "禁止运行命令。@product 写入 docs/brief.md；@design 只读检查现有设计，不修改文件。";
  const msg = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", taskId: null, content });
  const [writer, reader] = await hub.dispatch.dispatchGroupWork({ groupId, projectPath: project, targets,
    content, sourceMessageId: msg.id, desktopOwner: "desktop", mode: "task" });
  const edit = db.getTaskRound(writer.taskId, 1)!;
  const review = db.getTaskRound(reader.taskId, 1)!;
  expect(edit).toMatchObject({ turnIntent: "edit", deliveryContract: { outputs: ["docs/brief.md"] } });
  expect(edit.rawPrompt).not.toContain("不修改文件");
  expect(review.turnIntent).not.toBe("edit");
  expect(review.deliveryContract).toBeUndefined();
  expect(review.prompt).not.toContain("写入 docs/brief.md");
  for (const record of [edit, review]) expect(record.rawPrompt).toContain("禁止运行命令");
});
