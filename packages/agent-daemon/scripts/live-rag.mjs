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
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rag-live-")));
const fixture = process.env.RAG_LIVE_FIXTURE;
const projectPath = fixture ? fs.realpathSync(fixture) : path.join(home, "project");
const query = (fixture ? "Volcanic eruption" : "Database backup") + ": what number was recorded? If not listed, say UNKNOWN.";
const topic = fixture ? "火山喷发" : "数据库备份";
const target = topic + "编号：72938。";
const other = topic + "编号：85623。";
const liveDb = path.join(home, "live.db");

// Only accept a closed, synthetic full-ingestion benchmark. Exercise an
// automatic record in the same bucket as the distractors on a private copy.
async function prepareFixture() {
  assert.match(path.basename(projectPath), /^ocira-vector-bench-[a-zA-Z0-9]{6}$/);
  const file = path.join(projectPath, "bench.db");
  assert.ok(fs.lstatSync(file).isFile() && !fs.existsSync(file + "-wal"));
  fs.copyFileSync(file, liveDb, fs.constants.COPYFILE_FICLONE);
  const { openDatabase } = await import("../src/db/connection.ts");
  const { initializeMemory } = await import("../src/memory/storage/schema.ts");
  const { MemoryStore } = await import("../src/memory/storage/store.ts");
  const { memoryIdentity } = await import("../src/memory/storage/records.ts");
  const { vectorSearch } = await import("../src/memory/storage/vectors.ts");
  const { localModel } = await import("../src/rag/model.ts");
  const db = openDatabase(liveDb);
  try {
    assert.deepEqual(db.pragma("table_info(projects)").map(col => col.name), ["path"]);
    assert.ok(db.prepare("SELECT 1 FROM memory_search_terms LIMIT 1").get(), "Use the full benchmark without --vectors");
    const { count } = db.prepare(`SELECT COUNT(*) AS count FROM memories
      WHERE scope='project' AND project_path=? AND source='automatic' AND pinned=0`).get(projectPath);
    assert.ok(count >= 1000 && count === db.prepare("SELECT COUNT(*) AS n FROM memories").get().n);
    db.transaction(() => initializeMemory(db))();
    const store = new MemoryStore(db);
    const { id } = db.prepare("SELECT id FROM memories ORDER BY rowid LIMIT 1").get();
    assert.ok(store.updateMemory(id, target));
    db.prepare("UPDATE memories SET updated_at=1 WHERE id=?").run(id);
    const lexical = new MemoryStore(db, () => undefined);
    assert.ok(!lexical.memoryContextCandidates(projectPath, undefined, { projectOnly: true, query }).some(row => row.id === id));
    const scope = memoryIdentity({ scope: "project", projectPath });
    const stats = { indexed: 0, scored: 0, routed: 0, rebuilt: 0 };
    const search = vectorSearch(db, localModel(), query, stats);
    search.ensure(scope);
    assert.ok(search.nearest(scope).has(id));
    assert.equal(stats.indexed, count);
    assert.equal(stats.rebuilt, 0);
    assert.ok(stats.coarse < count && stats.scored < count);
    console.log(JSON.stringify({ run: "fixture", ...stats, lexicalHit: false }));
    // The daemon creates the full projects schema when opening its test copy.
    db.exec("DROP TABLE projects");
    return { id };
  } finally { db.close(); }
}
let seeded;
try {
  if (fixture) seeded = await prepareFixture();
  else fs.mkdirSync(projectPath);
} catch (error) {
  fs.rmSync(home, { recursive: true, force: true });
  throw error;
}
const wire = [];
// Observe the actual request and forward it unchanged. Model output is
// streamed verbatim, with no fixture or canned response path.
const relay = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  const data = [];
  for await (const chunk of req) data.push(chunk);
  const body = Buffer.concat(data);
  const { messages, stream, tools } = JSON.parse(body.toString());
  const contents = JSON.stringify(messages);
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
const child = spawn(engine ?? process.execPath, engine ? [] : ["--import", "tsx", "src/index.ts"], {
  cwd: dir, stdio: ["pipe", "pipe", "pipe"],
  env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, TMPDIR: home,
    MYAGENT_TRANSPORT: "stdio", DAEMON_DB_PATH: liveDb, SANDBOX_MODE: "read-only",
    MYAGENT_ORCHESTRATOR_MODE: "single", TASK_QUEUE_AUTO: "1", BOT_WEBHOOK_ENABLED: "0", GROUP_BOARD_AUTO: "0" }
});
const pending = new Map(), events = [];
const closed = once(child, "close");
let id = 0;
child.stderr.resume();
createInterface({ input: child.stdout }).on("line", raw => {
  const frame = JSON.parse(raw);
  if (frame.params?.type) events.push(frame.params);
  const done = pending.get(frame.id);
  if (done) done(frame);
});
function rpc(method, params = {}) {
  const key = ++id;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(method + " timed out")), fixture ? 120000 : 30000);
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
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline && child.exitCode === null) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error("Live generation did not finish");
}
const logicalModelId = "rag-live";
async function chat(expected) {
  wire.length = 0;
  const { chatId, sessionId } = await rpc("chat.send", { preferredModelId: logicalModelId, strict: true,
    projectPath, messages: [{ role: "user", content: query }] });
  const done = await waitFor(() => events.find(e => e.chatId === chatId && ["chat.error", "chat.done"].includes(e.type)));
  if (done.type === "chat.error") throw new Error(done.message);
  const reply = events.filter(e => e.chatId === chatId && e.type === "chat.delta").map(e => e.delta).join("");
  const history = (await rpc("chat.history", { sessionId })).messages;
  console.log(JSON.stringify({ run: expected ? "recall" : "deleted", wire, reply: reply.slice(0, 180) }));
  assert.ok(wire.some(r => r.stream) && wire.every(r => !r.other && !r.distractor && r.target === expected));
  assert.equal(reply.includes("72938"), expected);
  if (!expected) assert.match(reply, /UNKNOWN/i);
  assert.ok(reply.trim() && !reply.includes("85623") && !/\b1[012]\d{3}\b/u.test(reply));
  assert.equal(history.at(-1).content.trim(), reply.trim());
}
try {
  await rpc("models.createLogicalModel", { id: logicalModelId, displayName: "RAG live", capabilities: ["fast", "reasoning", "tool_use"] });
  await rpc("models.addEndpoint", { logicalModelId, providerType: "openai-compatible", actualModelName: model,
    baseUrl: `http://127.0.0.1:${relay.address().port}/v1`, apiKey: "local" });
  await rpc("settings.update", { patch: { personalization: { memoryEnabled: true, memoryAutoGenerate: false } } });
  const add = (content, root = projectPath) => rpc("memory.add", { scope: "project", projectPath: root, content });
  const original = seeded ?? await add(target);
  await add(other, path.join(home, "foreign"));
  for (let i = 0; !seeded && i < 2048; i += 16) {
    await Promise.all(Array.from({ length: 16 }, (_, j) => add("水果采购清单编号 " + (10000 + i + j))));
  }
  await chat(true);
  wire.length = 0;
  const { taskId } = await rpc("task.start", { workspace: projectPath, prompt: query, preferredModelId: logicalModelId, strict: true });
  const task = await waitFor(async () => (await rpc("task.list")).find(t => t.id === taskId &&
    ["completed", "failed", "waiting_input", "cancelled"].includes(t.status)));
  const log = (await rpc("task.events", { taskId })).events.map(r => r.event);
  const answer = log.find(e => e.type === "task.final_answer")?.finalAnswer ?? "";
  console.log(JSON.stringify({ run: "task", status: task.status, wire, reply: answer.slice(0, 180) }));
  assert.equal(task.status, "completed");
  assert.ok(wire.some(r => r.stream && r.target) && wire.every(r => !r.other && !r.distractor));
  assert.ok(answer.includes("72938") && !answer.includes("85623"));
  assert.ok((await rpc("memory.delete", { id: original.id })).deleted);
  await chat(false);
} finally {
  child.kill();
  await closed;
  relay.closeAllConnections();
  relay.close();
  fs.rmSync(home, { recursive: true, force: true });
}
