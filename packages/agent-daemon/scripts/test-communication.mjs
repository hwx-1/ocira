// Run via pnpm --filter @myagent/daemon test:communication.
// Real HTTP, SQLite files, relay migrations and separate host processes. Only
// the model executor and HTTP authentication are replaced. No user profile.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const online = process.argv[2] === "--online";
const child = online || process.argv[2] === "--host";
const home = child ? process.env.MYAGENT_HOME : fs.mkdtempSync(path.join(os.tmpdir(), "ocira-communication-"));
const workspace = path.join(home, "project");
const user = "test-user";
const marker = "recall-probe-329";
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, MYAGENT_HOME: home, CLOUD_RELAY_HOME: home,
  DATABASE_URL: "", AUTH_JWT_SECRET: "only-for-the-isolated-communication-test",
  DAEMON_DB_PATH: path.join(home, online ? "online.db" : child ? "host.db" : "history.db"),
  EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
});

// Enter via the production JSON-RPC dispatcher with fresh transport ids in
// each process. Only the final model execution is replaced in this fixture.
async function onlineHost() {
  const { DaemonControlHub } = await import("../src/transport/ws-server.ts");
  const { daemonDb } = await import("../src/db/sqlite.ts");
  const { engineSettings } = await import("../src/system/settings.ts");
  engineSettings.update({ remote: { enabled: true, allowDispatch: true } });
  const hub = new DaemonControlHub("stdio");
  const executions = path.join(home, "online-runs");
  hub.runtime.tasks.lifecycle.launchTask = taskId => {
    fs.appendFileSync(executions, "task " + taskId + "\n");
    return "queued";
  };
  hub.runtime.chatStream.runChatStream = async (_ws, chatId) => {
    fs.appendFileSync(executions, "chat " + chatId + "\n");
  };
  let next = 0;
  function connect(pairingId) {
    const socket = new EventEmitter();
    socket.readyState = 1;
    const pending = new Map();
    socket.send = payload => {
      const frame = JSON.parse(payload);
      pending.get(frame.id)?.(frame);
      pending.delete(frame.id);
    };
    hub.attachClient(socket, { trusted: true, pairingId });
    return (method, params) => new Promise(resolve => {
      const id = String(process.pid) + "-" + ++next;
      pending.set(id, resolve);
      socket.emit("message", JSON.stringify({ jsonrpc: "2.0", method, params, id }));
    });
  }
  const call = connect("p");
  const invalid = await call("task.start", { requestId: "invalid", workspace, prompt: {} });
  assert.equal(invalid.error.code, -32602);
  assert.equal(invalid.error.requestId, "invalid");
  assert.equal(invalid.error.acceptance, "rejected");
  assert.equal((await call("no.such.method", {})).error.code, -32601);
  assert.equal((await call("task.start", [])).error.code, -32602);
  assert.equal((await call("remote.ack", { streamToken: "x", seq: "1" })).error.code, -32602);
  assert.equal((await call("group.send", { groupId: "g", content: "invalid" })).error.acceptance, "rejected");
  const duplicate = async (method, params) => {
    const [first, retry] = await Promise.all([call(method, params), call(method, params)]);
    assert.ifError(first.error);
    assert.ifError(retry.error);
    assert.equal(retry.result.duplicated, true);
    if (process.argv[3] === "restart") assert.equal(first.result.duplicated, true);
    for (const field of ["taskId", "followUpId", "sessionId", "chatId"]) {
      assert.equal(first.result[field], retry.result[field]);
    }
    return first.result;
  };
  const start = { workspace, isolation: "local", requestId: "same", prompt: "run once" };
  const { taskId } = await duplicate("task.start", start);
  const { followUpId } = await duplicate("task.followUp", { taskId, requestId: "same", prompt: "once" });
  assert.equal(daemonDb.listQueuedFollowUps(taskId).length, 1);
  assert.equal(daemonDb.listQueuedFollowUps(taskId)[0].id, followUpId);
  const chat = { requestId: "same", messages: [{ role: "user", content: "one chat" }] };
  const { chatId, sessionId } = await duplicate("chat.send", chat);
  assert.equal(daemonDb.getChatMessages(sessionId, -1).length, 1);
  assert.equal((await call("task.start", { ...start, prompt: "changed" })).error.code, -32041);
  assert.equal((await call("chat.send", { ...chat, strict: true })).error.code, -32041);
  assert.equal(daemonDb.listTasks(100).length, 1);
  assert.equal(fs.readFileSync(executions, "utf8"), "task " + taskId + "\nchat " + chatId + "\n");
  if (process.argv[3] === "restart") {
    const other = await connect("other-pairing")("chat.send", chat);
    assert.ifError(other.error);
    assert.notEqual(other.result.sessionId, sessionId);
    assert.equal(daemonDb.db.prepare("SELECT COUNT(*) n FROM command_receipts").get().n, 4);

    // A failed receipt write must roll back a worker instruction in the same transaction.
    hub.runtime.tasks.workers.continueWorkerInstructions = async () => {};
    daemonDb.createWorker({ id: "worker", taskId: "work", projectPath: workspace, agentKind: "builtin" });
    daemonDb.createTask({ id: "work", prompt: "test", workerId: "worker", workspacePath: workspace });
    const forward = { taskId: "work", prompt: "worker test", requestId: "worker-intent" };
    daemonDb.db.exec("CREATE TEMP TRIGGER reject_receipt BEFORE INSERT ON command_receipts BEGIN SELECT RAISE(ABORT,'fault'); END");
    assert.match((await call("task.followUp", forward)).error.message, /fault/);
    assert.equal(daemonDb.countQueuedWorkerInstructions("worker"), 0);
    daemonDb.db.exec("DROP TRIGGER reject_receipt");
    const first = await call("task.followUp", forward);
    assert.ifError(first.error);
    const replay = await call("task.followUp", forward);
    assert.equal(replay.result.instructionId, first.result.instructionId);
    assert.equal(daemonDb.countQueuedWorkerInstructions("worker"), 1);
    const { pairedScope } = await import("./test-paired-scope.mjs");
    await pairedScope(hub, workspace);
  }
}

async function runHost() {
  const [, , , cloudUrl, hostId, attempt] = process.argv;
  const { engineSettings } = await import("../src/system/settings.ts");
  const { remoteManager: remote } = await import("../src/system/remote.ts");
  const { DaemonControlHub } = await import("../src/transport/ws-server.ts");
  const { daemonDb } = await import("../src/db/sqlite.ts");
  const hub = new DaemonControlHub("stdio");
  await hub.ready;
  engineSettings.update({ remote: { enabled: true, allowDispatch: true, allowedProjects: [workspace] } });
  const { cloudSession } = await import("../src/system/cloud-session.ts");
  cloudSession.status = () => ({ linked: true, cloudUrl, userId: user, email: user });
  Object.assign(remote.store, { hostId, account: user, hostToken: "fixture" });
  remote.getHostCredentials = async () => ({ cloudUrl, hostId, hostToken: "fixture" });
  hub.runtime.tasks.lifecycle.launchTask = id => {
    fs.appendFileSync(path.join(home, "launches"), id + "\n");
    return "queued";
  };
  remote.attachHub(hub);
  const stats = await remote.drainOfflineCommands(async (url, options) => {
    // Hard exit after the business transaction, before the first ACK reaches the relay.
    if (attempt === "1" && url.endsWith("/ack")) process.exit(0);
    return fetch(url, options);
  });
  assert.equal(daemonDb.listTasks(100).filter(t => t.prompt === marker).length, 1);
  assert.equal(stats.pendingAcks, attempt === "2" ? 1 : 0);
  assert.equal(stats.completed, attempt === "2" ? 0 : 1);
  assert.equal(stats.replayed, attempt === "2" ? 1 : 0);
  daemonDb.close();
}

async function regression() {
  fs.mkdirSync(workspace);
  for (const phase of ["initial", "restart"]) {
    await promisify(execFile)(process.execPath, [
      "--import", "tsx", fileURLToPath(import.meta.url), "--online", phase
    ], { timeout: 45000 });
  }
  console.log("PASS mobile handshake, project scope, replay, group permissions, decisions and retries");
  console.log("PASS JSON-RPC validation, concurrent commands, restart, conflict and pairing isolation");
  const { createDb } = await import("../../../apps/cloud-relay/src/db/index.ts");
  const { HistoryService } = await import("../../../apps/cloud-relay/src/history/service.ts");
  const { RemoteService } = await import("../../../apps/cloud-relay/src/remote/service.ts");
  const { OfflineCommandService } = await import("../../../apps/cloud-relay/src/remote/offline-queue.ts");
  const { HistorySyncManager } = await import("../src/system/history-sync.ts");
  const { daemonDb: db } = await import("../src/db/sqlite.ts");
  const relay = await createDb();
  const history = new HistoryService(relay);
  const offline = new OfflineCommandService(relay);
  const batches = [];
  let hostId, commandId;
  let ack = 0, loseCut = true;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const send = value => res.end(JSON.stringify(value));
      if (req.url === "/v1/history/sync") {
        batches.push(body);
        const result = await history.syncBatch(user, body);
        if (loseCut && body.historyChanges) {
          loseCut = false;
          return res.writeHead(503).end();
        }
        return send(result);
      }
      assert.equal(req.headers["x-host-token"], "fixture");
      if (req.url.endsWith("/pull")) return send({ commands: await offline.pullForHost(hostId, body.limit) });
      assert.ok(req.url.endsWith("/" + commandId + "/ack"));
      if (++ack === 1) return res.writeHead(503).end();
      const command = await offline.ackFromHost(hostId, commandId, body);
      if (ack === 2) return res.writeHead(503).end(); // committed but response lost
      send({ command });
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });
  try {
    await relay.query(`INSERT INTO users (id,email,password_hash,email_verified,display_name,created_at)
      VALUES ($1,'fixture@example.invalid','unused',TRUE,'Test',$2)`, [user, Date.now()]);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const cloudUrl = "http://127.0.0.1:" + server.address().port;
    ({ hostId } = await new RemoteService(relay).registerHost(user, { deviceName: "Fixture", platform: "darwin arm64" }));
    const input = { hostId, clientCommandId: "same-command", actionType: "task.start",
      payload: { prompt: marker, workspace, isolation: "local" } };
    const results = await Promise.all([offline.enqueue(user, input), offline.enqueue(user, input)]);
    commandId = results[0].command.id;
    assert.equal(results[1].command.id, commandId);
    assert.equal(results.filter(r => r.deduplicated).length, 1);
    const host = n => promisify(execFile)(process.execPath, [
      "--import", "tsx", fileURLToPath(import.meta.url), "--host", cloudUrl, hostId, String(n)
    ], { timeout: 45000 });
    await host(1);
    assert.equal((await offline.maintenance(Date.now() + 61000)).requeued, 1);
    await host(2);
    await host(3);
    const [saved] = await offline.listForUser(user);
    assert.equal(saved.result.phase, "accepted");
    assert.equal(fs.readFileSync(path.join(home, "launches"), "utf8"), saved.result.taskId + "\n");
    assert.equal(ack, 3);
    console.log("PASS concurrent enqueue, process death, lease expiry, ACK loss and replay");

    const cloud = { status: () => ({ linked: true, userId: user, cloudUrl }), getAccessToken: async () => "fixture" };
    const connect = () => new HistorySyncManager({ db, homeDir: home, cloud, autoStart: false });
    let manager = connect();
    const id = "task-1";
    db.createTask({ id, prompt: marker, workspacePath: workspace, execution: { prompt: marker, attachmentIds: [] } });
    db.updateTaskStatus(id, "completed");
    db.createApproval({ id: "decision", taskId: id, actionType: "fs.writeFile", summary: marker, payload: { text: marker } });
    db.resolveApproval("decision", true);
    db.appendTaskEvent(id, { type: "approval.required", taskId: id, approvalId: "decision", summary: marker });
    db.appendTaskEvent(id, { type: "task.finished", taskId: id, round: 1, finalAnswer: marker });
    db.createChatSession("chat", marker);
    for (const role of ["user", "assistant"]) {
      db.appendChatMessage({ sessionId: "chat", role, content: marker, createdAt: Date.now() });
    }
    const initial = await manager.syncNowAndWait();
    assert.equal(initial.lastError, null);
    const device = initial.installationId;
    const [conversation] = await relay.query("SELECT id FROM chat_conversations WHERE local_id='chat'");
    const page = () => history.listMessagePage(user, conversation.id, { limit: 1 });
    const task = () => history.getTask(user, device, id);
    const events = () => history.getTaskEvents(user, device, id);
    const firstPage = await page();
    assert.ok(firstPage.hasMore);
    await relay.query(`INSERT INTO cloud_attachments
      (id,user_id,device_id,conversation_id,message_key,kind,object_key,mime_type,size,created_at,updated_at)
      VALUES ('image',$1,$2,$3,$4,'image','fixture','image/png',1,1,1)`,
      [user, device, conversation.id, firstPage.messages[0].messageKey]);
    assert.ok(JSON.stringify(await task()).includes(marker));
    assert.equal((await task()).approvals.length, 1);
    const stale = batches.slice();
    db.recallTaskTurn(id, 1, 1, 0, db.getTaskRound(id, 1));
    db.recallChatMessagesFrom("chat", db.getChatMessages("chat", -1)[0].id);
    assert.ok((await manager.syncNowAndWait()).lastError);
    manager = connect();
    db.appendChatMessage({ sessionId: "chat", role: "user", content: "replacement", createdAt: Date.now() });
    assert.equal((await manager.syncNowAndWait()).lastError, null);
    const cut = batches.find(batch => batch.historyChanges);
    assert.ok(cut);
    for (const old of stale) await assert.rejects(history.syncBatch(user, old), /历史版本/);
    await history.syncBatch(user, cut);
    const queued = db.enqueueFollowUp(id, { prompt: marker, attachmentIds: [] });
    db.appendTaskEvent(id, { type: "task.follow_up_queued", taskId: id, followUpId: queued.id, prompt: marker });
    assert.equal((await manager.syncNowAndWait()).lastError, null);
    assert.equal((await task()).followUps.length, 1);
    const oldQueue = batches.at(-1);
    db.deleteQueuedFollowUp(id, queued.id);
    assert.equal((await manager.syncNowAndWait()).lastError, null);
    await assert.rejects(history.syncBatch(user, oldQueue), /历史版本/);
    const cold = new HistoryService(relay);
    const chat = await cold.listMessagePage(user, conversation.id);
    assert.deepEqual(chat.messages.map(m => m.content), ["replacement"]);
    assert.ok(chat.historyRevision > firstPage.historyRevision);
    const older = await cold.listMessagePage(user, conversation.id, { before: firstPage.nextCursor });
    assert.equal(older.historyRevision, chat.historyRevision);
    assert.equal(older.messages.length, 0);
    assert.deepEqual(await relay.query("SELECT conversation_id,message_key FROM cloud_attachments WHERE id='image'"),
      [{ conversation_id: null, message_key: null }]);
    assert.equal((await task()).followUps.length, 0);
    assert.equal((await task()).approvals.length, 0);
    assert.ok(db.db.prepare("SELECT 1 FROM approvals WHERE id='decision'").get());
    assert.equal((await events()).historyRevision, chat.historyRevision);
    assert.ok(!JSON.stringify([await task(), await events(), await cold.listConversations(user)]).includes(marker));
    const revision = chat.historyRevision;
    await assert.rejects(history.syncBatch(user, { installationId: device, previousRevision: revision,
      historyRevision: revision + 2, historyChanges: [
        { seq: revision + 1, kind: "messages", localId: "chat", fromId: 1, throughId: 100 },
        { seq: revision + 2, kind: "invalid" }
      ] }), /历史变更/);
    assert.equal((await page()).messages[0].content, "replacement");
    console.log("PASS revision rollback, lost confirmation, stale batches, pagination, attachments, queue and preview");

    // A pre-upgrade edit can have removed the local event boundary completely.
    // The relay must use its old follow-up, never the first event of the task.
    const legacy = "old-installation";
    const prior = { installationId: legacy, taskEvents: [{ taskId: id, events: [
      { seq: 1, event: { type: "task.finished", round: 1, finalAnswer: "keep" } },
      { seq: 2, event: { type: "task.follow_up", round: 2, prompt: marker } },
      { seq: 3, event: { type: "task.finished", round: 2, finalAnswer: marker } },
      { seq: 4, event: { type: "worktree.committed" } }
    ] }] };
    await history.syncBatch(user, prior);
    await history.syncBatch(user, { installationId: legacy, previousRevision: 0, historyRevision: 1,
      historyChanges: [{ kind: "rewrite", localId: id, seq: 1, fromRound: 2, fromSeq: 0, throughSeq: 4,
        preserveOperations: true, resolveLegacyBoundary: true }] });
    const previous = await history.getTaskEvents(user, legacy, id);
    assert.deepEqual(previous.events.map(r => r.seq), [1, 4]);
    assert.equal((await events()).historyRevision, revision);
    console.log("PASS legacy rewrite, earlier rounds, operation receipts and device isolation");
  } finally {
    server.close();
    db.close();
    await relay.close();
  }
}

try {
  await (online ? onlineHost() : child ? runHost() : regression());
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (!child) fs.rmSync(home, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
