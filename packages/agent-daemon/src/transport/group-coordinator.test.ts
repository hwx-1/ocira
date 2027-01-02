import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { GroupReviewDirective, GroupSendResult } from "@myagent/protocol-sdk";
import type { WebSocket } from "ws";

// Scheduler fixtures stop before checkout. Stub only the Git object store for synthetic IDs;
// worktree-delivery-recovery.test.ts exercises the same SQL with real Git objects.
vi.mock("../sandbox/worktree-transaction.js", async importOriginal => {
  const real = await importOriginal<typeof import("../sandbox/worktree-transaction.js")>();
  return { ...real, verifiedHistory: (...args: Parameters<typeof real.verifiedHistory>) =>
    args[1] === "fixture-only" ? /^[a-d]{40}$/.test(args[3]) : real.verifiedHistory(...args) };
});

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-group-lead-"));
let db: typeof import("../db/sqlite.js").daemonDb;
let createTestRuntime: typeof import("../testing/daemon-runtime.js").createTestRuntime;
let GroupSendRpc: typeof import("./rpc/group-send.js").GroupSendRpc;
let planning: typeof import("../system/group-plan.js");
let settings: typeof import("../system/settings.js").engineSettings;
const members = ["dev", "lead", "qa", "pm"];
const rows = [
  { id: "one", botId: "dev", goal: "实现模块", work: "新增功能，不得修改 tests" },
  { id: "two", botId: "qa", goal: "测试", work: "新增测试", dependsOn: ["one"] }
];
const block = (data: unknown) => "计划\n```dispatch\n" + JSON.stringify(data) + "\n```";
beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", root);
  vi.stubEnv("DAEMON_DB_PATH", path.join(root, "isolated.db"));
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ createTestRuntime } = await import("../testing/daemon-runtime.js"));
  ({ GroupSendRpc } = await import("./rpc/group-send.js"));
  ({ engineSettings: settings } = await import("../system/settings.js"));
  planning = await import("../system/group-plan.js");
  for (const id of members) db.createBot({ id, name: id === "lead" ? "总控" : id, avatar: "Q", expertId: null,
    persona: "", preferredModelId: null, directory: path.join(root, "bots", id), projectPath: root });
}, 30_000);

afterAll(() => {
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

// The fixture deliberately stops before a checkout. Supply the same durable proof
// written by task settlement, separately from the user-visible board status.
function finish(id: string, output: string, commitSha?: string) {
  const step = db.getGroupBoardTask(id)!;
  const sha = commitSha ?? "a".repeat(40);
  const baseRef = step.planKind === "edit" ? "0".repeat(40) : sha;
  const proof = { status: "completed", evidence: "executor", delivery: "task_branch", commitSha: sha,
    revision: { parent: baseRef, tree: sha }, baseRef, baseTree: baseRef, files: { outcome: "satisfied", required: 0, missing: 0, applied: 0 } };
  db.db.prepare("UPDATE tasks SET base_ref=?,branch_name='fixture-only' WHERE id=?").run(baseRef, step.taskId);
  db.db.prepare(`UPDATE group_board_tasks SET delivery_attempt_id=(SELECT id FROM task_attempts
    WHERE task_id=? AND status='running') WHERE id=?`).run(step.taskId, id);
  const result = db.db.prepare("UPDATE task_attempts SET status='completed',operation_id=id,receipt_json=? WHERE task_id=? AND status='running'")
    .run(JSON.stringify(proof), step.taskId);
  expect(result.changes).toBe(1);
  if (step.planKind === "edit" && commitSha) {
    const attemptId = db.db.prepare("SELECT id FROM task_attempts WHERE task_id=?").get(step.taskId) as { id: string };
    const event = (value: object) => db.db.prepare("INSERT INTO task_events(task_id,event_json,created_at) VALUES (?,?,?)")
      .run(step.taskId, JSON.stringify(value), Date.now()).lastInsertRowid;
    event({ type: "worktree.committed", commitSha, attemptId: attemptId.id, changedFiles: 1, diffStat: "app.css | 1 +" });
    const seq = event({ type: "task.finished", attemptId: attemptId.id });
    db.db.prepare("UPDATE task_attempts SET receipt_seq=? WHERE id=?").run(seq, attemptId.id);
  }
  db.updateTaskStatus(step.taskId!, "completed");
  db.finishGroupBoardTask(id, "completed", output);
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(groupId: string, projectPath = root) {
  settings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never" }, execution: { groupChatAutoDispatch: true } });
  db.createGroup({ id: groupId, name: groupId, projectPath, isolation: "worktree" });
  members.forEach(id => db.addGroupMember(groupId, id));
  const hub = createTestRuntime();
  hub.terminal.keepAwake.acquire = vi.fn();
  hub.tasks.state.taskSemaphore.acquire = () => new Promise(() => {});
  const answer = vi.fn<typeof hub.discussion.runGroupChatDiscussion>(async turn => [{
    botId: "lead", botName: "总控", messageId: 20, content: turn.direction?.includes("REVIEW:") ? "REVIEW: PASS" : block(rows)
  }]);
  vi.spyOn(hub.discussion, "runGroupChatDiscussion").mockImplementation(async turn => {
    const replies = await answer(turn);
    const lead = replies.find(reply => reply.botId === turn.targets[0]?.id);
    if (turn.commitReview && lead && !turn.signal?.aborted) {
      turn.commitReview({ botId: lead.botId, content: lead.content, meta: {} });
    }
    return replies;
  });
  const handler = new GroupSendRpc(hub).routes["group.send"]!;
  const send = async (content: string, requestId = "test", owner = "desktop", extra: Record<string, unknown> = {}) => {
    let result!: GroupSendResult;
    await handler({ method: "group.send", ws: {} as WebSocket, stdio: !!owner, remote: !owner, localClient: !!owner,
      notify: vi.fn(), fail: vi.fn(), params: { groupId, content, mode: "chat", requestId, ...extra },
      clientOwner: () => owner || undefined, reply: r => { result = r as GroupSendResult; } });
    await tick();
    return result;
  };
  const tasks = () => db.listGroupBoardTasks(groupId);
  const blockReview = (reason: string, directive?: GroupReviewDirective) => answer.mockResolvedValueOnce([{
    botId: "lead", botName: "总控", messageId: 20,
    content: reason + "\nREVIEW: BLOCKED" + (directive ? " " + JSON.stringify(directive) : "")
  }]);
  return { hub, answer, send, tasks, blockReview };
}

it("routes by group identity, respects holds, and rejects invalid plans atomically", () => {
  fixture("routing");
  const group = db.getGroup("routing")!;
  const bots = members.map(id => db.getBot(id)!);
  const route = (text: string) => planning.groupRoute(group, bots, text, "chat");
  expect(route("@all 开始实现我的这个体验优化")).toMatchObject({ actionable: true, targets: [{ id: "lead" }] });
  expect(route("＠所有人开始干活")).toMatchObject({ actionable: true, targets: [{ id: "lead" }] });
  expect(route("@ 所有人 开始干活")).toMatchObject({ actionable: true, targets: [{ id: "lead" }] });
  expect(route("@所有人 先讨论，不要开工")).toMatchObject({ actionable: false, consult: true });
  expect(route("@所有人 先分析再执行").actionable).toBe(true);
  expect(route("@总控 查看进度")).toMatchObject({ actionable: false, progress: true });
  expect(route("@dev 开始你的工作")).toMatchObject({ actionable: true, targets: [{ id: "dev" }] });
  expect(route("帮我修复 a@b.com").targets[0]?.id).toBe("lead");
  group.coordinator_id = "qa";
  expect(route("@all 开始干活").targets.map(b => b.id)).toEqual(["qa"]);
  group.coordinator_id = "";
  expect(route("@all 开始干活").targets).toHaveLength(4);
  group.coordinator_id = "missing";
  expect(() => route("@all 开始干活")).toThrow("离群");
  const parse = (data: unknown) => planning.readGroupPlan(block(data), bots, bots[1]!);
  expect(parse(rows)).toHaveLength(2);
  for (const change of [{ id: "one" }, { botId: "lead" }, { botId: "unknown" }, { dependsOn: ["missing"] }]) {
    expect(() => parse([rows[0], { ...rows[1], ...change }])).toThrow();
  }
  expect(() => parse([{ ...rows[0], dependsOn: ["two"] }, rows[1]])).toThrow("循环");
});

it("links declared inputs to one producer and rejects ambiguous versions, cycles and read-only outputs", () => {
  const bots = members.map(id => db.getBot(id)!);
  const parse = (data: unknown) => planning.readGroupPlan(block(data), bots, bots[1]!);
  const author = { ...rows[0], goal: "需求说明", work: "编写设计需求", deliverables: "docs/brief.md" };
  const design = { ...rows[1], work: "绘制流程图", inputs: ["docs/brief.md"], outputs: ["assets/design.svg"], dependsOn: [] };
  const revise = { ...author, botId: "pm", id: "revision" };
  expect(parse([author, design])).toMatchObject([
    { kind: "edit", deliveryContract: { outputs: ["docs/brief.md"] } },
    { kind: "edit", dependencies: ["one"], deliveryContract: { outputs: ["assets/design.svg"] } }
  ]);
  expect(() => parse([author, revise, design])).toThrow("唯一");
  expect(() => parse([author, revise, { ...design, dependsOn: ["one", "revision"] }])).toThrow("唯一");
  expect(() => parse([{ ...author, inputs: ["assets/design.svg"] }, design])).toThrow("循环");
  for (const kind of ["analysis", "verify"]) expect(() => parse([{ ...design, kind }])).toThrow("文件交付");
  expect(planning.directedPlan("@dev 写入 docs/brief.md；@qa 读取 docs/brief.md 并新增 assets/design.svg", [bots[0]!, bots[2]!]))
    .toMatchObject([{ deliveryContract: { outputs: ["docs/brief.md"] } },
      { dependencies: ["dev"], deliveryContract: { outputs: ["assets/design.svg"] } }]);
});

it("binds one trusted local worker, gates the next on a receipt and never grants external output", async () => {
  const { hub, send, tasks, answer } = fixture("dispatch");
  const content = "@所有人 开始干活";
  expect((await send(content)).dispatches.map(d => d.botId)).toEqual(["lead"]);
  expect((await send(content)).duplicated).toBe(true);
  expect(answer).toHaveBeenCalledOnce();
  const [one, two] = tasks();
  expect(one).toMatchObject({ assigneeBotId: "dev", status: "claimed" });
  expect(two).toMatchObject({ assigneeBotId: "qa", status: "waiting_dependency", dependencyIds: [one!.id], taskId: null });
  const taskId = one!.taskId!;
  const round = db.getTaskRound(taskId, 1)!;
  expect(round.rawPrompt).not.toContain("不得修改 tests");
  expect(round.prompt).toContain("不得修改 tests");
  const signal = hub.tasks.state.activeTasks.get(taskId)!.controller.signal;
  const manager = hub.tasks.approvals;
  expect(manager.isTrustedLocalWorkspaceAttempt(db.getTask(taskId), signal)).toBe(true);
  expect(manager.isDesktopAttempt(db.getTask(taskId), signal)).toBe(false);
  const file = { taskId, summary: "write", actionType: "fs.writeFile", riskLevel: "medium", payload: { policyPath: "demo.ts" } } as const;
  expect((await manager.requestApproval(file, signal, "file")).approved).toBe(true);
  expect((await manager.requestApproval({ ...file, actionType: "pty.execCommand", payload: { command: "node check.cjs" } }, signal, "shell", true)).approved).toBe(true);
  expect((await manager.requestApproval({ ...file, payload: { externalOutput: true } }, signal, "file")).approved).toBe(false);
  settings.update({ sandbox: { mode: "read-only" } });
  expect((await manager.requestApproval(file, signal, "file")).approved).toBe(false);
  settings.update({ sandbox: { mode: "full-access" } });
  const { sourceId, threadId, version } = db.currentGroupPlan("dispatch")!;
  expect(() => db.bindGroupStep({ id: one!.id, sourceId, threadId, version }, "dispatch", "dev", "dup")).toThrow();
  expect(() => db.bindGroupStep({ id: two!.id, sourceId, threadId, version }, "dispatch", "qa", "early")).toThrow();
  expect(db.resolveGroupBoardDependencies("dispatch")).toEqual([]);
  finish(one!.id, "done");
  await Promise.all([hub.autoDispatch.coordinator.pump("dispatch"), hub.autoDispatch.coordinator.pump("dispatch")]);
  expect(tasks()[1]?.status).toBe("claimed");
  expect(db.listWorkers({ groupId: "dispatch" })).toHaveLength(2);
  expect(db.getTaskRound(tasks()[1]!.taskId!, 1)?.prompt).toContain("done");
  expect(db.deleteGroupBoardTask(one!.id)).toBe(false);
  finish(two!.id, "ok");
  await hub.autoDispatch.coordinator.pump("dispatch");
  expect(db.currentGroupPlan("dispatch")?.state).toBe("completed");
  expect(answer).toHaveBeenCalledTimes(2);
});

it("never promotes remote, stale, disabled or discussion-only turns to work", async () => {
  const { send, tasks, answer } = fixture("denied");
  await send("@all 开始干活", "remote", "");
  settings.update({ execution: { groupChatAutoDispatch: false } });
  await send("@all 开始干活", "off");
  settings.update({ execution: { groupChatAutoDispatch: true } });
  let finish!: () => void;
  answer.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve([{ botId: "lead", botName: "总控", messageId: 22, content: block(rows) }]);
  }));
  await send("@all 开始干活", "stale");
  await send("@all 只讨论，先别开工", "hold");
  finish();
  await tick();
  expect(tasks()).toEqual([]);
  expect(answer.mock.calls.at(-1)?.[0].targets.map(b => b.id)).toEqual(["lead"]);
});

it("pauses after recovery, ignores a false PASS on failure and cancels blocked descendants", async () => {
  const { send, tasks, hub } = fixture("pause");
  await send("@all 开始干活");
  const one = tasks()[0]!;
  db.finishGroupBoardTask(one.id, "failed", null, "权限不足");
  await hub.autoDispatch.coordinator.pump("pause");
  expect(db.currentGroupPlan("pause")?.state).toBe("paused");
  expect(db.getGroupMessages("pause").some(m => m.meta?.reviewVerdict === "PASS" || m.content === "验收通过")).toBe(false);
  db.transitionGroupPlan(db.currentGroupPlan("pause")!, { type: "resume" });
  createTestRuntime().autoDispatch.coordinator.recover("pause");
  expect(db.currentGroupPlan("pause")?.state).toBe("paused");
  await send("取消计划", "cancel");
  expect(db.currentGroupPlan("pause")?.state).toBe("cancelled");
  expect(tasks()[1]).toMatchObject({ status: "cancelled", taskId: null });
});

it("holds a completed predecessor until local resume and never re-runs a finished plan", async () => {
  const { hub, send, tasks, answer } = fixture("resume");
  await send("@all 开始干活");
  const initial = tasks()[0]!;
  await send("暂停计划", "pause");
  finish(initial.id, "first");
  await hub.autoDispatch.coordinator.pump("resume");
  expect(tasks()[1]?.taskId).toBeNull();
  const progress = await send("@总控 查看进度", "progress");
  expect(progress.dispatches).toEqual([]);
  const snapshot = db.getGroupMessages("resume").at(-1)!;
  expect(snapshot.content).toBe("已暂停 · 已交付 1/2");
  expect(snapshot.meta?.planProgress).toMatchObject({
    summary: snapshot.content, steps: [
      { id: initial.id, botId: "dev", status: "completed" },
      { id: tasks()[1]!.id, botId: "qa", status: "waiting_dependency" }
    ]
  });
  expect(answer).toHaveBeenCalledOnce();
  await send("@总控 继续", "noauth", "");
  expect(tasks()[1]?.taskId).toBeNull();
  await send("@总控 继续", "resume");
  expect(tasks()[0]?.taskId).toBe(initial.taskId);
  expect(tasks()[1]?.status).toBe("claimed");
  finish(tasks()[1]!.id, "second");
  await hub.autoDispatch.coordinator.pump("resume");
  await send("继续", "again");
  expect(db.currentGroupPlan("resume")?.state).toBe("completed");
  expect(db.listWorkers({ groupId: "resume" })).toHaveLength(2);
  expect(answer).toHaveBeenCalledTimes(2);
});

it("lets independent steps run concurrently and waits for every parent before a join", async () => {
  const { hub, send, tasks, answer } = fixture("join");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 30,
    content: block([rows[0], { ...rows[1], dependsOn: ["one", "three"] },
      { id: "three", botId: "pm", goal: "说明", work: "补充说明" }]) }]);
  await send("@所有人 开始干活");
  expect(tasks().filter(r => r.taskId)).toHaveLength(2);
  for (const id of ["dev", "pm"]) {
    finish(tasks().find(r => r.assigneeBotId === id)!.id, id);
    await hub.autoDispatch.coordinator.pump("join");
    expect(tasks().find(r => r.assigneeBotId === "qa")?.status).toBe(id === "dev" ? "waiting_dependency" : "claimed");
  }
});

it("does not advance or accept a board status without a matching executor receipt", async () => {
  const { hub, tasks, send, answer } = fixture("missing-proof");
  await send("@all 开始干活");
  db.finishGroupBoardTask(tasks()[0]!.id, "completed", "我说已经完成");
  await hub.autoDispatch.coordinator.pump("missing-proof");
  expect(tasks()[1]?.taskId).toBeNull();
  expect(db.currentGroupPlan("missing-proof")?.state).toBe("paused");
  expect(answer).toHaveBeenCalledOnce();
});

it("does not substitute a different recipient for a misspelled @mention", async () => {
  const { send, tasks, answer } = fixture("unknown");
  await expect(send("@ghost 开始干活")).rejects.toThrow("没有找到被点名");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(0);
});

it("keeps the lead first with a manual selection, constrains the roster and prevents a fast-path bypass", async () => {
  const { send, hub, tasks, answer } = fixture("selection");
  const result = await send("@all 开始干活", "start", "desktop", { mode: "task", targetBotIds: ["dev", "qa"] });
  expect(result.dispatches.map(r => r.botId)).toEqual(["lead"]);
  expect(answer.mock.calls[0]![0].direction).not.toContain('"id":"pm"');
  await expect(send("@qa 开始干活", "fast", "desktop", { mode: "task" })).rejects.toThrow("前置任务");
  expect(tasks()[1]?.taskId).toBeNull();
  expect(db.listWorkers({ groupId: "selection" })).toHaveLength(1);
  await send("@总控，暂停计划", "pause");
  expect(db.currentGroupPlan("selection")?.state).toBe("paused");
  hub.autoDispatch.coordinator.forget("selection");
});

it("allows at most one bounded correction, never dispatching a partial plan", async () => {
  const { send, tasks, answer } = fixture("bad-plan");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
    content: block([rows[0], { ...rows[1], dependsOn: ["unknown"] }]) }]);
  await send("@所有人 开始干活");
  expect(answer).toHaveBeenCalledTimes(2);
  expect(answer.mock.calls[1]?.[0].deadlineMs).toBeLessThanOrEqual(180_000);
  expect(tasks()).toHaveLength(2);
  expect(tasks()[1]?.status).toBe("waiting_dependency");

  const repeated = fixture("bad-again");
  repeated.answer.mockResolvedValue([{ botId: "lead", botName: "总控", messageId: 21,
    content: block([rows[0], { ...rows[1], botId: "missing" }]) }]);
  await repeated.send("@all 开始干活");
  expect(repeated.answer).toHaveBeenCalledTimes(2);
  expect(repeated.tasks()).toEqual([]);
});

it("distinguishes text analysis and edits and checks the assigned expert before worker creation", async () => {
  const { answer, send, tasks } = fixture("types");
  const text = { ...rows[0], kind: "analysis", work: "整理边界，只需文字交付", goal: "分析需求" };
  const edit = { ...rows[1], work: "新增 test.cjs 并运行测试" };
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 22, content: block([text, edit]) }]);
  await send("@all 开始实现项目功能");
  expect(tasks().map(t => t.planKind)).toEqual(["analysis", "edit"]);
  expect(db.getTaskRound(tasks()[0]!.taskId!, 1)).toMatchObject({ turnIntent: "default", groupStepKind: "analysis" });
  const bots = members.map(id => db.getBot(id)!);
  const audit = { ...bots[0]!, expert_id: "expert-security-auditor" };
  expect(() => planning.checkAssignment(audit, "edit")).toThrow(/写入能力|专家不可用/);
  expect(() => planning.checkAssignment(audit, "verify")).toThrow(/终端能力|专家不可用/);
});

it("does not execute a proposal awaiting confirmation, even with a dispatch block", async () => {
  const { send, tasks, answer } = fixture("hold-plan");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
    content: "@dev 是否现在执行？\n" + block(rows).replace("计划", "") }]);
  await send("@所有人 开始干活");
  expect(answer).toHaveBeenCalledOnce();
  expect(tasks()).toEqual([]);
});

it("never promotes ambiguous or truncated dispatch blocks into an assignment by mention", async () => {
  for (const [groupId, content] of [
    ["duplicate-dispatch", "@dev " + block(rows) + "\n" + block([rows[0]])],
    ["incomplete-dispatch", "@dev " + block(rows).slice(0, -3)]
  ] as const) {
    const { send, tasks, answer } = fixture(groupId);
    answer.mockResolvedValue([{ botId: "lead", botName: "总控", messageId: 20, content }]);
    await send("开始执行");
    expect(answer).toHaveBeenCalledTimes(2);
    expect(tasks()).toEqual([]);
  }
});

it("fails a managed edit with no file delivery even when its transcript claims success", async () => {
  const { send, tasks, answer } = fixture("no-change");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
    content: block([{ ...rows[0], kind: "edit" }, rows[1]]) }]);
  await send("@all 开始干活");
  const { settleAttempt, pendingAttemptId } = await import("../system/task-settlement.js");
  const task = db.getTask(tasks()[0]!.taskId!)!;
  const receipt = settleAttempt(task, { status: "completed", attemptId: pendingAttemptId(task.id),
    transcript: { content: "已完成代码修改并验证。" }, commit: false });
  expect(receipt?.status).toBe("failed");
  expect(receipt?.error).toContain("未取得相对于任务基线的新提交");
  expect(tasks()[1]?.taskId).toBeNull();
});

it("reports the exact Git delivery for a CLI edit without daemon tool calls", async () => {
  const { send, tasks, answer, hub } = fixture("cli-proof");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
    content: block([{ ...rows[0], kind: "edit" }]) }]);
  await send("@all 开始干活");
  const step = tasks()[0]!;
  const taskId = step.taskId!;
  const { pendingAttemptId } = await import("../system/task-settlement.js");
  const attemptId = pendingAttemptId(taskId)!;
  finish(step.id, "已新增文件");
  const event = (data: object) => db.db.prepare("INSERT INTO task_events(task_id,event_json,created_at) VALUES (?,?,?)")
    .run(taskId, JSON.stringify(data), Date.now()).lastInsertRowid;
  const proof = { type: "worktree.committed", commitSha: "a".repeat(40), attemptId, changedFiles: 2, diffStat: "paste.cjs | 3 +++" };
  expect(db.validGroupDelivery(tasks()[0]!)).toBe(false);
  event(proof);
  event({ ...proof, attemptId: "other", changedFiles: 99 });
  event({ ...proof, commitSha: "b".repeat(40), changedFiles: 42 });
  const seq = event({ type: "task.finished", attemptId });
  db.db.prepare("UPDATE task_attempts SET receipt_seq=? WHERE id=?").run(seq, attemptId);
  expect(db.groupStepReceipt(taskId)).toMatchObject({ changedFiles: 2, diffStat: proof.diffStat });
  await hub.autoDispatch.coordinator.pump("cli-proof");
  const request = answer.mock.calls.at(-1)![0].userContent;
  expect(request).toContain(proof.diffStat);
  expect(request).not.toMatch(/untouched|noRecordedActions|retryablePlanningFailure/);
  expect(db.currentGroupPlan("cli-proof")?.state).toBe("completed");
});

it.each([
  ["quoted", "lead", "不能给出 REVIEW: PASS"],
  ["conflict", "lead", "REVIEW: BLOCKED\nREVIEW: PASS"],
  ["wrong-bot", "qa", "REVIEW: PASS"]
])("does not accept an ambiguous or unauthorized verdict (%s)", async (name, botId, content) => {
  const { send, tasks, answer, hub } = fixture(name);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20, content: block([rows[0]]) }]);
  await send("@all 开始干活");
  finish(tasks()[0]!.id, "执行结果");
  answer.mockResolvedValueOnce([{ botId, botName: botId, messageId: 21, content }]);
  await hub.autoDispatch.coordinator.pump(name);
  expect(db.currentGroupPlan(name)?.state).toBe("paused");
});

it("sends a document-only correction to the current worker and downstream steps without creating new work", async () => {
  const { hub, send, tasks, answer } = fixture("steer-document");
  await send("@all 开始实现多会话功能", "start");
  const id = tasks()[0]!.taskId!;
  const note = "请沿用已复核的原排查报告，补齐首页直接 blur 的入口。仅按原分工交付文档，不修改业务代码，不合并或推送。";
  await send(note, "scope");
  expect(hub.tasks.state.activeTasks.get(id)?.groupSteering).toEqual([note]);
  expect(db.currentGroupPlan("steer-document")?.guidance).toEqual([expect.objectContaining({ content: note })]);
  expect(db.listWorkers({ groupId: "steer-document" })).toHaveLength(1);
  expect(answer).toHaveBeenCalledTimes(1);
});

it("allows mid-run direction adjustments during an active plan and propagates guidance to running and downstream steps", async () => {
  const { hub, send, tasks, answer } = fixture("mid-run-steer");
  await send("@all 开始实现多会话功能", "start");
  const [one, two] = tasks();
  expect(one).toMatchObject({ assigneeBotId: "dev", status: "claimed" });
  expect(two).toMatchObject({ assigneeBotId: "qa", status: "waiting_dependency", taskId: null });

  // Emits structured planSteps metadata on the coordinator plan system message.
  const planMsg = db.getGroupMessages("mid-run-steer", 20).find(m => m.content.startsWith("总控计划 · "));
  expect(planMsg?.meta?.planSteps).toEqual([
    expect.objectContaining({ id: one!.id, botId: "dev", title: "实现模块" }),
    expect.objectContaining({ id: two!.id, botId: "qa", title: "测试" })
  ]);

  // Mid-run adjustment while dev is still running (no need to wait for bots to finish).
  await send("先不要改后端协议，一期只做前端本地会话", "adjust-1");
  const activeEntry = hub.tasks.state.activeTasks.get(one!.taskId!);
  expect(activeEntry?.groupSteering).toEqual(["先不要改后端协议，一期只做前端本地会话"]);
  expect(db.currentGroupPlan("mid-run-steer")?.guidance).toEqual([
    expect.objectContaining({ content: "先不要改后端协议，一期只做前端本地会话" })
  ]);
  const steerNotice = db.getGroupMessages("mid-run-steer", 20).find(m => m.meta?.planSteer === true);
  expect(steerNotice?.content).toContain("dev");
  expect(steerNotice?.content).toContain("后续 1 项待执行步骤");

  // Remote client cannot steer a local active plan.
  await send("远程覆盖方向", "remote-adjust", "");
  expect(activeEntry?.groupSteering).toEqual(["先不要改后端协议，一期只做前端本地会话"]);

  // Direct steering of a currently running bot in task mode works without spawning a duplicate worker.
  await send("@dev 样式参考左侧导航", "direct-steer", "desktop", { mode: "task" });
  expect(activeEntry?.groupSteering).toEqual([
    "先不要改后端协议，一期只做前端本地会话",
    "@dev 样式参考左侧导航"
  ]);
  expect(db.listWorkers({ groupId: "mid-run-steer" })).toHaveLength(1);

  // Downstream step receives the mid-run direction adjustment when dispatched, and final review sees it too.
  finish(one!.id, "done");
  await hub.autoDispatch.coordinator.pump("mid-run-steer");
  const qaStep = tasks()[1]!;
  expect(qaStep.status).toBe("claimed");
  expect(db.getTaskRound(qaStep.taskId!, 1)?.prompt).toContain("先不要改后端协议，一期只做前端本地会话");

  finish(qaStep.id, "verified");
  await hub.autoDispatch.coordinator.pump("mid-run-steer");
  expect(answer.mock.calls.at(-1)?.[0].userContent).toContain("先不要改后端协议，一期只做前端本地会话");
  expect(db.currentGroupPlan("mid-run-steer")?.state).toBe("completed");
});

it("steers running workers directly in non-coordinator groups while keeping questions read-only", async () => {
  const { hub, send, answer } = fixture("no-lead-steer");
  db.db.prepare("UPDATE groups SET coordinator_id = '' WHERE id = ?").run("no-lead-steer");
  answer.mockClear();

  // Start a direct parallel task for dev.
  const dispatched = await send("@dev 实现配置页", "go", "desktop", { mode: "task" });
  const taskId = dispatched.dispatches[0]!.taskId;
  expect(taskId).toBeTruthy();

  // Sending a follow-up direction in chat mode steers the running dev task immediately.
  await send("顺便加上深色主题支持", "steer-chat");
  expect(hub.tasks.state.activeTasks.get(taskId)?.groupSteering).toEqual(["顺便加上深色主题支持"]);
  expect(answer).not.toHaveBeenCalled();

  // Sending a question does not steer the running task; it runs read-only chat discussion instead.
  await send("@dev 你现在改了哪些文件？", "question-chat");
  expect(hub.tasks.state.activeTasks.get(taskId)?.groupSteering).toEqual(["顺便加上深色主题支持"]);
  expect(answer).toHaveBeenCalledOnce();
});

it("does not block idle members whose steps in a paused or executing plan are already finished", async () => {
  const { hub, send, tasks } = fixture("finished-member");
  await send("@all 开始干活", "start");
  const [one, two] = tasks();
  expect(one?.assigneeBotId).toBe("dev");
  expect(two?.assigneeBotId).toBe("qa");

  // Complete dev's step while qa is still waiting/running -> dev is now idle and can be @-dispatched directly.
  finish(one!.id, "dev finished");
  await hub.autoDispatch.coordinator.pump("finished-member");
  const verification = tasks()[1]!;
  expect(verification.status).toBe("claimed");
  db.updateTaskStatus(verification.taskId!, "failed");
  expect(db.finishGroupBoardTask(two!.id, "failed", null, "验证失败")?.status).toBe("failed");
  await hub.autoDispatch.coordinator.pump("finished-member");
  expect(db.currentGroupPlan("finished-member")?.state).toBe("paused");

  // Even though dev & qa appear on the paused plan with completed/failed steps, neither is working.
  const devDirect = await send("@dev 修复按钮布局", "dev-after-pause", "desktop", { mode: "task" });
  expect(devDirect.mode).toBe("task");
  expect(devDirect.dispatches[0]?.taskId).toBeTruthy();

  // Staying in chat mode and issuing an explicit execution command auto-switches to task mode.
  const qaAuto = await send("@qa 启动应用并验证按钮布局", "qa-auto-task", "desktop", { mode: "chat" });
  expect(qaAuto.mode).toBe("task");
  expect(qaAuto.dispatches[0]?.botId).toBe("qa");
  expect(qaAuto.dispatches[0]?.taskId).toBeTruthy();
});

it("auto-switches between discussion and immediate execution and supersedes stale paused plans", async () => {
  const { hub, send, tasks, answer } = fixture("auto-mode-switch");
  // Non-coordinator group: staying in chat mode and saying "开始执行实现吧" auto-promotes to task mode.
  db.db.prepare("UPDATE groups SET coordinator_id = '' WHERE id = ?").run("auto-mode-switch");
  answer.mockClear();

  const promoted = await send("@dev 开始执行实现吧", "auto-go", "desktop", { mode: "chat" });
  expect(promoted.mode).toBe("task");
  expect(promoted.dispatches[0]).toMatchObject({ botId: "dev", taskId: expect.any(String) });
  expect(answer).not.toHaveBeenCalled();

  // Staying in task mode and asking a discussion question auto-downgrades to chat mode.
  const downgraded = await send("@qa 这个方案有什么风险", "auto-chat", "desktop", { mode: "task" });
  expect(downgraded.mode).toBe("chat");
  expect(answer).toHaveBeenCalledOnce();

  // Remote or autoDispatch=false never auto-promotes chat to task.
  const remoteChat = await send("@pm 开始执行实现吧", "remote-go", "", { mode: "chat" });
  expect(remoteChat.mode).toBe("chat");
  settings.update({ execution: { groupChatAutoDispatch: false } });
  const offChat = await send("@pm 开始执行实现吧", "off-go", "desktop", { mode: "chat" });
  expect(offChat.mode).toBe("chat");
  settings.update({ execution: { groupChatAutoDispatch: true } });

  // Free the directly dispatched dev before reusing it in the coordinated phase.
  const direct = db.findGroupBoardTaskByTaskId(promoted.dispatches[0]!.taskId)!;
  expect(direct).toMatchObject({ status: "claimed", claimedByBotId: "dev" });
  finish(direct.id, "直接派发的任务已完成");
  // Coordinator group with a stale paused plan (has failed + waiting steps): "@all 开始进行实现" auto-resumes it without repeating completed work.
  db.db.prepare("UPDATE groups SET coordinator_id = 'lead' WHERE id = ?").run("auto-mode-switch");
  await send("@all 开始干活", "plan-1");
  const firstStep = tasks().find(row => row.planSourceId === db.currentGroupPlan("auto-mode-switch")?.sourceId)!;
  expect(firstStep.status).toBe("claimed");
  db.updateTaskStatus(firstStep.taskId!, "failed");
  expect(db.finishGroupBoardTask(firstStep.id, "failed", null, "失败")?.status).toBe("failed");
  await hub.autoDispatch.coordinator.pump("auto-mode-switch");
  expect(db.currentGroupPlan("auto-mode-switch")?.state).toBe("paused");

  await send("@all 开始进行实现", "plan-2");
  expect(db.currentGroupPlan("auto-mode-switch")?.state).toBe("executing");
  expect(tasks().filter(t => t.status === "claimed")).toHaveLength(1);
});

it("materializes coordinator @member prose dispatch into real board tasks and live execution", async () => {
  const { send, tasks, answer } = fixture("coord-mention-dispatch");
  // Coordinator forgets ```dispatch block on both initial reply and retry, and writes prose "@dev 请优先完成..."
  answer.mockResolvedValue([
    { botId: "lead", botName: "总控", messageId: 40, content: "@dev 请优先完成归属规则确认并推进实现，不重复已完成设计。" }
  ]);
  await send("@all 开始进行实现", "go-prose");
  expect(answer).toHaveBeenCalledTimes(2);
  expect(db.currentGroupPlan("coord-mention-dispatch")?.state).toBe("executing");
  expect(tasks()).toMatchObject([{ assigneeBotId: "dev", status: "claimed" }]);
  expect(tasks()[0]?.taskId).toBeTruthy();
});

const blocked = "### 剩余阻塞\n在 900px 和 620px 下左侧工具区仍会上移。需消除工具区回弹并完成复测后放行。无需重复开发已完成的功能。";
const instruction = "那你就开始消除工具区回弹，确保停止前后整个操作区布局稳定";

async function reviewedPlan(groupId: string, reason = blocked,
  directive?: (edit: string, verify: string) => GroupReviewDirective) {
  const test = fixture(groupId);
  const { hub, answer, send, tasks } = test;
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20, content: block([
    { ...rows[0], kind: "edit", goal: "调整停止按钮" }, { ...rows[1], kind: "verify", goal: "验证布局" }
  ]) }]);
  const plan = await send("开始实现停止按钮", "original");
  finish(tasks()[0]!.id, "停止按钮已就位", "a".repeat(40));
  await hub.autoDispatch.coordinator.pump(groupId);
  finish(tasks()[1]!.id, "发送键未移动，工具区回弹", "b".repeat(40));
  test.blockReview(reason, directive?.(tasks()[0]!.id, tasks()[1]!.id));
  await hub.autoDispatch.coordinator.pump(groupId);
  expect(db.currentGroupPlan(groupId)).toMatchObject({ sourceId: plan.messageId, state: "paused" });
  expect(db.getGroupMessages(groupId).at(-1)?.meta).toMatchObject({ reviewBlocked: true });
  answer.mockClear();
  return { ...test, planId: plan.messageId };
}

it.each(["开始", "开始吧", "继续", "@总控，开始", instruction])("dispatches only repair and retest on a single go-ahead (%s)", async command => {
  const groupId = "review-repair-" + command;
  const { send, hub, answer, tasks, planId } = await reviewedPlan(groupId);
  const prior = tasks();
  const receipt = await send(command, "resume");
  expect(receipt.intent).toBe("direct");
  expect(answer).not.toHaveBeenCalled();
  expect(db.currentGroupPlan(groupId)).toMatchObject({ state: "executing", sourceId: planId, reviewCount: 1 });
  expect(tasks().slice(0, 2)).toEqual(prior);
  const [, , repair, verify] = tasks();
  expect(repair).toMatchObject({ status: "claimed", planKind: "edit", assigneeBotId: "dev", dependencyIds: [prior[1]!.id] });
  expect(verify).toMatchObject({ status: "waiting_dependency", planKind: "verify", assigneeBotId: "qa", dependencyIds: [repair!.id] });
  expect(db.groupDependencyCommits(repair!.taskId!)).toEqual(["b".repeat(40)]);
  const prompt = db.getTaskRound(repair!.taskId!, 1)!.prompt;
  expect(prompt).toContain("900px 和 620px");
  expect(prompt).toContain("不重复开发");
  if (command === instruction) expect(prompt).toContain(instruction);
  expect((await send(command, "resume")).duplicated).toBe(true);
  await send("开始", "duplicate");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(4);
  expect(hub.tasks.state.activeTasks.get(repair!.taskId!)?.groupSteering ?? []).toEqual([]);
  finish(repair!.id, "已修复回弹", "c".repeat(40));
  await hub.autoDispatch.coordinator.pump(groupId);
  const retest = tasks()[3]!;
  expect(retest.status).toBe("claimed");
  expect(db.groupDependencyCommits(retest.taskId!)).toEqual(["c".repeat(40)]);
  expect(db.getTaskRound(retest.taskId!, 1)?.prompt).toContain("已修复回弹");
  finish(retest.id, "实测 900px 和 620px 偏移均为 0px", "c".repeat(40));
  await hub.autoDispatch.coordinator.pump(groupId);
  expect(answer).toHaveBeenCalledOnce();
  expect(answer.mock.calls[0]![0].userContent).toContain("偏移均为 0px");
  expect(db.currentGroupPlan(groupId)).toMatchObject({ state: "completed", sourceId: planId, reviewCount: 2 });
  await send("开始", "after-pass");
  expect(tasks()).toHaveLength(4);
});

it.each(["没有回归证据，仅需复测 900px 和 620px。", "已修复工具区回弹，但缺少 620px 验证证据。"])("only verifies when the missing item is evidence (%s)", async reason => {
  const { send, tasks, answer } = await reviewedPlan("retest-" + reason, reason);
  await send("开始", "again");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(3);
  expect(tasks()[2]).toMatchObject({ planKind: "verify", assigneeBotId: "qa", status: "claimed" });
});

it("resumes legacy reviews after restart and progress checks without using another conversation's requests", async () => {
  const groupId = "legacy";
  const { send, tasks, answer, hub, planId } = await reviewedPlan(groupId);
  const last = db.getGroupMessages(groupId).at(-1)!;
  db.db.prepare("UPDATE group_messages SET meta=json_remove(meta, '$.reviewBlocked'), content=? WHERE id=?")
    .run("总控未确认验收通过，已保留全部交付。发送「继续」重新验收。", last.id);
  hub.autoDispatch.coordinator.forget(groupId);
  hub.autoDispatch.coordinator.recover(groupId);
  const other = db.createGroupThread({ groupId, id: "other-thread", title: "独立新需求" });
  await send("先讨论新功能，不要开工", "other", "desktop", { threadId: other.id });
  await send("查看进度", "progress");
  answer.mockClear();
  await send("开始", "resume");
  expect(answer).not.toHaveBeenCalled();
  expect(db.currentGroupPlan(groupId, other.id)).toBeUndefined();
  expect(tasks()[2]).toMatchObject({ status: "claimed", planKind: "edit", planSourceId: planId });
});

it("keeps a matching correction that an older client had mistaken for discussion", async () => {
  const groupId = "legacy-correction";
  const { send, tasks, answer, planId } = await reviewedPlan(groupId);
  const earlier = db.appendGroupMessage({ groupId, sender: "user", authorId: "desktop", botId: null,
    kind: "text", taskId: null, content: instruction, meta: { mode: "chat", intent: "discussion", editState: "discussion" } });
  db.appendGroupMessage({ groupId, sender: "bot", botId: "lead", kind: "text", taskId: null,
    content: "本轮仅限讨论，确认后开始修复。", meta: { replyToId: earlier.id } });
  await send("开始吧", "start");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()[2]).toMatchObject({ status: "claimed", planKind: "edit", planSourceId: planId, dependencyIds: [tasks()[1]!.id] });
  expect(db.currentGroupPlan(groupId)?.guidance).toMatchObject([{ messageId: earlier.id, content: instruction }]);
  expect(db.getTaskRound(tasks()[2]!.taskId!, 1)?.prompt).toContain(instruction);
});

it("does not promote a different user's discussion into a correction", async () => {
  const groupId = "separate-owner";
  const { send, answer, planId } = await reviewedPlan(groupId);
  db.appendGroupMessage({ groupId, sender: "user", authorId: "other", botId: null,
    kind: "text", taskId: null, content: instruction, meta: { mode: "chat", intent: "discussion" } });
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 32, content: "请明确本次范围？" }]);
  await send("开始", "start");
  expect(answer).toHaveBeenCalledOnce();
  expect(db.currentGroupPlan(groupId)).toMatchObject({ state: "paused", sourceId: planId, guidance: [] });
});

it("treats simultaneous go-aheads as a single correction and reuses its latest verified commit on another blocked review", async () => {
  const groupId = "multiple-corrections";
  const { send, tasks, hub, answer, blockReview } = await reviewedPlan(groupId);
  await Promise.all([send("开始", "start1"), send("开始", "start2")]);
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(4);
  finish(tasks()[2]!.id, "修复第一次复测发现的问题", "c".repeat(40));
  await hub.autoDispatch.coordinator.pump(groupId);
  finish(tasks()[3]!.id, "还缺 480px 验证", "d".repeat(40));
  blockReview("仅需复测 480px。");
  await hub.autoDispatch.coordinator.pump(groupId);
  await send("继续", "retest-only");
  expect(tasks()).toHaveLength(5);
  const verification = tasks()[4]!;
  expect(verification).toMatchObject({ status: "claimed", planKind: "verify", dependencyIds: [tasks()[3]!.id] });
  expect(db.groupDependencyCommits(verification.taskId!)).toEqual(["d".repeat(40)]);
  expect(answer).toHaveBeenCalledOnce();
});

it("does not reuse a blocked review for an unrelated request", async () => {
  const groupId = "new-scope";
  const { send, tasks, answer, planId } = await reviewedPlan(groupId);
  const next = await send("开始复测登录流程", "other");
  expect(answer).toHaveBeenCalledOnce();
  expect(db.currentGroupPlan(groupId)?.sourceId).toBe(next.messageId);
  expect(db.getGroupPlanBySource(groupId, planId)?.state).toBe("cancelled");
  expect(tasks()[2]?.dependencyIds).toEqual([]);
});

it("requests a concrete assignment instead of reviewing the same evidence when a blocked reply has no body", async () => {
  const groupId = "empty-review";
  const { send, answer, tasks, planId } = await reviewedPlan(groupId, "");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 32, content: block([
    { ...rows[0], goal: "核对未通过项", work: "仅复现上次的问题", kind: "verify" }
  ]) }]);
  await send("开始", "resume");
  expect(answer).toHaveBeenCalledOnce();
  expect(answer.mock.calls[0]![0].direction).toContain("系统会接续原交付");
  expect(tasks()[2]).toMatchObject({ planSourceId: planId, planKind: "verify", dependencyIds: [tasks()[1]!.id] });
});

it("never grants a review continuation from a question, remote turn or disabled auto-dispatch", async () => {
  const { send, tasks } = await reviewedPlan("restricted");
  await send("开始？", "question");
  await send("开始", "remote", "");
  settings.update({ execution: { groupChatAutoDispatch: false } });
  await send("继续", "off");
  expect(tasks()).toHaveLength(2);
  expect(db.currentGroupPlan("restricted")?.state).toBe("paused");
});

it("waits for an actual decision without asking the lead to repeat its question", async () => {
  const { send, tasks, answer, planId } = await reviewedPlan("needs-choice", "请确认修复方式，选择 A 或 B？");
  await send("开始", "start");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(2);
  expect(db.currentGroupPlan("needs-choice")).toMatchObject({ sourceId: planId, state: "paused" });
  expect(db.getGroupMessages("needs-choice").at(-1)?.content).toContain("请直接说明决定");
  await send("选 A，开始", "choice");
  expect(answer).toHaveBeenCalledOnce();
  expect(answer.mock.calls[0]![0].direction).toContain("选 A，开始");
  expect(tasks()[2]).toMatchObject({ planSourceId: planId, dependencyIds: [tasks()[1]!.id] });
});

it("checks out the reviewed work for the fix and the new commit for retest without touching the main worktree", async () => {
  const project = path.join(root, "repo");
  fs.mkdirSync(project);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@invalid");
  git("commit", "-qm", "initial", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  const groupId = "git-retest";
  const { send, blockReview, tasks, answer, hub } = fixture(groupId, project);
  const { captureFiles } = await import("../delivery/evidence.js");
  hub.autoDispatch.scheduleBoardAutoDispatch = vi.fn();
  hub.events.scheduleRowsChanged = vi.fn();
  hub.events.emit = vi.fn();
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 10, content: block([
    { ...rows[0], kind: "edit", work: "实现停止按钮", outputs: ["layout.css"] },
    { ...rows[1], kind: "verify", work: "运行布局验证" }
  ]) }]);
  const run = async (index: number, expected: string, change?: string) => {
    const id = tasks()[index]!.taskId!;
    const { worktreePath: cwd } = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
    const task = db.getTask(id)!;
    const active = hub.tasks.state.activeTasks.get(id)!;
    const round = db.getTaskRound(id, 1)!;
    const file = path.join(cwd, "layout.css");
    expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").toBe(expected);
    const fileBaseline = captureFiles(cwd, round.deliveryContract, round.groupStepKind === "edit",
      target => hub.tasks.approvals.fileAccess(task, active.controller.signal, target));
    if (change) fs.appendFileSync(file, change);
    const receipt = hub.tasks.receipts.recordOutcome(task, {
      status: "completed", instructionId: hub.workers.workerCurrentInstruction.get(task.workerId!),
      attemptId: active.attemptId, commit: true, fileBaseline,
      transcript: { content: change ? "已提交样式" : "已实测工具区布局", publish: true, sourceNodeId: "execute" }
    });
    expect(receipt?.status).toBe("completed");
    expect(db.validGroupDelivery(tasks()[index]!)).toBe(true);
    await hub.autoDispatch.coordinator.pump(groupId);
  };
  const first = ".stop { width: 38px; }\n";
  const fix = ".actions { width: 82px; }\n";
  await send("开始实现停止按钮", "original");
  await run(0, "", first);
  blockReview(blocked);
  await run(1, first);
  await send("开始", "fix");
  await run(2, first, fix);
  await run(3, first + fix);
  expect(db.currentGroupPlan(groupId)?.state).toBe("completed");
  expect(git("rev-parse", "HEAD")).toBe(base);
  expect(git("status", "--porcelain")).toBe("");
}, 15_000);

it("rejects changes made during read-only verification before committing or unlocking the next step", async () => {
  const project = path.join(root, "dirty-verify");
  fs.mkdirSync(project);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  git(project, "init", "-q", "-b", "main");
  git(project, "config", "user.name", "Test");
  git(project, "config", "user.email", "test@invalid");
  git(project, "commit", "-qm", "initial", "--allow-empty");
  const groupId = "verification-cannot-edit";
  const { send, tasks, answer, hub } = fixture(groupId, project);
  hub.autoDispatch.scheduleBoardAutoDispatch = vi.fn();
  hub.events.scheduleRowsChanged = vi.fn();
  hub.events.emit = vi.fn();
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 10, content: block([
    { ...rows[0], kind: "verify", goal: "验证", work: "运行布局验证" }, rows[1]
  ]) }]);
  await send("开始验证工具区", "original");
  const id = tasks()[0]!.taskId!;
  const { worktreePath } = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
  const task = db.getTask(id)!;
  fs.writeFileSync(path.join(worktreePath, "surprise.css"), "body {}");
  const receipt = hub.tasks.receipts.recordOutcome(task, {
    status: "completed", instructionId: hub.workers.workerCurrentInstruction.get(task.workerId!),
    attemptId: hub.tasks.state.activeTasks.get(id)!.attemptId, commit: true,
    transcript: { content: "验证通过", publish: true, sourceNodeId: "execute" }
  });
  expect(receipt?.status).toBe("failed");
  expect(receipt?.error).toContain("只读");
  expect(git(worktreePath, "rev-parse", "HEAD")).toBe(task.baseRef);
  expect(git(worktreePath, "status", "--porcelain")).toContain("surprise.css");
  expect(tasks()[0]?.status).toBe("failed");
  expect(tasks()[1]?.taskId).toBeNull();
}, 15_000);

it("resumes a structured review after all transition and Bot messages are gone", async () => {
  const groupId = "history-independent";
  const { send, tasks, answer, hub, planId } = await reviewedPlan(groupId, "Opaque text.", (editStepId, verifyStepId) => ({
    action: "work", items: [{ editStepId, verifyStepId, issue: "Only the tools shift at 620px" }]
  }));
  const plan = db.currentGroupPlan(groupId)!;
  const reply = db.getGroupMessages(groupId).find(m => m.id === plan.lastReview?.messageId)!;
  expect(reply.content).toBe("Opaque text.");
  expect(reply.meta?.reviewVerdict).toBe("BLOCKED");
  expect(JSON.stringify(reply)).not.toContain("editStepId");
  db.db.prepare("DELETE FROM group_messages WHERE group_id=? AND sender<>'user'").run(groupId);
  hub.autoDispatch.coordinator.forget(groupId);
  hub.autoDispatch.coordinator.recover(groupId);
  await send("开始", "start");
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(4);
  expect(tasks()[2]).toMatchObject({ planSourceId: planId, status: "claimed", planKind: "edit", assigneeBotId: "dev" });
  expect(tasks()[2]?.instruction).toContain("Only the tools shift at 620px");
});

it("does not approve a broader job when the original verifier is outside the user's selection", async () => {
  const groupId = "restricted-roster";
  const { send, tasks, answer } = await reviewedPlan(groupId, "应修复，但机器结论只缺验证。", (_, verifyStepId) => ({
    action: "work", items: [{ verifyStepId, issue: "check only" }]
  }));
  await send("开始", "restricted", "desktop", { targetBotIds: ["lead", "dev"] });
  expect(answer).not.toHaveBeenCalled();
  expect(tasks()).toHaveLength(2);
  expect(db.currentGroupPlan(groupId)?.state).toBe("paused");
  expect(db.getGroupMessages(groupId).at(-1)?.content).toContain("qa");
  await send("开始", "confirmed");
  expect(tasks()).toHaveLength(3);
  expect(tasks()[2]).toMatchObject({ planKind: "verify", assigneeBotId: "qa" });
});

it("uses the decision card without bypassing the plan or losing its last commit", async () => {
  const groupId = "choice-card";
  const { send, tasks, answer, planId } = await reviewedPlan(groupId, "A / B", () => ({ action: "decide" }));
  const review = db.currentGroupPlan(groupId)!.lastReview!;
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 55, content: block([
    { ...rows[0], kind: "edit", goal: "采用方案 B" }
  ]) }]);
  await send("【已选定方案 B 并立即派活】\n目标方案：固定宽度", "pick", "desktop",
    { mode: "task", targetBotIds: ["dev"], replyToId: review.messageId });
  expect(answer).toHaveBeenCalledOnce();
  expect(answer.mock.calls[0]![0].targets.map(b => b.id)).toEqual(["lead"]);
  expect(tasks()[2]).toMatchObject({ planSourceId: planId, status: "claimed", assigneeBotId: "dev" });
  expect(db.groupDependencyCommits(tasks()[2]!.taskId!)).toEqual(["b".repeat(40)]);
});

it("rolls back the Bot verdict when its transition fails and discards a late cancelled reply", async () => {
  const groupId = "late-review";
  const { send, tasks, hub, answer } = fixture(groupId);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 15, content: block([rows[0]]) }]);
  await send("开始工作", "run");
  finish(tasks()[0]!.id, "done");
  let release!: () => void;
  answer.mockImplementationOnce(async () => new Promise(resolve => {
    release = () => resolve([{ botId: "lead", botName: "总控", messageId: 16, content: "迟到的回复\nREVIEW: PASS" }]);
  }));
  const pending = hub.autoDispatch.coordinator.pump(groupId);
  await tick();
  const reviewing = db.currentGroupPlan(groupId)!;
  expect(reviewing.state).toBe("reviewing");
  const draft = { botId: "lead", content: "迟到的回复\nREVIEW: PASS", meta: {} };
  db.db.exec("CREATE TEMP TRIGGER fail_transition BEFORE INSERT ON group_messages WHEN NEW.sender='system' " +
    "BEGIN SELECT RAISE(ABORT,'rollback'); END");
  try {
    expect(() => db.commitGroupReview(reviewing, draft)).toThrow("rollback");
    expect(db.currentGroupPlan(groupId)).toEqual(reviewing);
  } finally {
    db.db.exec("DROP TRIGGER fail_transition");
    await send("取消计划", "cancel");
    release();
    await pending;
  }
  expect(() => db.commitGroupReview(reviewing, draft)).toThrow();
  expect(db.currentGroupPlan(groupId)?.state).toBe("cancelled");
  expect(db.getGroupMessages(groupId).some(m => m.content === "迟到的回复")).toBe(false);
});

it("limits active steering to its thread, keeps pure questions read-only and never starts a second copy", async () => {
  const groupId = "thread-steering";
  const { send, hub, answer } = fixture(groupId);
  db.db.prepare("UPDATE groups SET coordinator_id='' WHERE id=?").run(groupId);
  const { id: threadId } = db.createGroupThread({ groupId, id: "private-discussion" });
  const main = await send("@dev 实现布局", "go-main", "desktop", { mode: "task" });
  const other = await send("@qa 实现验证脚本", "go-child", "desktop", { mode: "task", threadId });
  const entry = (receipt: GroupSendResult) => hub.tasks.state.activeTasks.get(receipt.dispatches[0]!.taskId)!;
  await send("先别开始", "hold", "desktop", { threadId });
  await send("可以开始吗", "question");
  expect(entry(main).groupSteering ?? []).toEqual([]);
  expect(entry(other).groupSteering ?? []).toEqual([]);
  answer.mockClear();
  await send("优先核对窄屏", "steer-child", "desktop", { threadId });
  await send("改动只限布局", "steer-main");
  expect(entry(main).groupSteering).toEqual(["改动只限布局"]);
  expect(entry(other).groupSteering).toEqual(["优先核对窄屏"]);
  expect(answer).not.toHaveBeenCalled();
  expect(db.listWorkers({ groupId })).toHaveLength(2);
});

it("dispatches a ready step in another thread while the first plan is waiting on the reviewer", async () => {
  const groupId = "no-cross-thread-wait";
  const { hub, send, answer } = fixture(groupId);
  const { id: topic } = db.createGroupThread({ groupId, id: "separate-work" });
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 1, content: block([rows[0]]) }]);
  await send("实现主对话功能", "one");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 2, content: block([
    { ...rows[0], botId: "qa" }, { ...rows[1], botId: "pm" }
  ]) }]);
  await send("实现新话题", "two", "desktop", { threadId: topic });
  const steps = (threadId?: string) => db.groupPlanSteps(db.currentGroupPlan(groupId, threadId)!);
  finish(steps()[0]!.id, "one");
  finish(steps(topic)[0]!.id, "two");
  let release!: () => void;
  answer.mockImplementationOnce(async () => new Promise(resolve => {
    release = () => resolve([{ botId: "lead", botName: "总控", messageId: 3, content: "REVIEW: PASS" }]);
  }));
  const pending = hub.autoDispatch.coordinator.pump(groupId);
  try {
    await tick();
    expect(db.currentGroupPlan(groupId)?.state).toBe("reviewing");
    expect(steps(topic)[1]).toMatchObject({ status: "claimed", assigneeBotId: "pm" });
  } finally {
    release?.();
    await pending;
  }
  expect(db.currentGroupPlan(groupId)?.state).toBe("completed");
  expect(db.currentGroupPlan(groupId, topic)?.state).toBe("executing");
});

it("serializes the same member across threads while allowing distinct members to run together", async () => {
  const groupId = "shared-member";
  const { hub, send, answer, tasks } = fixture(groupId);
  const { id: threadId } = db.createGroupThread({ groupId, id: "parallel" });
  for (const botId of ["dev", "qa"]) {
    answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 1, content: block([
      { ...rows[0], botId }, { ...rows[1], botId: "pm" }
    ]) }]);
    await send("实现独立需求", botId, "desktop", botId === "qa" ? { threadId } : {});
  }
  const running = tasks().filter(row => row.status === "claimed");
  expect(running.map(row => row.assigneeBotId).sort()).toEqual(["dev", "qa"]);
  for (const row of running) finish(row.id, "done");
  await hub.autoDispatch.coordinator.pump(groupId);
  const shared = () => tasks().filter(row => row.assigneeBotId === "pm");
  expect(shared().map(row => row.status).sort()).toEqual(["claimed", "queued"]);
  const assigned = shared().find(row => row.status === "claimed")!;
  finish(assigned.id, "accepted");
  await hub.autoDispatch.coordinator.pump(groupId);
  expect(shared().map(row => row.status).sort()).toEqual(["claimed", "completed"]);
  expect(shared().find(row => row.status === "claimed")?.planThreadId).not.toBe(assigned.planThreadId);
});

it("keeps older live assignments busy and steerable beyond the worker list page", async () => {
  const groupId = "old-active-worker";
  const { hub, send, answer } = fixture(groupId);
  const [dev] = (await send("@dev 实现功能", "go", "desktop", { mode: "task" })).dispatches;
  db.transaction(() => {
    for (let i = 0; i < 201; i++) {
      db.createWorker({ id: "newer-" + i, groupId, agentKind: "builtin", projectPath: root, botId: "qa" });
    }
    db.db.prepare("UPDATE workers SET created_at = 1 WHERE id = ?").run(dev!.workerId);
  });
  expect(db.listWorkers({ groupId }).some(row => row.id === dev!.workerId)).toBe(false);
  expect(hub.dispatch.busyGroupBotIds(groupId)).toEqual(new Set(["dev"]));
  expect(hub.dispatch.runningGroupBotIds(groupId)).toEqual(new Set(["dev"]));
  const followUp = await send("优先核对窄屏", "steer");
  expect(followUp.dispatches).toMatchObject([{ botId: "dev", taskId: dev!.taskId }]);
  expect(answer).not.toHaveBeenCalled();
  await send("@总控 你怎么看？", "ask-coordinator");
  expect(answer).toHaveBeenCalledOnce();
  expect(hub.tasks.state.activeTasks.get(dev!.taskId)?.groupSteering).toEqual(["优先核对窄屏"]);
  db.updateTaskStatus(dev!.taskId, "waiting_input");
  expect(hub.dispatch.busyGroupBotIds(groupId)).toEqual(new Set(["dev"]));
  expect(hub.dispatch.runningGroupBotIds(groupId)).toEqual(new Set());
  db.releaseWorker(dev!.workerId);
  expect(hub.dispatch.busyGroupBotIds(groupId)).toEqual(new Set());
});

it("reserves ordered group images once, projects history and rejects changed retries", async () => {
  const { send, answer } = fixture("pictures");
  const vision = vi.spyOn(await import("../model-pool/vision.js"), "analyzeImages").mockResolvedValue("图一蓝色，图二红色");
  const { saveAttachment } = await import("../system/attachments.js");
  const ids = [1,2].map(n => saveAttachment({ data: Buffer.from("GIF89a" + n).toString("base64"), mimeType: "image/gif" }, "desktop").id);
  const input = { attachmentIds: [ids[1], ids[0], ids[1]], targetBotIds: ["dev"] };
  try {
    const first = send("两张图有什么不同？", "img", "desktop", input);
    const concurrent = send("两张图有什么不同？", "img", "desktop", input);
    const result = await first;
    expect((await concurrent).duplicated).toBe(true);
    expect(result.attachmentIds).toEqual([ids[1],ids[0]]);
    expect(vision).toHaveBeenCalledTimes(1);
    expect(vision.mock.calls[0][0].map(row => row.dataUrl)).toEqual([2,1].map(n => "data:image/gif;base64," + Buffer.from("GIF89a" + n).toString("base64")));
    expect(vision.mock.calls[0][1]).toBe("两张图有什么不同？");
    const msg = db.getGroupMessages("pictures").find(m => m.id === result.messageId)!;
    expect(msg.attachments?.map(a => a.id)).toEqual(result.attachmentIds);
    expect(msg.meta?.imageRecognition).toMatchObject({ status: "completed", attachmentIds: result.attachmentIds });
    expect(JSON.stringify(msg)).not.toContain("base64");
    expect(answer.mock.calls[0][0].replyQuote).toContain("图二红色");
    await expect(send("两张图有什么不同？", "img", "desktop", { ...input, attachmentIds: ids })).rejects.toThrow(/不同的群消息/);
    await expect(send("", "other", "another", input)).rejects.toThrow(/invalid_attachment_id/);
    await expect(send("", "remote", "", input)).rejects.toThrow(/image_forbidden/);
    await expect(send("", "partial", "desktop", { attachmentIds: [ids[0], "att_missing"] })).rejects.toThrow(/invalid_attachment_id/);
    fs.unlinkSync(db.getAttachment(ids[1])!.filePath);
    await expect(send("", "expired", "desktop", input)).rejects.toThrow(/invalid_image_payload/);
    expect(vision).toHaveBeenCalledTimes(1);
  } finally { vision.mockRestore(); }
});

it("stores an image-only failure without retrying vision or dispatching text", async () => {
  const { send, answer } = fixture("no-vision");
  const vision = vi.spyOn(await import("../model-pool/vision.js"), "analyzeImages").mockRejectedValue(new Error("未发送图片"));
  try {
    const input = { images: ["data:image/png;base64,iVBORw0KGgo="], targetBotIds: ["dev"] };
    for (let i=0;i<2;i++) await expect(send("", "img", "desktop", input)).rejects.toThrow(/vision_unavailable/);
    expect(db.getGroupMessages("no-vision")[0].meta?.imageRecognition).toMatchObject({status:"failed"});
    expect(vision).toHaveBeenCalledTimes(1);
    expect(answer).not.toHaveBeenCalled();
  } finally { vision.mockRestore(); }
});

it("records structured failure diagnostics, carries context into retries, and flags repeated identical failures", async () => {
  const { send, tasks, answer, hub } = fixture("diag-retry");
  const { settleAttempt, pendingAttemptId } = await import("../system/task-settlement.js");

  // 1) Initial dispatch: one edit step + one downstream verify step.
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
    content: block([{ ...rows[0], kind: "edit" }, { ...rows[1], kind: "verify" }]) }]);
  await send("@all 开始实现协同入口", "start");
  const firstTaskId = tasks()[0]!.taskId!;
  const firstAttemptId = pendingAttemptId(firstTaskId)!;

  // Simulate rejected approvals recorded during the first attempt before governor stop.
  db.createApproval({
    id: "app_rej_1", taskId: firstTaskId, attemptId: firstAttemptId,
    actionType: "pty.execCommand", summary: "wc -l", payload: { command: "wc -l a.ts" }
  });
  db.resolveApproval("app_rej_1", false, "policy:denied");

  const firstReceipt = settleAttempt(db.getTask(firstTaskId)!, {
    status: "completed",
    attemptId: firstAttemptId,
    commit: false,
    transcript: {
      content: "本轮未完成文件写入。已核实目标接入点为 system/task-workspace.ts 与 transport/rpc/chat.ts。FOUNDATION_STATUS: BLOCKED"
    },
    executionStop: {
      reason: "stalled-no-action",
      nonMutatingSteps: 20,
      productiveDiscoverySteps: 12,
      stalledSteps: 8,
      shellStepsWithoutAction: 3,
      failedToolSteps: 1,
      rejectedToolSteps: 1,
      emptySearchSteps: 4,
      successfulWrites: 0,
      successfulDocuments: 0
    }
  });
  // Anti-hallucination boundary: failed edit produces no finalAnswer or board output.
  expect(firstReceipt?.status).toBe("failed");
  expect(firstReceipt?.finalAnswer).toBeUndefined();
  expect(firstReceipt?.error).toContain("未取得相对于任务基线的新提交");
  expect(firstReceipt?.error).toContain("执行熔断");
  expect(tasks()[0]!.output).toBeNull();
  expect(tasks()[1]!.taskId).toBeNull();

  // Structured diagnostic is persisted on receipt_json and readable via groupStepReceipt.
  const storedReceipt = db.groupStepReceipt(firstTaskId);
  expect(storedReceipt?.diagnostic).toMatchObject({
    cause: "governor_stopped",
    execution: {
      fileWritesApplied: 0,
      rejectedApprovals: 1,
      governorStopReason: "stalled-no-action",
      nonMutatingSteps: 20,
      emptySearchSteps: 4
    }
  });
  expect(storedReceipt?.diagnostic?.workerNote).toContain("system/task-workspace.ts");

  // Coordinator review receives structured diagnostic + workerNote (never blind to the real cause).
  answer.mockResolvedValueOnce([]);
  await hub.autoDispatch.coordinator.pump("diag-retry");
  const firstReviewPrompt = String(answer.mock.calls.at(-1)![0].userContent);
  expect(firstReviewPrompt).toContain('"cause":"governor_stopped"');
  expect(firstReviewPrompt).toContain("system/task-workspace.ts");
  expect(db.currentGroupPlan("diag-retry")?.state).toBe("paused");

  // 2) User sends 「继续」: failure_history is preserved and injected as handoff data to the retried worker.
  await send("继续", "retry-1");
  await hub.autoDispatch.coordinator.pump("diag-retry");
  const retriedStep = tasks()[0]!;
  expect(retriedStep.failureHistory).toHaveLength(1);
  expect(retriedStep.failureHistory?.[0]).toMatchObject({
    attempt: 1,
    taskId: firstTaskId,
    cause: "governor_stopped",
    rejectedApprovals: 1,
    governorStopReason: "stalled-no-action"
  });
  const secondTaskId = retriedStep.taskId!;
  expect(secondTaskId).toBeTruthy();
  expect(secondTaskId).not.toBe(firstTaskId);
  const retryRound = db.getTaskRound(secondTaskId, 1);
  expect(retryRound?.prompt).toContain("上次失败诊断与已核实线索");
  expect(retryRound?.prompt).toContain("system/task-workspace.ts");

  // 3) Second consecutive failure with the same cause triggers repeatedFailure + explicit escalation notice.
  const secondAttemptId = pendingAttemptId(secondTaskId)!;
  settleAttempt(db.getTask(secondTaskId)!, {
    status: "completed",
    attemptId: secondAttemptId,
    commit: false,
    transcript: { content: "再次受阻。FOUNDATION_STATUS: BLOCKED" },
    executionStop: {
      reason: "stalled-no-action",
      nonMutatingSteps: 22,
      productiveDiscoverySteps: 14,
      stalledSteps: 8,
      shellStepsWithoutAction: 2,
      failedToolSteps: 0,
      rejectedToolSteps: 0,
      emptySearchSteps: 0,
      successfulWrites: 0,
      successfulDocuments: 0
    }
  });
  answer.mockResolvedValueOnce([]);
  await hub.autoDispatch.coordinator.pump("diag-retry");
  const secondReviewPrompt = String(answer.mock.calls.at(-1)![0].userContent);
  expect(secondReviewPrompt).toContain('"attemptCount":2');
  expect(secondReviewPrompt).toContain('"repeatedFailure":true');
  const notices = db.getGroupMessages("diag-retry", 30).filter(m => m.sender === "system").map(m => m.content);
  expect(notices.at(-1)).toContain("已连续 2 次因相同原因受阻");
});

it.each(["edit", "analysis", "verify"] as const)("keeps the active board contract on %s follow-ups only", async kind => {
  const { buildFollowUpContext } = await import("./tasks/task-context.js");
  const { send, tasks, answer } = fixture("worker-reply-" + kind);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 7, content: block([{
    ...rows[0], kind, work: kind === "edit" ? "修改 layout.css" : kind === "analysis" ? "分析布局" : "运行布局测试"
  }]) }]);
  await send("@all 开始实现项目功能");
  const current = tasks()[0]!;
  const task = db.getTask(current.taskId!)!;
  const reply = buildFollowUpContext(task, "选择 A，继续", 2, { explicitInputReply: true });
  expect(reply.step).toMatchObject({ groupStepKind: kind, deliveryContract: current.deliveryContract });
  expect(reply.turnIntent).toBe(kind === "edit" ? "resume_edit" : "default");
  expect(reply.prompt).toContain(current.instruction);
  expect(buildFollowUpContext({ ...task, botId: "qa" }, "继续", 2).step).toBeUndefined();
  finish(current.id, "交付");
  expect(buildFollowUpContext(task, "继续", 2).step).toBeUndefined();
});

it("turns a read-only first pass into an actual isolated board commit with one file-only continuation", async () => {
  const { MultiExpertDagOrchestrator } = await import("../orchestrator/dag-engine.js");
  const { classifyToolReceipt } = await import("../orchestrator/dependency-handoff.js");
  const { taskReliability } = await import("../system/task-reliability.js");
  const { captureFiles } = await import("../delivery/evidence.js");
  const { tool } = await import("ai");
  const { z } = await import("zod");
  const project = path.join(root, "delivery-recovery");
  fs.mkdirSync(project);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@invalid");
  fs.writeFileSync(path.join(project, "layout.css"), ".root { width: 8px; }\n");
  git("add", "layout.css");
  git("commit", "-qm", "initial");
  const base = git("rev-parse", "HEAD");
  const { send, tasks, answer, hub } = fixture("board-commit-recovery", project);
  hub.autoDispatch.scheduleBoardAutoDispatch = vi.fn();
  hub.events.scheduleRowsChanged = vi.fn();
  hub.events.emit = vi.fn();
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 5, content: block([
    { ...rows[0], kind: "edit", work: "修改布局的宽度为 16px", outputs: ["layout.css"] },
    { ...rows[1], kind: "verify", work: "运行布局验证" }
  ]) }]);
  await send("@all 开始实现布局宽度");
  const id = tasks()[0]!.taskId!;
  const { worktreePath: cwd } = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
  const task = db.getTask(id)!;
  const active = hub.tasks.state.activeTasks.get(id)!;
  const round = db.getTaskRound(id, 1)!;
  const baseline = captureFiles(cwd, round.deliveryContract, true,
    target => hub.tasks.approvals.fileAccess(task, active.controller.signal, target));
  const file = path.join(cwd, "layout.css");
  const inert = tool({ parameters: z.object({}), execute: async () => ({ exitCode: 0 }) });
  const write = vi.fn(async ({ filePath }: { filePath: string }) => {
    fs.writeFileSync(path.join(cwd, filePath), ".root { width: 16px; }\n");
    return { status: "applied" };
  });
  const tools = { "pty.execCommand": inert, "fs.readFile": inert, "git.status": inert,
    "fs.editFile": tool({ parameters: z.object({ filePath: z.string() }), execute: write }) };
  const completed = vi.fn();
  const engine = new MultiExpertDagOrchestrator({
    broadcast: vi.fn(), getTurnIntent: () => round.turnIntent, onTurnCompleted: completed,
    getAllSystemTools: () => tools as never, getExtraTools: () => ({ "collab.replyMail": inert }),
    runAgentLoop: async input => {
      input.node.toolEventsObservable = true;
      let finalText: string;
      if (input.node.id !== "delivery_retry") {
        expect(input.prompt).toContain("宿主会核验差异并提交");
        input.node.mayHaveSideEffects = true;
        input.node.toolLedger!.push(classifyToolReceipt("fs.readFile", "layout.css", { content: fs.readFileSync(file, "utf8") }),
          classifyToolReceipt("pty.execCommand", "git status", { exitCode: 0 }));
        finalText = "已核对 layout.css，宽度来自 .root 规则。";
      } else {
        expect(input.prompt).toContain("宽度来自 .root 规则");
        expect(input.allowWrite).toBe(false);
        expect(Object.keys(input.getStepTools!())).not.toContain("pty_execCommand");
        expect(input.tools.agent_create).toBeUndefined();
        expect(input.tools.collab_replyMail).toBeUndefined();
        const edit = (filePath: string) => input.tools.fs_editFile.execute!({ filePath }, { toolCallId: "edit", messages: [] });
        expect(await edit("other.css")).toMatchObject({ code: "WORKSPACE_WRITE_PATH_DENIED" });
        const receipt = await edit("layout.css");
        input.node.toolLedger!.push(classifyToolReceipt("fs_editFile", "layout.css", receipt));
        finalText = "已修改 layout.css，宽度为 16px。";
      }
      return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
    }
  }, {
    resolveTools: () => ({ tools, scopedSystemTools: tools, dynamicTools: {}, toolNames: Object.keys(tools) }),
    skills: { skillSources: () => [] }
  });
  vi.spyOn(engine, "planDag").mockResolvedValue({ goalSummary: "布局", nodes: [{
    id: "edit", title: "修改宽度", instruction: round.prompt, expertId: "general-assistant",
    dependsOn: [], isVerificationStep: false
  }] });
  await engine.executeTask(id, round.prompt, cwd, undefined, undefined, active.controller.signal);
  expect(write).toHaveBeenCalledOnce();
  const turn = completed.mock.calls[0][0];
  expect(turn.status).toBe("completed");
  expect(turn.interventions).toEqual({ actions: ["delivery"] });
  const before = taskReliability(db.db).recovered;
  const receipt = hub.tasks.receipts.recordOutcome(task, {
    status: "completed", instructionId: hub.workers.workerCurrentInstruction.get(task.workerId!),
    attemptId: active.attemptId, commit: true, fileBaseline: baseline,
    transcript: { content: turn.assistantOutput, publish: true, interventions: turn.interventions }
  });
  expect(receipt?.status).toBe("completed");
  expect(taskReliability(db.db).recovered).toBe(before + 1);
  expect(db.validGroupDelivery(tasks()[0]!)).toBe(true);
  expect(git("show", task.branchName + ":layout.css")).toContain("16px");
  expect(git("rev-parse", "HEAD")).toBe(base);
  expect(git("status", "--porcelain")).toBe("");
  expect(fs.readFileSync(path.join(project, "layout.css"), "utf8")).toContain("8px");
}, 15_000);

const nativeToolchain = {
  id: "native", botId: "pm", kind: "edit", goal: "解除Tauri原生运行环境阻塞",
  work: "沿用已完成的环境排查结果，不重复基础检查。优先使用现有工具链、用户级或临时隔离环境解决Rust、Cargo及Bun缺失。在权限允许范围内从官方来源准备依赖，禁止提权或擅自修改系统配置。按需构建sidecar并实际执行pnpm desktop:dev，验证原生窗口可启动。交付可复用的环境变量、启动命令及运行证据，确保后续验收可以复用环境。若受沙箱或安装权限限制，明确最小阻塞项，不修改项目源码。",
  inputs: ["package.json", "apps/desktop/package.json", "apps/desktop/src-tauri/tauri.conf.json"], outputs: []
};
it("separates toolchain setup from repository edits even when the planner calls both edit", () => {
  const bots = members.map(id => db.getBot(id)!);
  const parse = (step: object) => planning.readGroupPlan(block([step]), bots, bots[1]!)[0];
  expect(parse(nativeToolchain)).toMatchObject({ kind: "verify", recovery: "environment", deliveryContract: {
    inputs: nativeToolchain.inputs, outputs: []
  } });
  expect(parse({ ...nativeToolchain, outputs: ["tools/bootstrap.sh"] })).toMatchObject({ kind: "edit" });
  expect(parse({ ...nativeToolchain, work: "安装本机工具链，同时修改项目配置，提交到仓库。" })).toMatchObject({ kind: "edit" });
  expect(parse({ ...nativeToolchain, work: "设置环境变量并修改 package.json" })).toMatchObject({ kind: "edit" });
  expect(parse({ ...nativeToolchain, goal: "修复桌面字号缩放及布局缺陷" })).toMatchObject({ kind: "edit" });
  expect(parse({ ...nativeToolchain, kind: "analysis" })).toMatchObject({ kind: "analysis" });
});

it("continues independent verification after a failed native setup, and answers why from receipts", async () => {
  const id = "branch-readiness";
  const { send, tasks, answer, hub } = fixture(id);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20, content: block([
    { ...rows[0], kind: "edit", goal: "修复桌面字号" }, nativeToolchain,
    { ...rows[1], kind: "verify", goal: "独立验证字号", work: "运行 typecheck" },
    { id: "window", botId: "dev", kind: "verify", goal: "原生验收", work: "实际启动桌面", dependsOn: ["native", "one"] }
  ]) }]);
  await send("@all 开始干活");
  const [edit, env] = tasks();
  expect(env).toMatchObject({ status: "claimed", planKind: "verify" });
  db.updateTaskStatus(env!.taskId!, "failed");
  db.finishGroupBoardTask(env!.id, "failed", null, "权限不足，private=secret");
  finish(edit!.id, "字号修改完成", "a".repeat(40));
  await hub.autoDispatch.coordinator.pump(id);
  expect(tasks()[2]).toMatchObject({ status: "claimed", planKind: "verify" });
  expect(tasks()[3]).toMatchObject({ status: "waiting_dependency", taskId: null });
  const calls = answer.mock.calls.length;
  await send("为什么又没有完成？", "why");
  expect(answer).toHaveBeenCalledTimes(calls);
  const progress = db.getGroupMessages(id).at(-1)!;
  expect(progress.meta?.planProgress).toMatchObject({ detail: expect.stringContaining("权限或审批") });
  expect(progress.content).toContain("1 项后续任务");
  expect(progress.content).not.toContain("secret");
  expect(db.currentGroupPlan(id)?.state).toBe("executing");
});

it("uses a one-time local desktop scope after a restart without replaying a completed parent", async () => {
  const id = "restart-resume-ready";
  const { tasks, send, hub } = fixture(id);
  await send("@all 开始干活");
  const original = tasks()[0]!;
  finish(original.id, "done");
  hub.autoDispatch.coordinator.forget(id);
  hub.autoDispatch.coordinator.recover(id, true);
  await tick();
  expect(db.currentGroupPlan(id)?.state).toBe("executing");
  expect(tasks()[0]).toMatchObject({ status: "completed", taskId: original.taskId });
  expect(tasks()[1]).toMatchObject({ status: "claimed" });
  hub.autoDispatch.coordinator.forget(id);
  hub.autoDispatch.coordinator.recover(id, true);
  expect(db.currentGroupPlan(id)).toMatchObject({ state: "paused", pauseReason: "restart" });
  expect(tasks()).toHaveLength(2);
});
it.each(["manual","off","approval","workspace","instruction","remote"] as const)(
  "does not auto-resume on a %s change or explicit hold", async mode => {
    const id = "no-restart-" + mode;
    const { tasks, send, hub } = fixture(id);
    await send("@all 开始干活");
    if (mode === "manual") await send("暂停计划", "pause");
    finish(tasks()[0]!.id, "done");
    hub.autoDispatch.coordinator.forget(id);
    if (mode === "off") settings.update({ execution: { groupChatAutoDispatch: false } });
    if (mode === "approval") settings.update({ approval: { policy: "always" } });
    if (mode === "workspace") db.db.prepare("UPDATE groups SET project_path=? WHERE id=?").run(os.tmpdir(), id);
    if (mode === "instruction") db.db.prepare("UPDATE group_board_tasks SET instruction='changed' WHERE group_id=?").run(id);
    hub.autoDispatch.coordinator.recover(id, mode !== "remote");
    await tick();
    expect(db.currentGroupPlan(id)).toMatchObject({ state: "paused", pauseReason: mode === "manual" ? "manual" : "restart" });
    expect(tasks()[1]?.taskId).toBeNull();
  }
);

it.each(["read", "dirty", "unknown", "approval"] as const)(
  "reconciles a real interrupted worktree once and protects side effects (%s)", async mode => {
    const { prepareRecovery } = await import("../system/task-settlement.js");
    const project = path.join(root, "startup-" + mode);
    fs.mkdirSync(project);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@invalid");
    fs.writeFileSync(path.join(project, "layout.css"), "unchanged");
    git("add", "layout.css");
    git("commit", "-qm", "initial");
    const groupId = "interrupt-" + mode;
    const { hub, send, tasks } = fixture(groupId, project);
    await send("@all 开始干活");
    const id = tasks()[0]!.taskId!;
    const { worktreePath } = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
    const file = path.join(worktreePath, "layout.css");
    db.recordToolCall(id, mode === "unknown" ? "pty.execCommand" : "fs.readFile");
    if (mode === "dirty") fs.writeFileSync(file, "retain this draft");
    if (mode === "approval") {
      db.db.prepare("INSERT INTO approvals(id,task_id,action_type,summary,payload,status,created_at) VALUES(?,?,'pty.execCommand','cmd','{}','expired',?)")
        .run("approval-interrupted", id, Date.now());
    }
    const interrupt = prepareRecovery(db.getTask(id)!);
    expect(interrupt?.()?.status).toBe("interrupted");
    hub.autoDispatch.coordinator.forget(groupId);
    expect(db.groupStepReceipt(id)?.status).toBe("interrupted");
    const restarted = createTestRuntime();
    restarted.terminal.keepAwake.acquire = vi.fn();
    restarted.tasks.state.taskSemaphore.acquire = () => new Promise(() => {});
    vi.spyOn(restarted.discussion, "runGroupChatDiscussion").mockResolvedValue([]);
    restarted.autoDispatch.coordinator.recover(groupId, true);
    await tick();
    if (mode === "read") {
      expect(tasks()[0]?.taskId).toBeTruthy();
      expect(tasks()[0]?.taskId).not.toBe(id);
      expect(tasks()[0]?.failureHistory?.[0]?.taskId).toBe(id);
      expect(db.db.prepare("SELECT plan_recovery FROM group_board_tasks WHERE id=?").get(tasks()[0]!.id))
        .toMatchObject({ plan_recovery: "restart" });
    } else {
      expect(tasks()[0]).toMatchObject({ status: "failed", taskId: id });
      expect(db.getTask(id)?.status).toBe("interrupted");
    }
    expect(fs.readFileSync(file, "utf8")).toBe(mode === "dirty" ? "retain this draft" : "unchanged");
    expect(tasks()[1]?.taskId).toBeNull();
  }, 20_000
);

it("corrects old environment contracts on explicit retry without rewriting the old receipt", async () => {
  const { send, tasks, hub, answer } = fixture("legacy-native");
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20, content: block([nativeToolchain]) }]);
  await send("@all 开始干活");
  const before = tasks()[0]!;
  const id = before.taskId!;
  expect(db.getTaskRound(id, 1)?.groupEnvironment).toEqual({ command: "pnpm desktop:dev" });
  db.db.prepare("UPDATE group_board_tasks SET plan_kind='edit', plan_recovery=NULL WHERE id=?").run(before.id);
  db.updateTaskStatus(id, "failed");
  db.finishGroupBoardTask(before.id, "failed", null, "未取得相对于任务基线的新提交");
  await hub.autoDispatch.coordinator.pump("legacy-native");
  expect(db.currentGroupPlan("legacy-native")?.state).toBe("paused");
  await send("为什么又没有完成？", "why");
  expect(db.getGroupMessages("legacy-native").at(-1)?.content).toContain("环境核验被当成了代码修改");
  await send("继续", "continue");
  expect(tasks()[0]).toMatchObject({ planKind: "verify", status: "claimed" });
  expect(tasks()[0]!.taskId).not.toBe(id);
  expect(db.getTask(id)?.status).toBe("failed");
  expect(db.getTaskRound(tasks()[0]!.taskId!, 1)?.groupStepKind).toBe("verify");
});

it("isolates a worker startup failure and releases a different worker's child first", async () => {
  const id = "worker-startup-failure";
  const { send, tasks, answer, hub } = fixture(id);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 1, content: block([
    { id: "bad", botId: "pm", goal: "核对远端环境", work: "运行检查" },
    rows[0], rows[1]
  ]) }]);
  vi.spyOn(hub.dispatch, "dispatchGroupWork").mockResolvedValueOnce([{
    botId: "pm", botName: "pm", workerId: "", taskId: "", status: "failed", error: "模型不可用"
  }]);
  await send("@all 开始干活");
  expect(tasks().map(t => t.status)).toEqual(["failed","claimed","waiting_dependency"]);
  finish(tasks()[1]!.id, "done");
  await hub.autoDispatch.coordinator.pump(id);
  expect(tasks().map(t => t.status)).toEqual(["failed","completed","claimed"]);
  expect(db.currentGroupPlan(id)?.state).toBe("executing");
});

it("holds only consumers of an invalid commit while an independent branch can still run", async () => {
  const id = "incomplete-commit-independent";
  const { send, tasks, answer, hub } = fixture(id);
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 1, content: block([
    { id: "invalid", botId: "pm", goal: "修改配置", work: "更新源码", kind: "edit" }, rows[0], rows[1],
    { id: "blocked", botId: "pm", goal: "核对配置", work: "审查修改", dependsOn: ["invalid"] }
  ]) }]);
  await send("@all 开始干活");
  finish(tasks()[0]!.id, "false pass");
  finish(tasks()[1]!.id, "done");
  await hub.autoDispatch.coordinator.pump(id);
  expect(tasks()[2]!.status).toBe("claimed");
  expect(tasks()[3]!.taskId).toBeNull();
  finish(tasks()[2]!.id, "done");
  await hub.autoDispatch.coordinator.pump(id);
  expect(db.currentGroupPlan(id)?.pauseReason).toBe("invalid_delivery");
});

const readOnlyInventory = {
  id: "inventory", botId: "pm", goal: "原型与前端实现规范盘点",
  work: "只读检查原型和应用，阅读设计说明、原型文档、组件规范、主题配置和前端开发要求。交付设计依据索引、组件复用规则、页面实现约束、交互要求及原型与应用之间的差异。每项注明来源，区分明确规定与现有实现，不修改文件。"
};

it("recognizes textual handoffs independently of a missing or incorrect edit label", () => {
  const bots = members.map(id => db.getBot(id)!);
  const parse = (step: object) => planning.readGroupPlan(block([step]), bots, bots[1]!)[0];
  for (const kind of ["edit", "general", undefined]) {
    expect(parse({ ...readOnlyInventory, kind })).toMatchObject({ kind: "analysis", recovery: "delivery" });
  }
  expect(parse({ ...readOnlyInventory, kind: "analysis" })?.recovery).toBeUndefined();
  expect(parse({ ...readOnlyInventory, kind: "edit", inputs: ["CONTRIBUTING.md"], outputs: [] }))
    .toMatchObject({ kind: "analysis", deliveryContract: { inputs: ["CONTRIBUTING.md"], outputs: [] } });
  expect(parse({ ...readOnlyInventory, kind: "edit", outputs: ["report.md"] })).toMatchObject({ kind: "edit" });
  expect(planning.stepKind("检查前端", "只读梳理代码，之后修改入口组件并验证", "edit")).toBe("edit");
  expect(planning.stepKind("盘点规范", "阅读原文并创建验收文档，不修改源代码。", "edit")).toBe("edit");
  expect(planning.stepKind("检查前端", "运行 pnpm test，不修改文件", "edit")).toBe("verify");
  expect(planning.stepKind("检查前端", "只读检查，不修改 app.ts")).toBe("analysis");
  expect(planning.stepKind("分析实现规范", "Review the code, do not modify files.", "edit")).toBe("analysis");
  expect(planning.stepKind("修改测试代码", "不要修改无关文件，按计划修改测试文件。")).toBe("edit");
});

it("resumes a legacy inventory as analysis and leaves its original failure intact", async () => {
  const group = "inventory-retry";
  const { send, tasks, hub, answer } = fixture(group);
  answer.mockResolvedValueOnce([{ botId:"lead",botName:"总控",messageId:20,content:block([readOnlyInventory]) }]);
  await send("@all 开始干活");
  const before = tasks()[0]!;
  const id = before.taskId!;
  expect(db.getTaskRound(id, 1)?.groupStepKind).toBe("analysis");
  db.db.prepare("UPDATE group_board_tasks SET plan_kind='edit', plan_recovery=NULL WHERE id=?").run(before.id);
  db.updateTaskStatus(id, "failed");
  db.finishGroupBoardTask(before.id, "failed", null, "本步骤要求修改文件，但未取得相对于任务基线的新提交。");
  await hub.autoDispatch.coordinator.pump(group);
  expect(db.currentGroupPlan(group)?.state).toBe("paused");
  await send("为什么又没有完成？", "why");
  expect(db.getGroupMessages(group).at(-1)?.content).toContain("只读任务被当成了代码修改");
  await send("继续", "resume-inventory");
  const step = tasks()[0]!;
  expect(step).toMatchObject({ planKind:"analysis", status:"claimed" });
  expect(db.getTask(id)?.status).toBe("failed");
  expect(step.taskId).not.toBe(id);
  expect(db.getTaskRound(step.taskId!, 1)?.groupStepKind).toBe("analysis");
  expect(db.db.prepare("SELECT plan_recovery code FROM group_board_tasks WHERE id=?").get(before.id))
    .toMatchObject({code:"delivery"});
});

it.each(["recheck", "updated", "conflict", "stale", "unverified", "user-commit", "mixed-commit", "link", "new-member", "read-only"] as const)(
  "preserves the failed branch and resumes only the same worker's verified file writes (%s)", async mode => {
    const { settleAttempt } = await import("../system/task-settlement.js");
    const { workspaceWriter } = await import("../sandbox/workspace-writer.js");
    const { fileAuthority } = await import("./tasks/file-access.js");
    const { resolveSafePathInRoots } = await import("../sandbox/fs-safe.js");
    const { captureFiles } = await import("../delivery/evidence.js");
    const { restoreGroupDrafts } = await import("./tasks/group-drafts.js");
    const { reportChecks } = await import("../testing/report-checks.js");
    const { reviewWorktree } = await import("../sandbox/worktree-transaction.js");
    const project = path.join(root, "draft-" + mode);
    fs.mkdirSync(project);
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe", encoding: "utf8" }).trim();
    git(project, "init", "-q", "-b", "main");
    git(project, "config", "user.name", "Test");
    git(project, "config", "user.email", "test@invalid");
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ devDependencies: { prettier: "3" } }));
    git(project, "add", "package.json");
    git(project, "commit", "-qm", "initial");
    const name = "plans/investigation.md";
    const groupId = "draft-" + mode;
    const { hub, send, tasks, answer } = fixture(groupId, project);
    answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 20,
      content: block([{ ...rows[0], kind: "edit", work: "写入排查报告", outputs: [name] },
        { ...rows[1], kind: "verify", work: "检查报告内容" }]) }]);
    await send("@all 开始编写排查报告", "initial");
    const prepare = () => {
      const id = tasks()[0]!.taskId!;
      const info = hub.tasks.worktrees.materializeTaskWorktree(db.getTask(id)!);
      const worker = db.getTask(id)!;
      const entry = hub.tasks.state.activeTasks.get(id)!;
      const signal = entry.controller.signal;
      const dir = fs.realpathSync(info.worktreePath);
      entry.fileBaseline = captureFiles(dir, tasks()[0]!.deliveryContract, true,
        target => hub.tasks.approvals.fileAccess(worker, signal, target));
      expect(entry.fileBaseline?.issue, worker.status).toBeUndefined();
      expect(entry.fileBaseline).toMatchObject({ outputs: [name], before: [null] });
      return { info, worker, dir, entry, signal, file: path.join(dir, name) };
    };
    const first = prepare();
    const { recordPossibleChanges } = await import("../system/task-checkpoint.js");
    expect(recordPossibleChanges(first.worker.id, first.entry.attemptId)).toBe(true);
    const writer = workspaceWriter(first.worker.id, fileAuthority(hub.tasks, first.worker.id,
      first.entry, first.signal, false, () => false), false, first.signal);
    const wrote = await writer.write(resolveSafePathInRoots(first.dir, undefined, name), name, "report",
      { kind: "file", content: "original draft\n" });
    expect(wrote, JSON.stringify(wrote)).toMatchObject({ status: "applied" });
    fs.writeFileSync(path.join(first.dir, "unrelated"), "never import");
    const checks = mode === "stale" || mode === "unverified" ? await reportChecks(first.dir, name, false) : undefined;
    const firstReceipt = settleAttempt(first.worker, {
      status: "failed", error: "检查失败", attemptId: first.entry.attemptId, commit: false, checks,
      fileBaseline: first.entry.fileBaseline, transcript: { content: "排查文档等待复核" }
    });
    expect(firstReceipt?.status).toBe("failed");
    answer.mockResolvedValueOnce([]);
    await hub.autoDispatch.coordinator.pump(groupId);
    expect(db.currentGroupPlan(groupId)?.state).toBe("paused");
    if (mode === "updated") fs.writeFileSync(first.file, "user changes");
    if (mode === "link") {
      fs.unlinkSync(first.file);
      fs.symlinkSync(path.join(first.dir, "unrelated"), first.file);
    }
    if (mode === "user-commit" || mode === "mixed-commit") {
      git(first.dir, "add", "--", name);
      if (mode === "mixed-commit") git(first.dir, "add", "--", "unrelated");
      git(first.dir, "commit", "-qm", "reviewed");
    }
    await send("继续", "resume");
    await hub.autoDispatch.coordinator.pump(groupId);
    const next = prepare();
    expect(next.worker.id).not.toEqual(first.worker.id);
    if (mode === "new-member") db.db.prepare("UPDATE task_attempts SET group_membership='old' WHERE id=?")
      .run(first.entry.attemptId);
    if (mode === "conflict") {
      fs.mkdirSync(path.dirname(next.file), { recursive: true });
      fs.writeFileSync(next.file, "existing");
    }
    if (mode === "read-only") settings.update({ sandbox: { mode: "read-only" } });
    const hint = await restoreGroupDrafts(hub.tasks, next.worker, next.entry);
    if (mode === "read-only") settings.update({ sandbox: { mode: "full-access" } });
    expect(fs.existsSync(path.join(next.dir, "unrelated"))).toBe(false);
    expect(fs.existsSync(first.file)).toBe(true);
    if (mode === "conflict") return expect(fs.readFileSync(next.file, "utf8")).toBe("existing");
    if (["new-member", "updated", "user-commit", "mixed-commit", "link", "read-only"].includes(mode)) {
      if (mode === "user-commit") expect(hint).toContain(git(first.dir, "rev-parse", "HEAD"));
      if (mode === "mixed-commit") expect(hint).not.toContain(git(first.dir, "rev-parse", "HEAD"));
      expect(fs.existsSync(next.file)).toBe(false);
      return;
    }
    expect(hint).toContain("已带入上次草稿");
    expect(fs.readFileSync(next.file, "utf8")).toBe(checks ? "verified report\n" : "original draft\n");
    expect(next.entry.restoredDraft).toMatchObject({ count: 1, before: { ok: true }, needsRecheck: !!checks });
    const final = mode === "unverified" ? undefined : await reportChecks(next.dir, name);
    const receipt = settleAttempt(next.worker, {
      status: "completed", attemptId: next.entry.attemptId, commit: true, checks: final,
      checkedRevision: reviewWorktree(next.info), fileBaseline: next.entry.fileBaseline,
      transcript: { content: "已核实排查报告" }
    });
    if (mode === "unverified") {
      expect(receipt?.status).toBe("failed");
      expect(git(next.dir, "rev-parse", "HEAD")).toBe(next.info.baseRef);
      return;
    }
    expect(receipt?.status).toBe("completed");
    expect(git(next.dir, "diff", "--name-only", next.info.baseRef, "HEAD")).toEqual(name);
    expect(git(project, "rev-parse", "HEAD")).toBe(next.info.baseRef);
    expect(db.db.prepare("SELECT status FROM task_attempts WHERE id=?").get(first.entry.attemptId))
      .toMatchObject({ status: "failed" });
    expect(db.groupStepReceipt(next.worker.id)).toMatchObject({ status: "completed", fileOutcome: "satisfied" });
    await hub.autoDispatch.coordinator.pump(groupId);
    expect(tasks()[1]?.status).toBe("claimed");
  }, 20_000
);

it("separates the writer's delivery from a named reader while retaining shared constraints", () => {
  const bots = [db.getBot("dev")!, db.getBot("qa")!];
  for (const separator of ["；", "。", "\n", "，"]) {
    const [edit, read] = planning.directedPlan(
      "禁止运行命令。@dev 写入 docs/brief.md" + separator + "＠qa 读取 docs/brief.md，只读检查，不修改文件", bots);
    expect(edit).toMatchObject({ kind: "edit", deliveryContract: { outputs: ["docs/brief.md"] } });
    expect(read).toMatchObject({ kind: "analysis", dependencies: ["dev"],
      deliveryContract: { inputs: ["docs/brief.md"], outputs: [] } });
    for (const step of [read, edit]) expect(step.instruction).toContain("禁止运行命令");
    expect(edit.instruction).not.toContain("不修改文件");
    expect(read.instruction).not.toContain("写入");
  }
  const shared = "@dev @qa 只读检查，不修改文件。请给出各自的建议。";
  expect(planning.directedPlan(shared, bots)).toMatchObject(bots.map(() => ({ instruction: shared, kind: "analysis" })));
});

it("keeps the original task for group review but applies only the addressed clause to the writer", async () => {
  const project = path.join(root, "directed-roles");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project });
  const { send, tasks, answer } = fixture("directed-roles", project);
  const content = "开始干活。不要使用终端。@dev 写入 docs/brief.md；@qa 读取 docs/brief.md，核对内容，不改动文件";
  // A lead which repeats the explicit assignments after its correction
  // budget uses the same directed plan as a user-addressed task.
  answer.mockResolvedValue([{ botId: "lead", botName: "总控", messageId: 20, content }]);
  await send(content, "roles", "desktop", { mode: "task", targetBotIds: ["lead", "dev", "qa"] });
  expect(tasks()).toHaveLength(2);
  const [edit, read] = tasks();
  expect(edit).toMatchObject({ planKind: "edit", assigneeBotId: "dev", status: "claimed" });
  expect(read).toMatchObject({ planKind: "analysis", assigneeBotId: "qa", status: "waiting_dependency" });
  const round = db.getTaskRound(edit.taskId!, 1)!;
  expect(round.rawPrompt).toContain("不要使用终端");
  expect(round.rawPrompt).not.toContain("不改动文件");
  expect(round.prompt).toContain(content);
});


it("projects one set of recipients before splitting a turn into steering and new work", async () => {
  const group = "mixed-directions";
  const { hub, send } = fixture(group);
  db.db.prepare("UPDATE groups SET coordinator_id = '' WHERE id = ?").run(group);
  const [old] = (await send("@dev 实现登录页", "initial", "desktop", { mode: "task" })).dispatches;
  const content = "不要使用终端。@dev 修改登录组件；@qa 核对文案并给出建议";
  const next = await send(content, "more", "desktop", { mode: "task" });
  const reader = next.dispatches.find(d => d.botId === "qa")!;
  expect(hub.tasks.state.activeTasks.get(old.taskId)!.groupSteering).toEqual(["不要使用终端。@dev 修改登录组件；"]);
  const round = db.getTaskRound(reader.taskId, 1)!;
  expect(round.rawPrompt).toContain("不要使用终端。@qa 核对文案并给出建议");
  expect(round.rawPrompt).not.toContain("修改登录组件");
});

it("resumes a paused multi-step plan when the user sends @member 继续 instead of cancelling and losing step scope", async () => {
  const groupId = "directed-resume-paused";
  const { hub, send, tasks, answer } = fixture(groupId);
  answer.mockResolvedValueOnce([{
    botId: "lead", botName: "总控", messageId: 20, content: block([
      { id: "design", botId: "pm", kind: "edit", goal: "完成群聊设计", work: "写入 design/spec.md", outputs: ["design/spec.md"], dependsOn: [] },
      { id: "arch", botId: "dev", kind: "edit", goal: "完成架构设计", work: "补充架构改造边界说明", dependsOn: [] }
    ])
  }]);
  await send("开始吧", "start-plan");
  expect(tasks()).toHaveLength(2);
  const [designStep, archStep] = tasks();
  const originalPlanSource = db.currentGroupPlan(groupId)!.sourceId;
  expect(designStep).toMatchObject({ assigneeBotId: "pm", planKind: "edit", status: "claimed" });
  expect(archStep).toMatchObject({ assigneeBotId: "dev", planKind: "edit", status: "claimed" });

  // Design fails while arch succeeds -> coordinator review pauses the plan.
  db.updateTaskStatus(designStep!.taskId!, "failed");
  db.finishGroupBoardTask(designStep!.id, "failed", null, "MCP 服务尚未完成授权");
  finish(archStep!.id, "架构文档已交付", "b".repeat(40));
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 21, content: "设计步骤失败，暂停计划。\nREVIEW: BLOCKED {\"action\":\"plan\"}" }]);
  await hub.autoDispatch.coordinator.pump(groupId);
  expect(db.currentGroupPlan(groupId)).toMatchObject({ sourceId: originalPlanSource, state: "paused", pauseReason: "execution_failed" });

  // User types "@pm 继续" (natural way to retry the failed member): must resume the paused plan, NOT cancel it!
  await send("@pm 继续", "member-resume");
  await hub.autoDispatch.coordinator.pump(groupId);
  expect(db.currentGroupPlan(groupId)).toMatchObject({ sourceId: originalPlanSource, state: "executing" });
  expect(tasks()).toHaveLength(2);
  expect(tasks()[0]).toMatchObject({ id: designStep!.id, title: "完成群聊设计", planKind: "edit", status: "claimed" });
  expect(tasks()[0]!.taskId).not.toBe(designStep!.taskId);
  expect(tasks()[1]).toMatchObject({ id: archStep!.id, status: "completed" });
});

it("exposes host-observed checks, interventions, and terminal tool counts to coordinator review for local Git/ops steps", async () => {
  const groupId = "ops-host-receipt-evidence";
  const { hub, send, tasks, answer } = fixture(groupId);
  db.db.prepare("UPDATE groups SET isolation = 'local' WHERE id = ?").run(groupId);
  answer.mockResolvedValueOnce([{
    botId: "lead", botName: "总控", messageId: 20, content: block([
      { id: "push", botId: "dev", kind: "general", goal: "提交并推送所有本地分支", work: "提交有效变更并安全推送所有本地分支，汇报聚合核验结果", dependsOn: [] }
    ])
  }]);
  await send("提交推送到远端将所有分支的修改", "ops-push-start", "desktop", { mode: "task" });
  const step = tasks()[0]!;
  expect(step).toMatchObject({ planKind: "general", status: "claimed" });

  // Simulate host-observed terminal commands + passing check + closed-loop check recovery in local workspace mode.
  const attempt = db.db.prepare("SELECT id FROM task_attempts WHERE task_id=? AND status='running'").get(step.taskId) as { id: string };
  for (let i = 0; i < 4; i++) {
    db.db.prepare("INSERT INTO tool_calls(task_id, tool_name, created_at, attempt_id) VALUES (?, ?, ?, ?)")
      .run(step.taskId, "pty.execCommand", Date.now(), attempt.id);
  }
  db.db.prepare("INSERT INTO tool_calls(task_id, tool_name, created_at, attempt_id) VALUES (?, ?, ?, ?)")
    .run(step.taskId, "git.status", Date.now(), attempt.id);
  const receipt = {
    status: "completed",
    evidence: "executor",
    delivery: "workspace",
    checks: [{ key: "chk1", runner: "npx", status: "passed", exitCode: 0, command: "secret-should-not-leak" }],
    interventions: { actions: ["check"] }
  };
  db.db.prepare("UPDATE tasks SET isolation='local' WHERE id=?").run(step.taskId);
  db.db.prepare("UPDATE group_board_tasks SET delivery_attempt_id=? WHERE id=?").run(attempt.id, step.id);
  db.db.prepare("UPDATE task_attempts SET status='completed', operation_id=id, receipt_json=? WHERE id=?")
    .run(JSON.stringify(receipt), attempt.id);
  db.updateTaskStatus(step.taskId!, "completed");
  db.finishGroupBoardTask(step.id, "completed", "推送完成：MATCH=91 MISMATCH=0 MISSING=0");

  const stored = db.groupStepReceipt(step.taskId!);
  expect(stored).toMatchObject({
    status: "completed",
    delivery: "workspace",
    checks: [{ runner: "npx", status: "passed", exitCode: 0 }],
    interventions: ["check"],
    observedTools: { total: 5, terminalCommands: 4, fileWrites: 0 }
  });
  expect(JSON.stringify(stored)).not.toContain("secret-should-not-leak");

  // Coordinator review receives observedTools + checks directly in its userContent payload.
  answer.mockResolvedValueOnce([{ botId: "lead", botName: "总控", messageId: 21, content: "91 个分支已同步且检查通过。\nREVIEW: PASS" }]);
  await hub.autoDispatch.coordinator.pump(groupId);
  const reviewPrompt = String(answer.mock.calls.at(-1)![0].userContent);
  expect(reviewPrompt).toContain('"observedTools":{"total":5,"terminalCommands":4,"fileWrites":0}');
  expect(reviewPrompt).toContain('"checks":[{"runner":"npx","status":"passed","exitCode":0}]');
  expect(reviewPrompt).not.toContain("secret-should-not-leak");
  expect(db.currentGroupPlan(groupId)?.state).toBe("completed");
});
