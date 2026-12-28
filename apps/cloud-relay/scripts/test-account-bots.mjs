import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { windowsTestHome } from "../../../packages/agent-daemon/src/testing/windows-environment.ts";

// A real relay with temporary PGlite, and isolated desktop processes using
// the same stdio RPCs as Tauri. No user files, remote models or real accounts.
const root = mkdtempSync(join(tmpdir(), "ocira-account-bots-"));
process.env.CLOUD_RELAY_HOME = root;
process.env.DATABASE_URL = "";
process.env.AUTH_JWT_SECRET = randomBytes(32).toString("hex");
const { createDb } = await import("../src/db/index.ts");
const { AccountBotService } = await import("../src/bots/service.ts");
const { createHttpServer } = await import("../src/http/server.ts");
const { signAccessToken } = await import("../src/auth/tokens.ts");
const db = await createDb();
const bots = new AccountBotService(db);
const gateway = { handleModels: (_, res) => res.end('{"data":[]}') };
const history = { syncBatch: async () => ({ accepted: true }) };
const { ProfileService } = await import("../src/auth/profile-service.ts");
const { AttachmentService } = await import("../src/attachments/service.ts");
const { LocalPrivateObjectStore } = await import("../src/storage/object-store.ts");
const attachments = new AttachmentService(db, new LocalPrivateObjectStore(join(root, "objects")), process.env.AUTH_JWT_SECRET);
const { server } = createHttpServer(null, null, gateway, null, null, history, attachments, new ProfileService(db), { bots });
server.listen(0, "127.0.0.1");
await once(server, "listening");
const cloudUrl = "http://127.0.0.1:" + server.address().port;
after(async () => {
  server.closeAllConnections();
  server.close();
  await db.close();
  rmSync(root, { force: true, recursive: true });
});

async function account(id) {
  const email = id + "@example.invalid";
  await db.query("INSERT INTO users (id,email,display_name,created_at) VALUES ($1,$2,$1,1)", [id, email]);
  return {
    user: { id, email, displayName: id, emailVerified: true, createdAt: 1 },
    accessToken: (await signAccessToken(id, email)).token, refreshToken: "fixture",
    accessExpiresAt: Date.now() + 600000, refreshExpiresAt: Date.now() + 900000
  };
}

async function call(session, route, method = "GET", body, expected = 200) {
  const headers = { "Content-Type": "application/json" };
  if (session) headers.Authorization = "Bearer " + session.accessToken;
  const response = await fetch(cloudUrl + "/v1/bots" + route, { method, headers, body: JSON.stringify(body) });
  assert.equal(response.status, expected);
  if (method === "GET") assert.match(response.headers.get("cache-control"), /no-store/);
  return response.json();
}

test("only the account owner can access a profile, stale updates cannot undo a deletion", async () => {
  const a = await account("writer");
  const b = await account("other");
  const id = "/bot_shared";
  const profile = {
    format: 1, name: "QA", avatar: "Q", templateId: null, persona: "", accentColor: null, expertId: null,
    preferredModelId: null, reasoningEffort: "default", enabled: true, soul: "文".repeat(21000), skills: []
  };
  const put = (data, status) => call(a, id, "PUT", { baseVersion: null, profile: data }, status);
  await call(null, "", "GET", undefined, 401);
  await put({ ...profile, directory: "/private" }, 400);
  await put({ ...profile, soul: "文".repeat(22000) }, 400);
  await put({ ...profile, skills: [{ id: "../unsafe", content: "x" }] }, 400);
  const first = await put(profile);
  assert.deepEqual(await put(profile), first);
  await call(b, id, "GET", undefined, 404);
  assert.deepEqual((await call(b, "")).bots, []);
  const next = { profile: { ...profile, name: "Review" }, baseVersion: first.version };
  await call(a, id, "PUT", next);
  await call(a, id, "PUT", { ...next, profile }, 409);
  assert.equal((await call(a, id)).profile.name, "Review");
  await call(a, id, "DELETE");
  await call(a, id, "DELETE");
  await put(profile, 409);
  await call(a, id, "GET", undefined, 404);
  assert.deepEqual((await call(a, "")).bots, [{ id: "bot_shared", version: null }]);
  await call(b, id, "PUT", { baseVersion: null, profile });
  await db.query("UPDATE users SET status='disabled' WHERE id=$1", [b.user.id]);
  await call(b, "", "GET", undefined, 403);
});

function desktop(name) {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  const binary = process.env.BOT_TEST_SIDECAR;
  const child = spawn(binary || process.execPath, binary ? [] : ["--import", "tsx", "src/index.ts"], {
    cwd: new URL("../../../packages/agent-daemon/", import.meta.url),
    env: {
      ...windowsTestHome(home), PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home,
      DAEMON_DB_PATH: join(home, "engine.db"), MYAGENT_TRANSPORT: "stdio",
      EXPERTS_DIR: join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
    }
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let log = "", id = 0;
  child.stderr.on("data", data => { log = (log + data).slice(-1500); });
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    while (true) {
      const line = await lines.next();
      if (line.done) throw new Error(log);
      const msg = JSON.parse(line.value);
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  return {
    home, rpc,
    login: session => rpc("cloud.session", { cloudUrl, session }),
    async settled(phase = "synced") {
      for (let i = 0; i < 300; i++) {
        const status = await rpc("bot.syncStatus");
        if (status.phase !== "syncing") {
          assert.equal(status.phase, phase, JSON.stringify(status));
          return status;
        }
        await delay(20);
      }
      assert.fail("Bot backup did not settle");
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, "exit");
      child.stdin.end();
      await exit;
    }
  };
}

test("two desktop homes restore multiple identities at login without copying local state", { timeout: 60000 }, async t => {
  const user = await account("alice");
  const other = await account("bob");
  const a = desktop("old");
  const b = desktop("new");
  t.after(async () => { await Promise.all([a.close(), b.close()]); });
  await a.login(user);
  const original = await a.rpc("bot.create", {
    name: "同名", persona: "审阅改动", avatar: "owl", accentColor: "#113355",
    preferredModelId: "cloud-review", reasoningEffort: "high", agentRunner: "codex",
    projectPath: a.home, approvalMode: "policy"
  });
  const botId = original.id;
  writeFileSync(join(original.directory, "connectors.json"), '[{"token":"local-secret"}]');
  writeFileSync(join(original.directory, "mcp.json"), '[{"command":"local-command"}]');
  await a.rpc("bot.files.save", { botId, file: "MEMORY.md", content: "private-memory" });
  await a.rpc("bot.files.save", { botId, file: "SOUL.md", content: "# 手写的职责" });
  await a.rpc("bot.skills.save", { botId, skillId: "review", content: "检查覆盖率" });
  await a.rpc("bot.automation.create", { botId, name: "local", prompt: "local-job", triggerType: "manual" });
  const second = await a.rpc("bot.create", { name: "同名", enabled: false });
  await a.settled();
  const saved = JSON.stringify(await call(user, "/" + botId));
  assert.doesNotMatch(saved, /private-memory|local-secret|local-command|local-job|projectPath|directory|approvalMode|agentRunner/);
  assert.ok(!saved.includes(a.home));
  await b.login(other);
  await b.settled();
  assert.deepEqual(await b.rpc("bot.list"), []);
  await b.login(user);
  await b.settled();
  const restored = await b.rpc("bot.list");
  assert.equal(restored.length, 2);
  const copy = restored.find(x => x.id === botId);
  assert.ok(copy.directory.startsWith(b.home));
  for (const field of ["name", "avatar", "persona", "expertId", "preferredModelId", "reasoningEffort"]) {
    assert.equal(copy[field], original[field]);
  }
  assert.equal(copy.projectPath, null);
  assert.equal(copy.agentRunner, "builtin");
  assert.equal(copy.approvalMode, "manual");
  assert.equal(restored.find(x => x.id === second.id).enabled, false);
  assert.equal((await b.rpc("bot.files.get", { botId, file: "SOUL.md" })).content, "# 手写的职责");
  assert.doesNotMatch((await b.rpc("bot.files.get", { botId, file: "MEMORY.md" })).content, /private-memory/);
  assert.equal((await b.rpc("bot.skills.list", { botId }))[0].content, "检查覆盖率");
  assert.deepEqual((await b.rpc("bot.automation.list", { botId })).automations, []);
  await b.login(other);
  await b.settled();
  assert.deepEqual(await b.rpc("bot.list"), []);
  await assert.rejects(b.rpc("bot.get", { botId }));
  await b.login(user);
  await b.settled();
  assert.equal((await b.rpc("bot.list")).length, 2);
  await b.rpc("bot.update", { botId, name: "新电脑编辑" });
  await b.settled();
  await a.rpc("bot.update", { botId, name: "旧电脑编辑" });
  await a.settled("partial");
  assert.equal((await call(user, "/" + botId)).profile.name, "新电脑编辑");
  assert.equal((await a.rpc("bot.get", { botId })).name, "旧电脑编辑");
  await b.rpc("bot.delete", { botId: second.id });
  await b.settled();
  await a.rpc("bot.syncNow");
  await a.settled("partial");
  await call(user, "/" + second.id, "GET", undefined, 404);
  assert.equal((await a.rpc("bot.list")).length, 2);
  assert.deepEqual((await call(other, "")).bots, []);
});

test("saved login upgrades old Bots, retries offline changes and never uploads suspected credentials", { timeout: 45000 }, async t => {
  const user = await account("legacy");
  const home = join(root, "legacy");
  mkdirSync(home);
  const Database = createRequire(new URL("../../../packages/agent-daemon/package.json", import.meta.url))("better-sqlite3");
  const old = new Database(join(home, "engine.db"));
  old.exec(`CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL,
    expert_id TEXT NOT NULL, persona TEXT NOT NULL, preferred_model_id TEXT, created_at INTEGER, updated_at INTEGER);
    INSERT INTO bots VALUES ('bot_old', 'Old', 'X', '', 'Review', NULL, 1, 1);`);
  old.close();
  writeFileSync(join(home, "cloud-session.json"), JSON.stringify({ cloudUrl, session: user }));
  let app = desktop("legacy");
  t.after(() => app.close());
  await app.settled();
  assert.equal((await call(user, "/bot_old")).profile.name, "Old");
  await app.rpc("bot.files.save", { botId: "bot_old", file: "SOUL.md", content: "api_key = syntheticcredential" });
  const partial = await app.settled("partial");
  assert.deepEqual(partial.issues, [{ id: "bot_old", reason: "invalid" }]);
  assert.doesNotMatch((await call(user, "/bot_old")).profile.soul, /syntheticcredential/);
  await db.query("UPDATE users SET status='disabled' WHERE id=$1", [user.user.id]);
  await app.rpc("bot.files.save", { botId: "bot_old", file: "SOUL.md", content: "offline change" });
  await app.settled("offline");
  await app.close();
  await db.query("UPDATE users SET status='active' WHERE id=$1", [user.user.id]);
  app = desktop("legacy");
  await app.settled();
  assert.equal((await call(user, "/bot_old")).profile.soul, "offline change");
  assert.equal((await app.rpc("bot.list")).length, 1);
});

test("a local Bot needs an explicit binding and switching accounts cancels a pending download", { timeout: 45000 }, async t => {
  const user = await account("local");
  const other = await account("switch");
  const a = desktop("local");
  const b = desktop("pending");
  t.after(async () => { await Promise.all([a.close(), b.close()]); });
  const bot = await a.rpc("bot.create", { name: "Local" });
  await a.login(user);
  assert.deepEqual((await a.settled("partial")).issues, [{ id: bot.id, reason: "unbound" }]);
  assert.deepEqual((await call(user, "")).bots, []);
  await a.rpc("bot.bindAccount", { botId: bot.id });
  await a.settled();
  const get = bots.get.bind(bots);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  bots.get = async (...args) => {
    const data = await get(...args);
    started.resolve();
    await pending.promise;
    return data;
  };
  try {
    await b.login(user);
    await started.promise;
    await b.login(other);
  } finally {
    pending.resolve();
    bots.get = get;
  }
  await b.settled();
  assert.deepEqual(await b.rpc("bot.list"), []);
  assert.deepEqual((await call(other, "")).bots, []);
  await b.login(user);
  await b.settled();
  assert.equal((await b.rpc("bot.list"))[0].id, bot.id);
});
