// Only synthetic data, an isolated stdio daemon and a local OpenAI-compatible generator.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, request } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const endpoint = new URL(process.env.RAG_LIVE_URL ?? "http://127.0.0.1:8080/v1/chat/completions");
assert.ok(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1" && !endpoint.username && !endpoint.password);
const model = process.env.RAG_LIVE_MODEL ?? "default_model";
const engine = process.env.MYAGENT_SMOKE_SIDECAR;
const dir = fileURLToPath(new URL("../", import.meta.url));
const fixture = process.env.RAG_LIVE_FIXTURE;
const rawLegacy = process.argv.includes("--raw-legacy");
const policyCycle = process.argv.includes("--policy-cycle");
assert.ok(!rawLegacy || fixture, "--raw-legacy requires a closed RAG_LIVE_FIXTURE");
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rag-live-")));
const projectPath = fixture ? fs.realpathSync(fixture) : path.join(home, "project");
const query = (fixture ? "Volcanic eruption" : "Database backup") + ": what number was recorded? If not listed, say UNKNOWN.";
const topic = fixture ? "火山喷发" : "数据库备份";
const target = topic + "编号：72938。";
const other = topic + "编号：85623。";
const liveDb = path.join(home, "live.db");
const elapsed = start => Math.round(performance.now() - start);

// A raw run gives the daemon only originals. No benchmark tables, model
// output, statistics or membership rows are copied into its database.
function exportOriginals(db, id) {
  db.prepare("ATTACH DATABASE ? AS raw").run(liveDb);
  db.transaction(() => {
    db.exec(`CREATE TABLE raw.memories(id TEXT PRIMARY KEY, scope TEXT NOT NULL,
      project_path TEXT, content TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO raw.memories
        SELECT id,scope,project_path,content,source,created_at,updated_at FROM main.memories ORDER BY rowid`);
    assert.equal(db.prepare("UPDATE raw.memories SET content=? WHERE id=?").run(target, id).changes, 1);
  })();
  db.exec("DETACH DATABASE raw");
}

// Only accept a closed, synthetic full-ingestion benchmark. Exercise a
// record in the same bucket as the distractors on a private copy.
async function prepareFixture() {
  assert.match(path.basename(projectPath), /^ocira-vector-bench-[a-zA-Z0-9]{6}$/);
  const file = path.join(projectPath, "bench.db");
  assert.ok(fs.lstatSync(file).isFile() && !fs.existsSync(file + "-wal"));
  const copy = rawLegacy ? path.join(home, "indexed.db") : liveDb;
  fs.copyFileSync(file, copy, fs.constants.COPYFILE_FICLONE);
  const { openDatabase } = await import("../src/db/connection.ts");
  const { initializeMemory } = await import("../src/memory/storage/schema.ts");
  const { MemoryStore } = await import("../src/memory/storage/store.ts");
  const db = openDatabase(copy);
  try {
    assert.deepEqual(db.pragma("table_info(projects)").map(col => col.name), ["path"]);
    assert.ok(db.prepare("SELECT 1 FROM memory_search_terms LIMIT 1").get() ||
      (db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_postings'").get() &&
        db.prepare("SELECT 1 FROM memory_postings LIMIT 1").get()), "Use the full benchmark without --vectors");
    const { count, source } = db.prepare(`SELECT COUNT(*) AS count, source FROM memories
      WHERE scope='project' AND project_path=? AND source IN ('manual','automatic') AND pinned=0
      GROUP BY source`).get(projectPath);
    assert.ok(count >= 1000 && count === db.prepare("SELECT COUNT(*) AS n FROM memories").get().n);
    // A migrated fixture can have identical timestamps for every record.
    // Pick the last item in the *actual* recent bucket's order and restore
    // its old timestamp after editing it, including the tie-break by ID.
    if (!rawLegacy) db.transaction(() => initializeMemory(db))();
    const store = new MemoryStore(db);
    const { id, updated_at } = db.prepare(`SELECT id,updated_at FROM memories
      WHERE owner_id=? AND scope='project' AND project_path=? AND bot_id IS NULL AND pinned=0 AND source=?
      ORDER BY updated_at ASC,id DESC LIMIT 1`).get(store.currentOwner(), projectPath, source);
    if (rawLegacy) {
      exportOriginals(db, id);
      return { id, count, source };
    }
    assert.ok(store.updateMemory(id, target));
    db.prepare("UPDATE memories SET updated_at=? WHERE id=?").run(updated_at, id);
    // The daemon creates the full projects schema when opening its test copy.
    db.exec("DROP TABLE projects");
    return { id, count, source };
  } finally { db.close(); }
}

// Read-only probes cannot finish a migration or repair missing leaves on
// behalf of the daemon. In a raw run verify both sides of the first chat.
async function checkFixture({ id, count, source }, beforeChat = false) {
  const { openDatabase } = await import("../src/db/connection.ts");
  const { MemoryStore } = await import("../src/memory/storage/store.ts");
  const { memoryIdentity } = await import("../src/memory/storage/records.ts");
  const { vectorSearch } = await import("../src/memory/storage/vectors.ts");
  const { localModel } = await import("../src/rag/model.ts");
  const db = openDatabase(liveDb);
  try {
    db.pragma("query_only = ON");
    const scope = memoryIdentity({ scope: "project", projectPath });
    if (beforeChat) {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memories").get().n, count);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM memory_documents").get().n, count);
      assert.ok(!db.prepare("SELECT 1 FROM memory_index_pending LIMIT 1").get());
      assert.ok(!db.prepare("SELECT 1 FROM memory_vector_state WHERE scope=? AND owner=?").get(scope.scope, scope.scopeId));
      console.log(JSON.stringify({ run: "migrated", originals: count, lexical: count, treeReady: false }));
      return;
    }
    const store = new MemoryStore(db);
    const lexical = new MemoryStore(db, () => undefined);
    const options = { projectOnly: true, query };
    const fallback = lexical.memoryContextCandidates(projectPath, undefined, options);
    assert.ok(fallback.length > 0 && !fallback.some(row => row.id === id));
    assert.ok(store.memoryContextCandidates(projectPath, undefined, options)
      .some(row => row.id === id && Number.isFinite(row.similarity)));
    const stats = { indexed: 0, scored: 0, routed: 0, rebuilt: 0 };
    const search = vectorSearch(db, localModel(), query, stats);
    search.ensure(scope);
    assert.ok(search.nearest(scope).has(id));
    assert.equal(stats.indexed, count);
    assert.equal(stats.rebuilt, 0);
    assert.ok(stats.coarse > 0 && stats.coarse < count && stats.coarse <= 81920 && stats.scored <= 128);
    console.log(JSON.stringify({ run: "fixture", rawLegacy, source, ...stats, lexicalHit: false }));
  } finally { db.close(); }
}

// Reopen after the daemon has exited. A fresh read-only connection must see
// the deletion in the originals and both search channels without any repairs.
async function verifyDeletion(id) {
  const { openDatabase } = await import("../src/db/connection.ts");
  const { memoryIdentity } = await import("../src/memory/storage/records.ts");
  const { vectorSearch } = await import("../src/memory/storage/vectors.ts");
  const { localModel } = await import("../src/rag/model.ts");
  const db = openDatabase(liveDb);
  try {
    db.pragma("query_only = ON");
    for (const table of ["memories", "memory_documents", "memory_search_terms", "memory_search_rows",
      "memory_vector_entries", "memory_index_pending"]) {
      const key = table === "memories" ? "id" : "memory_id";
      assert.ok(!db.prepare(`SELECT 1 FROM ${table} WHERE ${key}=?`).get(id), table + " retained deleted ID");
    }
    const scope = memoryIdentity({ scope: "project", projectPath });
    const stats = { indexed: 0, scored: 0, routed: 0, rebuilt: 0 };
    const search = vectorSearch(db, localModel(), query, stats);
    search.ensure(scope);
    assert.ok(!search.nearest(scope).has(id));
    assert.equal(stats.indexed, seeded ? seeded.count - 1 : 2048);
    assert.equal(stats.rebuilt, 0);
    console.log(JSON.stringify({ run: "reopened", removed: true, ...stats }));
  } finally { db.close(); }
}
let seeded;
try {
  if (fixture) {
    seeded = await prepareFixture();
    if (!rawLegacy) await checkFixture(seeded);
  }
  else fs.mkdirSync(projectPath);
} catch (error) {
  fs.rmSync(home, { recursive: true, force: true });
  throw error;
}
const wire = [];
let requestAt;
// Observe the actual request and forward it unchanged. Model output is
// streamed verbatim, with no fixture or canned response path.
const relay = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  const data = [];
  for await (const chunk of req) data.push(chunk);
  const body = Buffer.concat(data);
  const { messages, stream, tools } = JSON.parse(body.toString());
  const contents = JSON.stringify(messages);
  if (!wire.length) requestAt = performance.now();
  wire.push({ target: contents.includes(target), other: contents.includes(other), tools: tools?.length ?? 0,
    distractor: contents.includes("水果采购清单") || /团队.+?，编号 \d+/u.test(contents), stream });
  const upstream = request(endpoint, { method: "POST", headers: { "Content-Type": "application/json" } }, reply => {
    res.writeHead(reply.statusCode, { "Content-Type": reply.headers["content-type"] ?? "text/event-stream" });
    reply.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  upstream.end(body);
});
relay.listen(0, "127.0.0.1");
await once(relay, "listening");
const started = performance.now();
const child = spawn(engine ?? process.execPath, engine ? [] : ["--import", "tsx", "src/index.ts"], {
  cwd: dir, stdio: ["pipe", "pipe", "pipe"],
  env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, TMPDIR: home,
    MYAGENT_TRANSPORT: "stdio", DAEMON_DB_PATH: liveDb, SANDBOX_MODE: "read-only",
    MYAGENT_ORCHESTRATOR_MODE: "single", TASK_QUEUE_AUTO: "1", BOT_WEBHOOK_ENABLED: "0", GROUP_BOARD_AUTO: "0" }
});
const pending = new Map(), events = [];
const closed = once(child, "close");
const timeout = rawLegacy ? 900000 : fixture ? 120000 : 30000;
child.once("close", () => {
  for (const done of pending.values()) done({ error: { message: "daemon exited" } });
});
let id = 0;
// Observe startup on the same independent stream as the desktop host. Use
// local arrival times for the idle limit. Never retain arbitrary stderr.
const startupSignals = [];
createInterface({ input: child.stderr }).on("line", line => {
  if (!line.startsWith("OCIRA_STARTUP ") || line.length > 526) return;
  let record;
  try { record = JSON.parse(line.slice("OCIRA_STARTUP ".length)); } catch { return; }
  if (record?.tool !== "sqlite") return;
  if (record.stage === "startup.database" && ["begin", "ok"].includes(record.phase)) {
    startupSignals.push({ at: elapsed(started), phase: record.phase });
  } else if (record.stage === "startup.memory" && record.phase === "progress"
    && Number.isSafeInteger(record.checkpoint) && record.checkpoint > 0 && record.checkpoint <= 0xffffffff
    && Number.isSafeInteger(record.elapsedMs) && record.elapsedMs >= 0) {
    startupSignals.push({ at: elapsed(started), phase: "progress", checkpoint: record.checkpoint });
  }
});
async function handshake() {
  assert.equal((await rpc("system.ping")).status, "alive");
  const firstRpcMs = elapsed(started);
  let database = false, checkpoints = 0, last = 0, maxIdleMs = 0;
  for (const { at, phase, checkpoint } of startupSignals) {
    if (phase === "begin") { database = true; continue; }
    if (!database) continue;
    if (phase === "progress") {
      assert.ok(checkpoint > checkpoints, "Stale memory migration checkpoint");
      checkpoints = checkpoint;
    } else database = false;
    if (checkpoints) {
      maxIdleMs = Math.max(maxIdleMs, at - last);
      last = at;
    }
  }
  maxIdleMs = Math.max(maxIdleMs, firstRpcMs - last);
  console.log(JSON.stringify({ run: "startup", engine: engine ? "compiled" : "node",
    firstRpcMs, checkpoints, maxIdleMs, startupSignals }));
  assert.ok(maxIdleMs < 25000, "Desktop startup would time out waiting for migration progress or system.ping");
}
createInterface({ input: child.stdout }).on("line", raw => {
  const frame = JSON.parse(raw);
  if (frame.params?.type) events.push(frame.params);
  const done = pending.get(frame.id);
  if (done) done(frame);
});
function rpc(method, params = {}) {
  const key = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(key);
      reject(new Error(method + " timed out"));
    }, timeout);
    pending.set(key, frame => {
      clearTimeout(timer);
      pending.delete(key);
      if (frame.error) reject(new Error(method + " " + frame.error.message));
      else resolve(frame.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }) + "\n");
  });
}
async function waitFor(read) {
  const deadline = Date.now() + Math.max(timeout, 120000);
  while (Date.now() < deadline && child.exitCode === null) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Live generation did not finish");
}
const logicalModelId = "rag-live";
async function chat(run) {
  const expected = run === "recall";
  wire.length = 0;
  const start = performance.now();
  const { chatId, sessionId } = await rpc("chat.send", { preferredModelId: logicalModelId, strict: true,
    projectPath, messages: [{ role: "user", content: query }] });
  const done = await waitFor(() => events.find(e => e.chatId === chatId && ["chat.error", "chat.done"].includes(e.type)));
  if (done.type === "chat.error") throw new Error(done.message);
  const reply = events.filter(e => e.chatId === chatId && e.type === "chat.delta").map(e => e.delta).join("");
  const history = (await rpc("chat.history", { sessionId })).messages;
  console.log(JSON.stringify({ run, wire, reply: reply.slice(0, 180),
    firstRequestMs: Math.round(requestAt - start), elapsedMs: elapsed(start) }));
  assert.ok(wire.some(r => r.stream) && wire.every(r => !r.other && !r.distractor && r.target === expected));
  assert.equal(reply.includes("72938"), expected);
  if (!expected) assert.match(reply, /UNKNOWN/i);
  assert.ok(reply.trim() && !reply.includes("85623") && !/\b1[012]\d{3}\b/u.test(reply));
  assert.equal(history.at(-1).content.trim(), reply.trim());
}

// Cold requests are lexical until the entire authorized generation is
// published. Poll through stdio so the daemon must keep servicing RPCs.
async function coldStart() {
  const start = performance.now();
  await chat("cold");
  const waits = [];
  await waitFor(async () => {
    const before = performance.now();
    const policy = await rpc("memory.v2.policy", { op: "get" });
    waits.push(elapsed(before));
    assert.ok(["building", "local"].includes(policy.semantic), "Background index failed or permission changed");
    return policy.semantic === "local";
  });
  console.log(JSON.stringify({ run: "ready", queries: waits.length, elapsedMs: elapsed(start),
    rpcP95Ms: waits.sort((a, b) => a - b)[Math.ceil(waits.length * .95) - 1], rpcMaxMs: waits.at(-1) }));
  await checkFixture(seeded);
}
let deletedId;
try {
  await handshake();
  await rpc("models.createLogicalModel", { id: logicalModelId, displayName: "RAG live", capabilities: ["fast", "reasoning", "tool_use"] });
  if (rawLegacy) await checkFixture(seeded, true);
  await rpc("models.addEndpoint", { logicalModelId, providerType: "openai-compatible", actualModelName: model,
    baseUrl: `http://127.0.0.1:${relay.address().port}/v1`, apiKey: "local" });
  const semantic = enabled => rpc("settings.update", { patch: { personalization: {
    memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: enabled
  } } });
  await semantic(true);
  const add = (content, root = projectPath) => rpc("memory.add", { scope: "project", projectPath: root, content });
  const original = seeded ?? await add(target);
  await add(other, path.join(home, "foreign"));
  for (let i = 0; !seeded && i < 2048; i += 16) {
    await Promise.all(Array.from({ length: 16 }, (_, j) => add("水果采购清单编号 " + (10000 + i + j))));
  }
  if (rawLegacy) await coldStart();
  await chat("recall");
  if (policyCycle) {
    await semantic(false);
    await chat("disabled");
    await semantic(true);
  }
  wire.length = 0;
  const taskStart = performance.now();
  const { taskId } = await rpc("task.start", { workspace: projectPath, prompt: query, preferredModelId: logicalModelId, strict: true });
  const task = await waitFor(async () => (await rpc("task.list")).find(t => t.id === taskId &&
    ["completed", "failed", "waiting_input", "cancelled"].includes(t.status)));
  const log = (await rpc("task.events", { taskId })).events.map(r => r.event);
  const answer = log.find(e => e.type === "task.final_answer")?.finalAnswer ?? "";
  console.log(JSON.stringify({ run: "task", status: task.status, wire, reply: answer.slice(0, 180),
    firstRequestMs: Math.round(requestAt - taskStart), elapsedMs: elapsed(taskStart) }));
  assert.equal(task.status, "completed");
  assert.ok(wire.some(r => r.stream && r.target) && wire.every(r => !r.other && !r.distractor));
  assert.ok(answer.includes("72938") && !answer.includes("85623"));
  assert.ok((await rpc("memory.delete", { id: original.id })).deleted);
  await chat("deleted");
  deletedId = original.id;
} finally {
  child.kill();
  await closed;
  relay.closeAllConnections();
  relay.close();
  try {
    if (deletedId) await verifyDeletion(deletedId);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
