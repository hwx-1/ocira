import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

// Offline test of the same JSON-RPC transport, SQLite store and fixture model interface as desktop.
// Run after building the desktop sidecar; no API key, account, or network is needed.
const binary = process.argv[2] && path.resolve(process.argv[2]);
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-project-chat-archive.mjs /path/to/compiled-daemon");
const home = await mkdtemp(path.join(os.tmpdir(), "ocira-project-archive-"));
const source = path.join(home, "source");
const destination = path.join(home, "destination");
const nested = path.join(source, "nested");
const unregistered = path.join(home, "unregistered");
const fixture = path.join(home, "codex");
const requests = path.join(home, "provider-invocations");
const reply = "已读。**中文原样保留**。";
const privateMarker = "private-archive-thought";
const CHAT_TITLE = "源项目 / 讨论一";
const GROUP_TITLE = "源项目群聊";
const UNCATEGORIZED = "全局旧会话只属于全局";
const OTHER_PROJECT_CHAT = "目标项目已有会话";
const NESTED_CHAT = "子目录是另一个注册项目";
const ORPHAN_CHAT = "未登记路径会话不可进入项目备份";
const PRIVATE_CHAT = "群内一对一私聊不可导出";
const TASK_PROMPT = "请解释 2 + 2，直接回答，不修改任何文件。";
const taskPlan = {
  goalSummary: "只读测试",
  nodes: [{ id: "one", title: "回答算术问题", expertId: "general-assistant",
    instruction: "用一句话回答问题，不调用工具", dependsOn: [], isVerificationStep: false }]
};

function connect() {
  const proc = spawn(binary, [], {
    cwd: home,
    env: {
      PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home, MYAGENT_TRANSPORT: "stdio",
      BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {})
    }
  });
  let lastError = "";
  proc.stderr.on("data", (data) => { lastError = (lastError + data).slice(-4000); });
  proc.stdin.on("error", (error) => { lastError += `\n${error.message}`; });
  proc.on("error", (error) => { lastError += `\n${error.message}`; });
  const closed = new Promise((resolve) => proc.once("close", (code, signal) => resolve({ code, signal })));
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const events = [];
  let current = "daemon startup";
  const watchdog = setTimeout(() => {
    lastError += `\nTimed out at ${current}`;
    proc.kill("SIGKILL");
  }, 90_000);
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(`daemon closed during ${current}: ${lastError}`);
    return JSON.parse(line.value);
  }
  async function rpc(method, params = {}) {
    current = method;
    const expected = ++id;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: expected, method, params }) + "\n");
    for (;;) {
      const frame = await read();
      if (frame.id !== expected) {
        if (frame.method === "daemon.event") events.push(frame.params);
        continue;
      }
      if (frame.error) throw Object.assign(new Error(`${method}: ${frame.error.message}`), { isRpcError: true });
      return frame.result;
    }
  }
  async function waitFor(name, predicate) {
    current = name;
    for (;;) {
      const index = events.findIndex(predicate);
      if (index >= 0) return events.splice(index, 1)[0];
      const frame = await read();
      if (frame.method === "daemon.event") events.push(frame.params);
    }
  }
  const chatParams = (content, context) => ({
    strict: true, preferredModelId: "local-codex", messages: [{ role: "user", content }], ...context
  });
  async function chat(content, context = {}) {
    const { chatId, sessionId } = await rpc("chat.send", chatParams(content, context));
    const event = await waitFor("chat completion", (e) => e?.chatId === chatId && ["chat.done", "chat.error"].includes(e.type));
    assert.equal(event.type, "chat.done", event.message);
    return sessionId;
  }
  async function stop() {
    proc.stdin.end();
    const killer = setTimeout(() => proc.kill("SIGKILL"), 5000);
    try {
      const { code, signal } = await closed;
      assert.equal(code, 0, `daemon exit ${code ?? signal}: ${lastError}`);
    } finally {
      clearTimeout(killer);
      clearTimeout(watchdog);
    }
  }
  return { rpc, chat, chatParams, waitFor, stop };
}

const expectRpcError = (call, detail) => assert.rejects(call, { isRpcError: true }, detail);
const list = (engine, projectPath) => engine.rpc("project.conversations.list", { projectPath });
const read = (engine, projectPath, id) => engine.rpc("project.conversations.read", { projectPath, id });
const exportProject = (engine, projectPath) => engine.rpc("project.conversations.export", { projectPath });
const preview = (engine, projectPath, archive) => engine.rpc("project.conversations.preview", { projectPath, archive });
const importProject = (engine, projectPath, archive, confirmationToken) =>
  engine.rpc("project.conversations.import", { projectPath, archive, confirmationToken });
const providerCalls = async () => (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).length;
const roles = new Set(["user", "assistant", "system"]);
const cleanConversation = (conversation) => {
  assert.ok(conversation.title);
  assert.ok(Number.isSafeInteger(conversation.createdAt));
  assert.ok(Number.isSafeInteger(conversation.updatedAt));
  for (const key of Object.keys(conversation)) {
    assert.ok(["kind", "title", "createdAt", "updatedAt", "messages", "archived"].includes(key), `archive leaked conversation property ${key}`);
  }
  for (const message of conversation.messages) {
    assert.deepEqual(Object.keys(message).sort(), message.author === undefined
      ? ["createdAt", "role", "text"] : ["author", "createdAt", "role", "text"]);
    if (message.author !== undefined) {
      assert.equal(conversation.kind, "group");
      assert.equal(message.role, "assistant");
      assert.equal(typeof message.author, "string");
    }
    assert.ok(roles.has(message.role));
    assert.equal(typeof message.text, "string");
    assert.ok(Number.isSafeInteger(message.createdAt));
    assert.ok(!message.text.includes(privateMarker));
  }
};
const textOf = (rows) => rows.map((m) => m.text).join("\n");
const canonical = (rows) => rows.toSorted((a, b) => a.title.localeCompare(b.title));

let engine;
try {
  for (const dir of [source, destination, nested, unregistered]) await mkdir(dir, { recursive: true });
  await writeFile(requests, "");
  await writeFile(fixture, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
fs.appendFileSync(${JSON.stringify(requests)}, "call\\n");
const write = (v) => console.log(JSON.stringify(v));
write({type:"thread.started",thread_id:"archive_fixture_not_for_export"});
const text = prompt.includes('符合以下 JSON Schema') && prompt.includes('goalSummary')
  ? ${JSON.stringify(JSON.stringify(taskPlan))}
  : ${JSON.stringify(`<think>${privateMarker}</think>${reply}`)};
write({type:"item.completed",item:{type:"agent_message",text}});
write({type:"turn.completed",usage:{input_tokens:8,output_tokens:10}});
`, { mode: 0o700 });
  engine = connect();
  const { rpc, chat, chatParams, waitFor } = engine;
  await rpc("local.importAgent", { kind: "codex", binPath: fixture, model: "default" });
  await rpc("project.add", { path: source, name: "源项目" });
  await rpc("project.add", { path: destination, name: "迁移目标" });
  await rpc("project.add", { path: nested, name: "单独注册的子项目" });

  const plainFirst = "第一句：保留 *Markdown* 和中文。\n第二行。";
  const plainNext = "继续上一轮，项目绑定不能丢。";
  const sourceChat = await chat(plainFirst, { projectPath: source });
  await chat(plainNext, { sessionId: sourceChat }); // continuing without projectPath must not unbind it
  await rpc("chat.renameSession", { sessionId: sourceChat, title: CHAT_TITLE });
  await rpc("chat.archiveSession", { sessionId: sourceChat });
  const sourceHistory = await rpc("chat.history", { sessionId: sourceChat });
  assert.equal(sourceHistory.messages.length, 4);
  assert.equal(sourceHistory.messages[0].content, plainFirst);
  const existingChat = await chat(OTHER_PROJECT_CHAT, { projectPath: destination });
  await chat(NESTED_CHAT, { projectPath: nested });
  await chat(UNCATEGORIZED); // legacy/global conversation must not leak into any project archive

  const callsBeforeScopeMismatch = await providerCalls();
  await expectRpcError(rpc("chat.send", chatParams("forbidden cross-project follow-up", {
    sessionId: sourceChat, projectPath: destination
  })));
  assert.equal(await providerCalls(), callsBeforeScopeMismatch);
  assert.deepEqual(await rpc("chat.history", { sessionId: sourceChat }), sourceHistory);
  await chat(ORPHAN_CHAT, { projectPath: unregistered });

  const task = await rpc("task.start", {
    prompt: TASK_PROMPT, workspace: source, isolation: "local", preferredModelId: "local-codex", strict: true
  });
  const done = await waitFor("project task", (e) => e?.type === "task.finished" && e.taskId === task.taskId);
  assert.equal(done.status, "completed");
  const bot = await rpc("bot.create", { name: "ArchiveFixture", preferredModelId: "local-codex" });
  const group = await rpc("group.create", { name: GROUP_TITLE, projectPath: source, memberIds: [bot.id], isolation: "local" });
  const groupPrompt = "仅限本项目的群聊正文";
  const sent = await rpc("group.send", { groupId: group.id, mode: "chat", content: groupPrompt });
  assert.equal(sent.dispatches.length, 1);
  const groupDone = await waitFor("group discussion", (e) => e?.type === "group.chat_stream" &&
    e.groupId === group.id && ["done", "error"].includes(e.phase));
  assert.equal(groupDone.phase, "done", groupDone.error);
  const privateSession = await rpc("group.botChat.open", { groupId: group.id, botId: bot.id });
  await chat(PRIVATE_CHAT, { ...privateSession, botId: bot.id });

  const liveBefore = async (node) => ({
    projects: await node.rpc("project.list"),
    tasks: await node.rpc("task.list"),
    groups: await node.rpc("group.list"),
    chats: await node.rpc("chat.sessions"),
    archivedChats: await node.rpc("chat.sessions", { archived: true }),
    groupHistory: await node.rpc("group.messages", { groupId: group.id }),
    groupPrivate: await node.rpc("chat.history", privateSession),
    destinationChat: await node.rpc("chat.history", { sessionId: existingChat }),
    originalChat: await node.rpc("chat.history", { sessionId: sourceChat }),
    memory: await node.rpc("memory.list")
  });
  const stateBefore = await liveBefore(engine);
  const callsBeforeArchive = await providerCalls();
  assert.ok(callsBeforeArchive >= 7, "fixture exercised the actual model interface");
  const initialDestination = await list(engine, destination);
  assert.deepEqual(initialDestination, [], "list shows imported snapshots only");
  await expectRpcError(list(engine, unregistered));

  const result = await exportProject(engine, source);
  const original = result.archive;
  const serialized = JSON.stringify(original);
  assert.deepEqual(Object.keys(original).sort(), ["conversations", "exportedAt", "format", "projectName", "version"]);
  assert.equal(original.projectName, "源项目");
  assert.equal(original.format, "ocira-project-conversations");
  assert.equal(original.version, 1);
  assert.ok(Number.isSafeInteger(original.exportedAt));
  assert.equal(result.conversationCount, 3);
  assert.equal(result.conversationCount, original.conversations.length);
  assert.equal(result.messageCount, original.conversations.reduce((sum, item) => sum + item.messages.length, 0));
  assert.deepEqual(original.conversations.map((item) => item.kind).sort(), ["chat", "group", "task"]);
  for (const conv of original.conversations) cleanConversation(conv);
  const originalChat = original.conversations.find((item) => item.kind === "chat");
  const originalGroup = original.conversations.find((item) => item.kind === "group");
  const originalTask = original.conversations.find((item) => item.kind === "task");
  assert.equal(originalChat.archived, true);
  assert.equal(originalChat.title, CHAT_TITLE);
  assert.deepEqual(originalChat.messages.map(({ role, text }) => ({ role, text })),
    sourceHistory.messages.map(({ role, content }) => ({ role, text: content })));
  assert.equal(originalGroup.title, GROUP_TITLE);
  assert.ok(textOf(originalGroup.messages).includes(groupPrompt));
  assert.ok(textOf(originalGroup.messages).includes(reply));
  assert.ok(originalGroup.messages.some(({ role, author, text }) =>
    role === "assistant" && author === "ArchiveFixture" && text.includes(reply)));
  assert.ok(textOf(originalTask.messages).includes(TASK_PROMPT));
  assert.ok(textOf(originalTask.messages).includes(reply));
  for (const excluded of [home, sourceChat, group.id, task.taskId, bot.id, "archive_fixture_not_for_export",
    "local-codex", UNCATEGORIZED, OTHER_PROJECT_CHAT, NESTED_CHAT, ORPHAN_CHAT, PRIVATE_CHAT, privateMarker]) {
    assert.ok(!serialized.includes(excluded), `out-of-scope content in archive: ${excluded}`);
  }

  assert.deepEqual(await list(engine, source), []);
  await expectRpcError(read(engine, source, sourceChat), "cannot read live history via archive detail");

  // Preview validates but never commits. A token cannot be substituted across scopes/files,
  // and malformed archives must fail atomically even with valid records before them.
  const prepared = await preview(engine, destination, serialized);
  const { confirmationToken: token, ...previewResult } = prepared;
  assert.deepEqual(previewResult, {
    projectName: "源项目", destinationName: "迁移目标",
    conversationCount: 3, messageCount: result.messageCount, added: 3, skipped: 0
  });
  assert.ok(token && typeof token === "string");
  assert.deepEqual(await list(engine, destination), []);
  await expectRpcError(importProject(engine, destination, original), "import requires preview and confirmation");
  await expectRpcError(importProject(engine, source, original, token), "preview token is destination-bound");
  await expectRpcError(importProject(engine, unregistered, original, token), "import cannot create unregistered projects");
  await expectRpcError(importProject(engine, destination, { ...original, projectName: "不同的文件" }, token), "preview token is file-bound");
  const invalidKind = { ...original.conversations[0], kind: "command" };
  const invalid = { ...original, conversations: [original.conversations[0], invalidKind] };
  for (const damaged of [invalid, { ...original, version: 999 }, "not JSON", "x".repeat(4 * 1024 * 1024 + 1)]) {
    await expectRpcError(preview(engine, destination, damaged), "reject invalid or oversized archive");
    await expectRpcError(importProject(engine, destination, damaged, token), "malformed/massive content is never committed");
  }
  assert.deepEqual(await list(engine, destination), []);
  assert.deepEqual(await list(engine, source), []);
  assert.deepEqual(await liveBefore(engine), stateBefore);
  assert.equal(await providerCalls(), callsBeforeArchive);

  assert.deepEqual(await importProject(engine, destination, original, token), { added: 3, skipped: 0 });
  const destRows = await list(engine, destination);
  assert.equal(destRows.length, 3);
  const imported = [];
  const firstPage = await engine.rpc("project.conversations.list", { projectPath: destination, limit: 2 });
  assert.deepEqual(firstPage, destRows.slice(0, 2));
  assert.deepEqual(await engine.rpc("project.conversations.list", { projectPath: destination, before: firstPage.at(-1).cursor }), destRows.slice(2));
  for (const { id, kind, title, createdAt, updatedAt, messageCount, cursor, importedAt } of destRows) {
    const { id: readId, messageCount: readCount, cursor: readCursor, importedAt: readImportedAt, ...snapshot } = await read(engine, destination, id);
    assert.deepEqual([readId, readCount, readCursor, readImportedAt], [id, messageCount, cursor, importedAt]);
    assert.equal(snapshot.messages.length, messageCount);
    assert.deepEqual(snapshot, original.conversations.find((item) => item.kind === kind && item.title === title));
    assert.deepEqual([snapshot.createdAt, snapshot.updatedAt], [createdAt, updatedAt]);
    await expectRpcError(read(engine, source, id));
    assert.deepEqual(await rpc("project.conversations.delete", { projectPath: source, id }), { deleted: false });
    imported.push(snapshot);
  }
  assert.deepEqual(canonical(imported), canonical(original.conversations));
  assert.deepEqual(await importProject(engine, destination, serialized, token), { added: 0, skipped: 3 });
  assert.deepEqual(await list(engine, destination), destRows);
  const reexport = await exportProject(engine, destination);
  assert.equal(reexport.archive.projectName, "迁移目标");
  assert.equal(reexport.conversationCount, 4);
  assert.deepEqual(canonical(reexport.archive.conversations.filter((item) => item.title !== OTHER_PROJECT_CHAT)), canonical(imported));
  assert.deepEqual(await liveBefore(engine), stateBefore, "archive import does not affect sessions, tasks, groups, projects or memory");
  assert.equal(await providerCalls(), callsBeforeArchive, "preview, import, browsing and re-export do not invoke a model");

  await engine.stop();
  engine = connect();
  assert.deepEqual(await list(engine, destination), destRows);
  assert.deepEqual(await liveBefore(engine), stateBefore);
  await expectRpcError(importProject(engine, destination, original, token), "preview token expires on daemon restart");
  const reopened = await preview(engine, destination, original);
  assert.equal(reopened.added, 0);
  assert.equal(reopened.skipped, 3);
  const idToDelete = destRows[0].id;
  assert.deepEqual(await engine.rpc("project.conversations.delete", { projectPath: destination, id: idToDelete }), { deleted: true });
  await expectRpcError(read(engine, destination, idToDelete));
  assert.deepEqual(await liveBefore(engine), stateBefore, "deleting a snapshot cannot delete live data");
  assert.equal(await providerCalls(), callsBeforeArchive);
  await engine.stop();
  engine = connect();
  assert.deepEqual(await list(engine, destination), destRows.filter(({ id }) => id !== idToDelete));
  assert.equal(await providerCalls(), callsBeforeArchive);

  // A Bot can be moved to another project, but editing its older bound chat must
  // not clear the original transcript before the subsequent send is rejected.
  const movable = await engine.rpc("bot.create", { name: "可移动 Bot", projectPath: source, preferredModelId: "local-codex" });
  const boundId = await engine.chat("这段原始历史必须保留。", { botId: movable.id });
  const boundHistory = await engine.rpc("chat.history", { sessionId: boundId });
  await engine.rpc("bot.update", { botId: movable.id, projectPath: destination });
  const beforeEdit = await providerCalls();
  await expectRpcError(engine.rpc("chat.recallMessage", {
    sessionId: boundId, messageId: boundHistory.messages[0].id, forEdit: true
  }), "editing an old session must not delete content after moving its Bot");
  assert.deepEqual(await engine.rpc("chat.history", { sessionId: boundId }), boundHistory);
  assert.equal(await providerCalls(), beforeEdit);
  console.log("PASS desktop stdio: project-only chat/task/group export, destination-bound preview, atomic import, dedupe, read/delete, restart; zero archive model calls");
} finally {
  try { await engine?.stop(); } finally { await rm(home, { recursive: true, force: true }); }
}
