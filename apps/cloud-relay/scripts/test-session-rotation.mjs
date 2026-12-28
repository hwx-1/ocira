import assert from "node:assert/strict";
import { after, test } from "node:test";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "ocira-session-rotation-"));
process.env.CLOUD_RELAY_HOME = root;
process.env.DATABASE_URL = "";
process.env.AUTH_JWT_SECRET = randomBytes(32).toString("hex");
const { createDb } = await import("../src/db/index.ts");
const { AccountService } = await import("../src/auth/service.ts");
const { sha256, randomToken } = await import("../src/auth/tokens.ts");
const db = await createDb();
const service = new AccountService(db);
after(async () => {
  await db.close();
  rmSync(root, { recursive: true, force: true });
});

async function account() {
  const id = randomUUID();
  const token = randomToken(32);
  await db.query("INSERT INTO users (id,email,display_name,created_at) VALUES ($1,$2,$1,1)", [id, id + "@example.test"]);
  await db.query("INSERT INTO auth_sessions (token_hash,user_id,device_name,expires_at,created_at,last_seen_at) VALUES ($1,$2,'QA',$3,1,1)",
    [sha256(token), id, Date.now() + 60_000]);
  return { id, token, rows: () => db.query("SELECT revoked,replaced_by FROM auth_sessions WHERE user_id = $1", [id]) };
}

test("exactly one successor can commit and replay protection persists after the 401", async () => {
  const a = await account();
  const b = await account();
  const result = await Promise.allSettled([service.refresh(a.token), service.refresh(a.token)]);
  assert.equal(result.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(result.find(r => r.status === "rejected").reason.httpStatus, 401);
  const rows = await a.rows();
  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.replaced_by).length, 1);
  assert.ok(rows.every(row => row.revoked));
  assert.equal((await b.rows())[0].revoked, false);
});

test("a failed predecessor write rolls back the successor in the same connection", async () => {
  const a = await account();
  const broken = new AccountService({
    transaction: fn => db.transaction(tx => fn({
      query(sql, params) {
        if (sql.includes("replaced_by =")) throw new Error("interrupted");
        return tx.query(sql, params);
      }
    }))
  });
  await assert.rejects(broken.refresh(a.token), /interrupted/);
  assert.deepEqual(await a.rows(), [{ revoked: false, replaced_by: null }]);
  const rotated = await service.refresh(a.token);
  assert.equal(rotated.user.id, a.id);
  assert.notEqual(rotated.refreshToken, a.token);
  assert.equal((await a.rows()).filter(row => !row.revoked).length, 1);
});

test("expired desktop login rotates once, drains SQLite history and rejects stale and cross-account reads",
  { timeout: 90000 }, async t => {
    const { startIsolatedDaemon } = await import("../../../packages/agent-daemon/src/testing/isolated-daemon.ts");
    const { createHttpServer } = await import("../src/http/server.ts");
    const { HistoryService } = await import("../src/history/service.ts");
    const { AccountBotService } = await import("../src/bots/service.ts");
    const { ChatService } = await import("../src/chat/service.ts");
    const { ProfileService } = await import("../src/auth/profile-service.ts");
    const { AttachmentService } = await import("../src/attachments/service.ts");
    const { LocalPrivateObjectStore } = await import("../src/storage/object-store.ts");
    const attachments = new AttachmentService(db, new LocalPrivateObjectStore(join(root, "objects")), process.env.AUTH_JWT_SECRET);
    const gateway = { handleModels: (_, res) => res.end('{"data":[]}') };
    const { server } = createHttpServer(service, null, gateway, null,
      new ChatService(db), new HistoryService(db), attachments, new ProfileService(db), { bots: new AccountBotService(db) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    const cloudUrl = "http://127.0.0.1:" + server.address().port;
    const client = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR, startupTimeoutMs: 45000 });
    t.after(() => client.stop());
    const { rpc } = client;
    const Database = createRequire(new URL("../../../packages/agent-daemon/package.json", import.meta.url))("better-sqlite3");
    const a = await account(), b = await account();
    const login = async (user, expired = false) => {
      const session = await service.refresh(user.token);
      if (expired) session.accessExpiresAt = Date.now() - 1000;
      const current = await rpc("cloud.status");
      const status = await rpc("cloud.session", { cloudUrl, session, expectedSessionId: current.sessionId });
      assert.equal(status.userId, user.id);
      assert.doesNotMatch(JSON.stringify(status), /accessToken|refreshToken/);
      return { accountId: status.userId, sessionId: status.sessionId };
    };
    const owner = await login(a, true);
    const different = await account();
    const mismatched = await service.refresh(different.token);
    mismatched.user.id = a.id;
    await assert.rejects(rpc("cloud.session", { cloudUrl, session: mismatched, expectedSessionId: owner.sessionId }), /不匹配/);
    assert.equal((await rpc("cloud.status")).sessionId, owner.sessionId);
    const local = new Database(join(client.home, "agent-daemon.db"), { fileMustExist: true });
    try {
      const now = Date.now();
      local.prepare("INSERT INTO chat_sessions(id,title,created_at,updated_at) VALUES ('qa','QA',?,?)").run(now, now);
      local.prepare("INSERT INTO chat_messages(session_id,role,content,created_at) VALUES ('qa','user','rotation-check',?)").run(now);
      local.prepare("INSERT INTO tasks(id,prompt,workspace_path,status,created_at,updated_at) VALUES ('qa-task','QA',?,'completed',?,?)")
        .run(client.workspace, now, now);
      local.prepare("INSERT INTO task_events(task_id,event_json,created_at) VALUES ('qa-task',?,?)")
        .run(JSON.stringify({ type: "task.finished" }), now);
    } finally { local.close(); }
    const list = scope => rpc("cloud.history", { kind: "conversations", ...scope });
    await Promise.all([rpc("history.syncNow"), ...Array.from({ length: 5 }, () => list(owner))]);
    let state;
    for (let i = 0; i < 200; i++) {
      state = await rpc("history.syncStatus");
      if (!state.syncing && (state.lastError || state.lastSuccessAt)) break;
      await delay(25);
    }
    assert.equal(state.lastError, null);
    assert.ok(state.lastSuccessAt);
    assert.deepEqual([state.pendingConversations, state.pendingTasks, state.pendingEvents], [0, 0, 0]);
    // The seeded predecessor, login and exactly one shared refresh.
    assert.equal((await a.rows()).length, 3);
    assert.equal((await a.rows()).filter(row => !row.revoked).length, 1);
    const first = await list(owner);
    assert.equal(first.ok, true, first.error);
    assert.equal(first.data.conversations.length, 1);
    const conversationId = first.data.conversations[0].id;
    const messages = scope => rpc("cloud.history", { ...scope, kind: "messages", conversationId });
    const page = await messages(owner);
    assert.equal(page.ok, true, page.error);
    assert.equal(page.data.conversationId, conversationId);
    assert.deepEqual(page.data.messages.map(row => row.content), ["rotation-check"]);
    const events = await rpc("cloud.history", { ...owner, kind: "events", deviceId: state.installationId, taskId: "qa-task" });
    assert.deepEqual(events, { ok: true, data: { count: 1, lastSeq: 1 } });
    const other = await login(b);
    assert.equal((await messages(owner)).accountChanged, true);
    assert.equal((await messages(other)).status, 404);
    assert.deepEqual((await list(other)).data.conversations, []);
    await assert.rejects(rpc("cloud.session", { session: null, expectedSessionId: owner.sessionId }), /已切换/);
    assert.equal((await rpc("cloud.status")).userId, b.id);
    await rpc("cloud.session", { session: null, expectedSessionId: other.sessionId });
    assert.equal((await rpc("cloud.status")).linked, false);
    assert.ok((await b.rows()).every(row => row.revoked));
  });
