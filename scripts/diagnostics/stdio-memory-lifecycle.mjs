import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

// True desktop stdio, SQLite and packaged local embeddings. The generation
// provider logs its input; no credentials or external model call is needed.
const binary = process.argv[2];
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-memory-lifecycle.mjs /path/to/compiled-daemon");
const home = await mkdtemp(path.join(os.tmpdir(), "ocira-memory-smoke-"));
const projectPath = path.join(home, "fixture-project");
const otherPath = path.join(home, "separate-project");
const fixture = path.join(home, "codex");
const recorded = path.join(home, "prompt.txt");
const requests = path.join(home, "invocation-count");
await mkdir(projectPath); await mkdir(otherPath);
await writeFile(fixture, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0,"utf8");
fs.writeFileSync(${JSON.stringify(recorded)}, prompt);
fs.appendFileSync(${JSON.stringify(requests)}, "call\\n");
const write = (v) => console.log(JSON.stringify(v));
if (prompt.includes("fixture-explicit-provider-failure")) {
  write({type:"turn.failed",error:{message:"offline fixture failure"}});
  process.exitCode = 1;
} else {
  write({type:"thread.started",thread_id:"fixture"});
  write({type:"item.completed",item:{type:"agent_message",text:"已阅读。"}});
  write({type:"turn.completed",usage:{input_tokens:8,output_tokens:4}});
}
`, { mode: 0o700 });

function connect() {
  const proc = spawn(binary, [], {
    env: { PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home,
      BOT_WEBHOOK_ENABLED: "0", MYAGENT_TRANSPORT: "stdio", TASK_QUEUE_AUTO: "0" }
  });
  let lastError = "";
  proc.stderr.on("data", (data) => { lastError = (lastError + data).slice(-6000); });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  let chats = 0;
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(`daemon exited: ${lastError}`);
    return JSON.parse(line.value);
  }
  async function rpc(method, params = {}) {
    const requestId = ++id;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    for (;;) {
      const result = await read();
      if (result.id !== requestId) continue;
      if (result.error) throw new Error(result.error.message);
      return result.result;
    }
  }
  async function chat(content, context = {}, expected = "chat.done") {
    chats++;
    const { chatId, sessionId } = await rpc("chat.send", {
      preferredModelId: "local-codex", strict: true,
      messages: [{ role: "user", content }], ...context
    });
    for (;;) {
      const { params: event } = await read();
      if (event?.chatId !== chatId) continue;
      if (event.type !== "chat.done" && event.type !== "chat.error") continue;
      assert.equal(event.type, expected, event.message);
      return sessionId;
    }
  }
  async function stop() {
    const done = once(proc, "exit");
    proc.stdin.end();
    const timeout = setTimeout(() => proc.kill("SIGKILL"), 5000);
    try { assert.equal((await done)[0], 0, lastError); } finally { clearTimeout(timeout); }
  }
  return { rpc, chat, stop, count: () => chats };
}

// Exercise Bun's actual SQLite iterator, native hash and transaction APIs.
// These records belong to a separate disposable scope in this profile.
async function verifyV2(rpc, chat) {
  const workspace = path.join(home, "v2-project");
  await mkdir(workspace);
  await rpc("project.add", { path: workspace });
  const policy = await rpc("memory.v2.policy", { op: "get" });
  assert.equal(policy.semantic, "off");
  const sessionId = policy.sessionId;
  const scope = { kind: "project", projectPath: workspace };
  const create = content => rpc("memory.v2.create", { requestId: randomUUID(), sessionId, scope, content });
  const old = await create("桌面端默认使用 Jest 运行单元测试。");
  const keep = await create("桌面端默认使用 Vitest 运行单元测试。");
  const list = () => rpc("memory.v2.list", { sessionId, projectPath: workspace, limit: 1 });
  const page = await list();
  assert.ok(page.next);
  assert.equal(page.conflicts, 2);
  const task = { projectPath: workspace };
  await chat("桌面端默认使用什么运行单元测试？", task);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /使用 (?:Jest|Vitest) 运行/);
  const select = { sessionId, id: keep.id, expectedRevision: keep.revision };
  const choice = await rpc("memory.v2.resolveConflict", { ...select, action: "preview" });
  assert.equal(choice.alternatives[0].id, old.id);
  const approved = await rpc("memory.v2.resolveConflict", {
    ...select, action: "keep", requestId: randomUUID(), expectedGroupRevision: choice.revision
  });
  assert.ok(approved.revision > keep.revision);
  await chat("桌面端默认使用什么运行单元测试？", task);
  assert.match(await readFile(recorded, "utf8"), /使用 Vitest 运行/);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /使用 Jest 运行/);
  const preview = () => rpc("memory.v2.clear", { sessionId, projectPath: workspace, action: "preview" });
  const clear = expectedRevision => rpc("memory.v2.clear", {
    action: "confirm", projectPath: workspace, sessionId, requestId: randomUUID(), expectedRevision
  });
  const stale = await preview();
  const fact = "订单同步仅处理支付成功事件，退款走独立通道。";
  const body = fact + "示例".repeat(1950);
  const extra = await create(body);
  const matched = await rpc("memory.v2.search", { sessionId, projectPath: workspace, query: "订单同步" });
  assert.equal(matched.records[0].content, body);
  assert.equal(matched.records[0].id, extra.id);
  await assert.rejects(clear(stale.revision), /重新确认/);
  await rpc("settings.update", { patch: { personalization: { memorySemanticSearch: true } } });
  assert.equal((await rpc("memory.v2.policy", { op: "get" })).semantic, "local");
  // A complete long record remains searchable but must never be sent
  // as a prefix. Update to a shorter fact to exercise the actual wire path.
  await chat("订单同步用哪个消费者？", task);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /订单同步仅处理支付成功事件|示例示例/);
  const edited = await rpc("memory.v2.update", {
    requestId: randomUUID(), sessionId, id: extra.id, expectedRevision: extra.revision, content: fact
  });
  assert.ok(edited.revision > extra.revision);
  await chat("订单同步用哪个消费者？", task);
  assert.match(await readFile(recorded, "utf8"), /订单同步仅处理支付成功事件/);
  const fresh = await preview();
  assert.equal(fresh.count, 3);
  assert.deepEqual(await clear(fresh.revision), { deleted: true, recallBlocked: true });
  assert.equal((await list()).total, 0);
  await chat("订单同步用哪个消费者？", task);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /订单同步仅处理支付成功事件/);
  await rpc("settings.update", { patch: { personalization: { memorySemanticSearch: false } } });
}
let engine = connect();
const watchdog = setTimeout(() => {
  console.error("Memory lifecycle exceeded 60 seconds");
  process.exit(1);
}, 60_000);
let total = 0;
// Per-scope sources may be serialized separately to support route pruning.
async function readSelected() {
  const prompt = await readFile(recorded, "utf8");
  return Object.assign({}, ...Array.from(prompt.matchAll(/<ocira-memory-data>(.*?)<\/ocira-memory-data>/gu),
    match => JSON.parse(match[1])));
}
try {
  const { rpc, chat } = engine;
  await rpc("local.importAgent", { kind: "codex", binPath: fixture, model: "default" });
  await rpc("project.add", { path: projectPath });
  await rpc("project.add", { path: otherPath });
  await assert.rejects(rpc("memory.add", { scope: "project", content: "missing project" }), /projectPath/);
  await assert.rejects(rpc("memory.add", { scope: "global", projectPath, content: "unexpected project" }), /作用域/);
  const manual = await rpc("memory.add", { scope: "project", projectPath: otherPath, content: "other-only marker", pinned: true });
  assert.equal(manual.source, "manual");
  assert.equal(manual.pinned, true);
  await chat("记住：本项目默认使用 npm", { projectPath });
  assert.equal((await rpc("memory.list")).length, 1, "capture disabled by default");

  await rpc("settings.update", { patch: { personalization: { memoryAutoGenerate: true } } });
  const sessionId = await chat("记住：本项目默认使用 pnpm", { projectPath });
  await chat("记住：本项目默认使用 pnpm", { projectPath });
  await chat("记住：本项目默认使用 fixture-explicit-provider-failure", { projectPath }, "chat.error");
  await chat("记住：项目默认 API key 为 sk-abcdefghijklmnopqrstuv", { projectPath });
  await chat("记住：以后使用简短回答");
  await chat("记住全局偏好：回复默认用中文。");
  const entries = await rpc("memory.list");
  const project = entries.find((entry) => entry.content.includes("pnpm"));
  assert.equal(entries.length, 3, "only explicitly scoped, successful, non-secret records are saved");
  assert.equal(project.scope, "project");
  assert.equal(project.source, "automatic");
  assert.equal(project.sourceSessionId, sessionId);

  const diagnostic = await rpc("memory.add", {
    scope: "project", projectPath, content: "ContextBudgetError：工具定义过大"
  });
  const old = await rpc("memory.add", {
    scope: "project", projectPath, content: "本项目默认使用的构建编号 0"
  });
  const fillers = [old];
  await new Promise(resolve => setTimeout(resolve, 20));
  for (let index = 1; index < 36; index++) {
    fillers.push(await rpc("memory.add", {
      scope: "project", projectPath, content: `本项目默认使用的构建编号 ${index}`
    }));
  }
  // There is no recency-only route: the referenced record is below the previous
  // top-32 cutoff and should survive the many newer records about build numbers.
  await chat(old.content, { projectPath });
  const selected = await readSelected();
  assert.equal(selected.project[0], old.content);
  assert.deepEqual(selected.global, ["回复默认用中文。"]);
  // Zero literal overlap. A first-turn 8K error should find the old diagnosis
  // in another session, but only within the same authorized project.
  const paraphrase = "那个 8K 一开聊就报错";
  await chat(paraphrase, { projectPath });
  const recalled = await readSelected();
  assert.equal(recalled.project[0], diagnostic.content);
  await chat(paraphrase, { projectPath: otherPath });
  assert.doesNotMatch(await readFile(recorded, "utf8"), /ContextBudgetError/);
  await rpc("memory.delete", { id: diagnostic.id });
  for (const record of fillers) await rpc("memory.delete", { id: record.id });

  await chat("pnpm 怎么安装依赖？", { projectPath });
  assert.match(await readFile(recorded, "utf8"), /默认使用 pnpm/);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /other-only marker/);
  await chat("pnpm 怎么安装依赖？", { projectPath: otherPath });
  assert.doesNotMatch(await readFile(recorded, "utf8"), /默认使用 pnpm/);
  assert.match(await readFile(recorded, "utf8"), /other-only marker/);

  await rpc("memory.update", { id: project.id, content: "本项目默认使用 Bun", pinned: true });
  const editedChat = await chat("请给出建议", { projectPath });
  assert.match(await readFile(recorded, "utf8"), /默认使用 Bun/);
  assert.doesNotMatch(await readFile(recorded, "utf8"), /默认使用 pnpm/);
  await rpc("settings.update", { patch: { personalization: { memoryEnabled: false } } });
  await chat("Bun 怎么安装依赖？", { projectPath, sessionId: editedChat });
  assert.doesNotMatch(await readFile(recorded, "utf8"), /默认使用 Bun|回复默认用中文/);
  await rpc("settings.update", { patch: { personalization: { memoryEnabled: true } } });
  assert.deepEqual(await rpc("memory.delete", { id: project.id }), { deleted: true });
  await chat("记住：本项目默认使用 Bun", { projectPath });
  await chat("记住：本项目默认使用 pnpm", { projectPath });
  assert.equal((await rpc("memory.list")).length, 2, "deleted and superseded text stay forgotten");
  await verifyV2(rpc, chat);
  total += engine.count();
  await engine.stop();
  engine = connect();
  const persisted = await engine.rpc("memory.list");
  assert.equal(persisted.length, 2);
  assert.equal(persisted.find((entry) => entry.id === manual.id).pinned, true);
  await engine.chat("Explain closures");
  assert.match(await readFile(recorded, "utf8"), /回复默认用中文/);
  await engine.chat("记住：本项目默认使用 pnpm", { projectPath });
  assert.equal((await engine.rpc("memory.list")).length, 2, "forgetting survives daemon restart");
  total += engine.count();
  assert.equal((await readFile(requests, "utf8")).trim().split("\n").length, total, "one fixture inference per chat");
  console.log(`PASS packaged stdio memory: scoped recall, edits/pins, restart, toggle, sensitive guard, V2 conflict, search, clear, local embeddings, ${total} chats/${total} provider calls`);
} finally {
  clearTimeout(watchdog);
  await engine.stop();
  await rm(home, { recursive: true, force: true });
}
