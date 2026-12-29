import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { daemonDb as db } from "../src/db/sqlite.ts";
import { engineSettings } from "../src/system/settings.ts";
import { groupAccess } from "@myagent/protocol-sdk";
import { pairedClient } from "./paired-client.mjs";

export async function pairedScope(hub, workspace) {
  const other = path.join(path.dirname(workspace), "private");
  fs.mkdirSync(other);
  const groupId = "team";
  const botId = "teammate";
  const secret = "never-on-mobile";
  for (const [id, projectPath, member] of [[groupId, workspace, botId], ["hidden", other, "other-bot"]]) {
    db.addProject(projectPath, id);
    db.createChatSession(id, id, null, projectPath);
    db.createGroup({ id, name: id, projectPath, isolation: "local" });
    db.updateGroupSoul(id, secret);
    db.createBot({ id: member, name: member, avatar: "cat", persona: secret, directory: path.join(other, member),
      preferredModelId: null, projectPath });
    db.addGroupMember(id, member);
    db.createDecisionGate({ id, groupId: id, question: "Continue?", options: [{ key: "A", label: "OK" }] });
    db.createTask({ id, prompt: id, workspacePath: projectPath });
    db.createApproval({ id, taskId: id, actionType: "fs.writeFile", summary: id, payload: {} });
    db.createJob({ id, taskId: id, workspacePath: projectPath, command: "test", pid: null, logPath: projectPath });
  }
  db.createTask({ id: "mixed", prompt: secret, workspacePath: workspace, extraRoots: [other] });
  db.db.prepare("UPDATE tasks SET updated_at=? WHERE id='hidden'").run(Date.now() + 10000);
  db.db.prepare("UPDATE tasks SET updated_at=? WHERE id='team'").run(Date.now() + 5000);
  engineSettings.update({ remote: { enabled: true, allowedProjects: [workspace], allowApprovals: true, allowDispatch: true } });
  let phone = pairedClient(hub);
  const deny = (method, params) => assert.rejects(phone.request(method, params), error => error.code === -32001);
  const view = (method, params) => phone.request(method, params);
  assert.equal(groupAccess(phone.capabilities).read, false);
  for (const method of ["group.list", "bot.list", "group.messages", "group.members", "group.gate.list", "group.send", "group.gate.resolve"]) {
    await deny(method, { groupId });
  }
  for (const id of ["hidden", "mixed"]) await deny("task.events", { taskId: id, tail: true });
  await deny("approval.resolve", { approvalId: "hidden", approved: true });
  await deny("job.output", { jobId: "hidden" });
  await deny("chat.history", { sessionId: "hidden" });
  assert.deepEqual((await view("project.list")).map(p => p.name), ["team"]);
  assert.deepEqual((await view("chat.sessions")).map(p => p.id), ["team"]);
  assert.deepEqual((await view("job.list")).map(p => p.id), ["team"]);
  assert.deepEqual((await view("approval.list")).map(p => p.approvalId), ["team"]);
  const first = await view("task.list", { limit: 1, acceptRowDelta: true });
  assert.deepEqual(first.rows.map(r => r.id), ["team"]);
  const otherPhone = pairedClient(hub, "separate");
  const fresh = await otherPhone.request("task.list", { limit: 1, acceptRowDelta: true, afterSnapshotId: first.snapshotId });
  assert.ok(fresh.rows);
  // Projectless text chat must be continuable without making unrelated
  // local or other-pairing history visible in a restricted workspace.
  const text = { messages: [{ role: "user", content: "hello" }] };
  const { sessionId } = await view("chat.send", { ...text, requestId: "paired-text" });
  assert.equal((await view("chat.send", { ...text, sessionId, requestId: "paired-text-more" })).sessionId, sessionId);
  await assert.rejects(otherPhone.request("chat.history", { sessionId }), e => e.code === -32001);
  assert.equal((await otherPhone.request("chat.sessions")).some(s => s.id === sessionId), false);
  await deny("chat.send", { ...text, sessionId, projectPath: other });
  db.deleteChatSession(sessionId);
  assert.equal(db.remoteChatOrigin(sessionId), undefined);
  otherPhone.close();
  const initialSeq = db.getMaxTaskEventSeq();
  for (const event of [
    { type: "task.renamed", taskId: "team", title: "ok" },
    { type: "task.artifact_created", taskId: "team" },
    { type: "approval.required", taskId: "team", desktopOnly: true, actionType: "computer.click" },
    { type: "approval.required", taskId: "team", payload: { externalOutput: true } },
    { type: "task.renamed", taskId: "hidden", title: secret },
    { type: "task.renamed", taskId: "mixed", title: secret }
  ]) {
    const seq = db.appendTaskEvent(event.taskId, event);
    hub.runtime.events.emit({ ...event, seq });
  }
  const live = phone.events.filter(e => e.seq > initialSeq);
  const replay = await view("task.events", { sinceSeq: initialSeq });
  assert.deepEqual(live.map(e => e.type), ["task.renamed"]);
  assert.deepEqual(replay.events.map(({ event, seq }) => ({ ...event, seq })), live);
  assert.equal(replay.nextSinceSeq, db.getMaxTaskEventSeq());
  const tail = await view("task.events", { taskId: "team", tail: true });
  assert.deepEqual(tail.events.map(e => e.event.type), ["task.renamed"]);
  hub.runtime.events.emit({ type: "remote.rows_changed", scope: "active", snapshotId: secret,
    changedIds: ["team", "hidden"], removedIds: ["mixed"] });
  assert.deepEqual(phone.events.at(-1).changedIds, ["team"]);
  assert.deepEqual(phone.events.at(-1).removedIds, []);
  const message = db.appendGroupMessage({ groupId, sender: "bot", botId, kind: "text", content: "hi", taskId: null,
    meta: { revision: 1, thinking: secret, requestHash: secret } });
  hub.runtime.events.emit({ type: "group.message", groupId, message });
  assert.ok(!phone.events.some(e => e.type === "group.message"));
  phone.close();
  engineSettings.update({ remote: { allowGroupRead: true } });
  phone = pairedClient(hub);
  assert.deepEqual(groupAccess(phone.capabilities), { read: true, send: false, decide: false });
  const [groups, bots] = await Promise.all([view("group.list"), view("bot.list")]);
  assert.deepEqual(groups.map(g => g.id), ["team"]);
  assert.deepEqual(bots.map(bot => bot.id), [botId]);
  assert.deepEqual(Object.keys(bots[0]).sort(), ["avatar", "enabled", "id", "name"]);
  assert.ok(!JSON.stringify([groups, bots]).includes(workspace));
  const [history, members, decisions] = await Promise.all([view("group.messages", { groupId, limit: 200 }),
    view("group.members", { groupId }), view("group.gate.list", { groupId })]);
  assert.equal(members.length, 1);
  assert.equal(decisions.gates.length, 1);
  assert.equal(history.messages.length, 1);
  hub.runtime.events.emit({ type: "group.message", groupId, message });
  assert.deepEqual(phone.events.at(-1).message, history.messages[0]);
  hub.runtime.events.emit({ type: "group.message", groupId: "hidden", message: { ...message, groupId: "hidden", content: secret } });
  assert.ok(!JSON.stringify([groups, bots, history, phone.events]).includes(secret));
  const send = { groupId, mode: "chat", content: "hello", requestId: "same" };
  const decision = { groupId, gateId: groupId, status: "resolved", selectedOption: "A" };
  await deny("group.send", send);
  await deny("group.gate.resolve", decision);
  await deny("group.messages", { groupId: "hidden" });
  await deny("group.delete", { groupId });
  phone.close();
  engineSettings.update({ remote: { allowGroupDispatch: true } });
  phone = pairedClient(hub);
  assert.deepEqual(groupAccess(phone.capabilities), { read: true, send: true, decide: false });
  await deny("group.gate.resolve", decision);
  await deny("group.send", { ...send, skillIds: ["local"] });
  await deny("group.send", { ...send, mode: "board" });
  let turns = 0;
  hub.runtime.discussion.runGroupChatDiscussion = async () => { turns++; };
  const accepted = await view("group.send", send);
  assert.equal((await view("group.send", send)).messageId, accepted.messageId);
  assert.equal(turns, 1);
  await assert.rejects(view("group.send", { ...send, content: "different" }), e => e.code === -32041);
  phone.close();
  engineSettings.update({ remote: { allowGroupDecisions: true } });
  phone = pairedClient(hub);
  assert.equal(groupAccess(phone.capabilities).decide, true);
  assert.equal((await view("group.send", send)).duplicated, true);
  await deny("group.gate.resolve", { ...decision, gateId: "hidden" });
  await deny("group.gate.resolve", { ...decision, selectedOption: "B" });
  assert.equal((await view("group.gate.resolve", decision)).gate.status, "resolved");
  assert.ok(phone.events.some(e => e.type === "group.gate.updated" && e.gate.status === "resolved"));
  assert.equal(db.getDecisionGate("hidden").status, "pending");
  const create = { name: "Mobile team", projectPath: workspace, memberIds: [botId] };
  await deny("group.create", create);
  await deny("group.thread.list", { groupId });
  await assert.rejects(view("group.send", { ...send, content: "暂停计划", requestId: "no-control" }));
  await deny("group.soul.get", { groupId });
  await deny("group.rename", { groupId, name: "private" });
  phone.close();
  engineSettings.update({ remote: { allowGroupManagement: true } });
  phone = pairedClient(hub);
  assert.ok(phone.capabilities.includes("remote.groups.manage.v1"));
  await deny("group.create", { ...create, projectPath: other });
  await deny("group.create", { ...create, memberIds: ["other-bot"] });
  await deny("group.create", { ...create, isolation: "local" });
  await deny("group.create", { ...create, projectPaths: [other] });
  await deny("group.thread.create", { groupId: "hidden" });
  await deny("group.soul.get", { groupId: "hidden" });
  const made = await view("group.create", create);
  assert.deepEqual(Object.keys(made), ["id"]);
  assert.equal(db.getGroup(made.id).isolation, "worktree");
  await view("group.rename", { groupId: made.id, name: "Updated" });
  assert.equal(db.getGroup(made.id).name, "Updated");
  const thread = await view("group.thread.create", { groupId, title: "Independent" });
  await deny("group.messages", { groupId: made.id, threadId: thread.id });
  await deny("group.send", { ...send, groupId: made.id, threadId: thread.id });
  const separate = { ...send, requestId: "isolated", threadId: thread.id, content: "only-here" };
  await view("group.send", separate);
  assert.ok((await view("group.messages", { groupId, threadId: thread.id })).messages.some(m => m.content === separate.content));
  assert.ok(!(await view("group.messages", { groupId })).messages.some(m => m.content === separate.content));
  assert.ok(!JSON.stringify(await view("group.thread.list", { groupId })).includes(separate.content));
  assert.ok(!JSON.stringify(await view("group.list", { overview: true })).includes(secret));
  const source = db.appendGroupMessage({ groupId, threadId: thread.id, sender: "user", botId: null,
    kind: "text", content: "try plan", taskId: null });
  db.publishGroupPlan(groupId, source.id, botId, [{ key: "edit", kind: "edit", botId, title: "check UI",
    instruction: secret, dependencies: [] }], thread.id, { notice: () => ({ content: "start" }) });
  const scopedPlan = await view("group.messages", { groupId, threadId: thread.id });
  assert.equal(scopedPlan.steps[0].title, "check UI");
  assert.equal(JSON.stringify(scopedPlan).includes(secret), false);
  assert.deepEqual((await view("group.messages", { groupId })).steps, []);
  const main = db.appendGroupMessage({ groupId, sender: "user", botId: null, kind: "text", content: "main plan", taskId: null });
  db.publishGroupPlan(groupId, main.id, botId, [{ key: "edit", kind: "edit", botId, title: "main step",
    instruction: "main only", dependencies: [] }], main.threadId, { notice: () => ({ content: "main started" }) });
  await assert.rejects(view("group.send", { ...separate, content: "取消计划", requestId: "no-cancel" }));
  await view("group.send", { ...separate, content: "暂停计划", requestId: "pause" });
  assert.equal(db.currentGroupPlan(groupId, thread.id).state, "paused");
  assert.equal(db.currentGroupPlan(groupId).state, "executing");
  await deny("group.delete", { groupId: made.id });
  await deny("group.thread.delete", { groupId, threadId: thread.id });
  engineSettings.update({ remote: { allowGroupManagement: false } });
  await deny("group.messages", { groupId, threadId: thread.id });
  engineSettings.update({ remote: { allowedProjects: [other] } });
  await deny("group.messages", { groupId });
  await deny("group.send", send);
  await deny("task.cancel", { taskId: "team" });
  const refreshed = await view("task.list", { acceptRowDelta: true, afterSnapshotId: first.snapshotId });
  assert.deepEqual(refreshed.rows.map(r => r.id), ["hidden"]);
  phone.events.length = 0;
  hub.runtime.events.emit({ type: "group.message", groupId, message });
  assert.equal(phone.events.length, 0);
  phone.close();
}
