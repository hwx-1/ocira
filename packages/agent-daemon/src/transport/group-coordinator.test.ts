import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { GroupSendResult } from "@myagent/protocol-sdk";
import type { WebSocket } from "ws";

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
function finish(id: string, output: string) {
  const step = db.getGroupBoardTask(id)!;
  const proof = { status: "completed", evidence: "executor", delivery: "task_branch", commitSha: "a".repeat(40) };
  const result = db.db.prepare("UPDATE task_attempts SET status='completed',receipt_json=? WHERE task_id=? AND status='running'")
    .run(JSON.stringify(proof), step.taskId);
  expect(result.changes).toBe(1);
  db.updateTaskStatus(step.taskId!, "completed");
  db.finishGroupBoardTask(id, "completed", output);
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(groupId: string) {
  settings.update({ sandbox: { mode: "full-access" }, approval: { policy: "never" }, execution: { groupChatAutoDispatch: true } });
  db.createGroup({ id: groupId, name: groupId, projectPath: root, isolation: "worktree" });
  members.forEach(id => db.addGroupMember(groupId, id));
  const hub = createTestRuntime();
  hub.terminal.keepAwake.acquire = vi.fn();
  hub.tasks.state.taskSemaphore.acquire = () => new Promise(() => {});
  const answer = vi.spyOn(hub.discussion, "runGroupChatDiscussion").mockImplementation(async turn => [{
    botId: "lead", botName: "总控", messageId: 20, content: turn.direction?.includes("REVIEW:") ? "REVIEW: PASS" : block(rows)
  }]);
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
  return { hub, answer, send, tasks };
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
  expect(() => db.bindGroupStep(one!.id, "dispatch", "dev", "dup")).toThrow();
  expect(() => db.bindGroupStep(two!.id, "dispatch", "qa", "early")).toThrow();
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
  db.setGroupPlanState(one.planSourceId!, "executing");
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
  await send("@总控 查看进度", "progress");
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
  expect(answer).toHaveBeenCalledTimes(3);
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
    content: "是否现在执行？\n" + block(rows).replace("计划", "") }]);
  await send("@所有人 开始干活");
  expect(answer).toHaveBeenCalledOnce();
  expect(tasks()).toEqual([]);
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
  db.finishGroupBoardTask(two!.id, "failed", null, "验证失败");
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

  // Coordinator group with a stale paused plan (has failed + waiting steps): "@all 开始进行实现" auto-resumes it without repeating completed work.
  db.db.prepare("UPDATE groups SET coordinator_id = 'lead' WHERE id = ?").run("auto-mode-switch");
  await send("@all 开始干活", "plan-1");
  const firstStep = tasks()[0]!;
  db.finishGroupBoardTask(firstStep.id, "failed", null, "失败");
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
