import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { MemoryCandidateStore } from "../memory/candidates.js";
import { initializeSummaries } from "../memory/summary/schema.js";
import { memoryContentKey } from "../memory/storage/records.js";
import { DaemonDatabase } from "./sqlite.js";
import { MemoryStore } from "../memory/storage/store.js";
import { localModel } from "../rag/model.js";
import { sensitiveMemoryReason } from "../memory/privacy.js";

const projectPath = path.resolve("isolated-memory");
const project = { scope: "project" as const, projectPath };
const first = "a".repeat(64);
const second = "b".repeat(64);

function fixture() {
  const database = new DaemonDatabase(":memory:");
  onTestFinished(() => database.close());
  let owner = first;
  const memory = new MemoryStore(database.db, localModel, () => owner);
  return { database, memory, switchTo(next: string) { owner = next; } };
}

it("scopes reads, mutation, lexical and vector indices, duplicate suppression and deletion to the active account", () => {
  const { database, memory, switchTo } = fixture();
  const batch = { ...project, operationId: "same-operation", contents: ["数据库备份"] };
  const recall = () => memory.memoryContextCandidates(projectPath, undefined, { query: "database backup" });
  memory.addMemory({ id: "only-a", scope: "global", content: "account-A rule", pinned: true });
  expect(memory.addAutomaticMemories(batch)).toBe(1);
  expect(recall().find(row => row.content === "数据库备份")?.similarity).toBeGreaterThan(0);
  const auto = memory.listMemories(projectPath).find(row => row.source === "automatic")!;
  for (const next of [second, "desktop"]) {
    switchTo(next);
    expect(memory.listMemories()).toEqual([]);
    expect(memory.listMemories(projectPath)).toEqual([]);
    expect(recall()).toEqual([]);
    expect(memory.getMemory("only-a")).toBeUndefined();
    expect(memory.updateMemory("only-a", "updated")).toBe(false);
    expect(memory.deleteMemory(auto.id)).toBe(false);
  }
  switchTo(second);
  expect(memory.addAutomaticMemories(batch)).toBe(1);
  const own = memory.listMemories(projectPath)[0];
  expect(own.id).not.toBe(auto.id);
  expect(recall().map(r => r.id)).toEqual([own.id]);
  expect(memory.deleteMemory(own.id)).toBe(true);
  expect(memory.addAutomaticMemories({ ...batch, operationId: "retry" })).toBe(0);
  switchTo(first);
  expect(memory.getMemory("only-a")?.content).toBe("account-A rule");
  expect(recall().find(row => row.id === auto.id)?.similarity).toBeGreaterThan(0);
  expect(database.db.prepare("PRAGMA integrity_check").pluck().get()).toBe("ok");
});

it.each([
  "DATABASE_URL=postgres://sample:simple@localhost:5432/source",
  "Cookie: sid=fixed; lang=en",
  "set-cookie: sessionid=sample",
  "export MY_SERVICE_API_KEY='abc'",
  '{"access_token":"abc"}',
  "curl -H 'Authorization: Basic dGVzdA=='",
  "curl --password example",
  "curl -u bot:example",
  "密码＝短密码",
  "to\u200bken: \"fake-test\""
])("blocks credential form %# before indexing", content => {
  expect(sensitiveMemoryReason(content)).toBeDefined();
  const { memory } = fixture();
  expect(memory.addAutomaticMemories({ ...project, contents: [content] })).toBe(0);
  expect(memory.listMemories()).toEqual([]);
  expect(() => memory.addMemory({ id: "manual", ...project, content })).toThrow(/凭证/);
  memory.addMemory({ id: "safe", ...project, content: "ordinary" });
  expect(() => memory.updateMemory("safe", content)).toThrow(/凭证/);
  expect(memory.getMemory("safe")?.content).toBe("ordinary");
});

it("keeps technical advice about credentials without literal values", () => {
  expect(sensitiveMemoryReason("git push -u origin topic")).toBeUndefined();
  expect(sensitiveMemoryReason("Access Token 过期时重新登录，Cookie 按域名隔离。")).toBeUndefined();
});

it("keeps keyword reads when the model or derived indexes fail, never broadening scope", () => {
  const { database, memory } = fixture();
  const basic = new MemoryStore(database.db, () => { throw new Error("unavailable"); }, () => first);
  basic.addMemory({ id: "safe", ...project, content: "ORDER_SYNC_DUPLICATED" });
  basic.addMemory({ id: "private", scope: "global", content: "ORDER_SYNC_DUPLICATED" });
  basic.addMemory({ id: "other", ...project, projectPath: path.resolve("other"), content: "ORDER_SYNC_DUPLICATED" });
  const broken = new MemoryStore(database.db, () => ({
    version: "broken", dimensions: 2, embed() { throw new Error("bad query"); }
  }), () => first);
  const read = (store: MemoryStore) => store.memoryContextCandidates(projectPath, undefined,
    { projectOnly: true, query: "ORDER_SYNC_DUPLICATED" }).map(row => row.id);
  expect(read(basic)).toEqual(["safe"]);
  expect(read(broken)).toEqual(["safe"]);
  database.db.exec("DROP TABLE memory_terms");
  expect(read(memory)).toEqual(["safe"]);
  database.db.exec("DROP TABLE project_memory_provenance");
  expect(read(memory)).toEqual([]);
});

it("blocks an old insert, purges pending copies in the same transaction and permits a new independent manual record", () => {
  const { database, memory } = fixture();
  new MemoryCandidateStore(database, () => true);
  initializeSummaries(database);
  const text = "unique legacy decision";
  const db = database.db;
  const row = memory.addMemory({ id: "original", ...project, content: text, pinned: true });
  const addCandidate = db.prepare(`INSERT INTO memory_candidates(id,owner,project_path,project_created_at,recipe,content,created_at)
    VALUES (?,?,?,1,?,?,1)`);
  const addSummary = db.prepare(`INSERT INTO memory_summary_reviews(id,owner,path,born,fact_key,content,sources,created_at)
    VALUES (?,?,?,1,?,?,'[]',1)`);
  for (const create of [addCandidate, addSummary]) {
    create.run("a", first, projectPath, "a", "Unique   LEGACY decision");
    create.run("b", first, projectPath, "b", "independent");
    create.run("c", second, projectPath, "c", text);
  }
  const ids = (name: string) => db.prepare("SELECT id FROM " + name + " ORDER BY id").pluck().all();
  const tables = ["memory_candidates", "memory_summary_reviews"];
  expect(() => database.transaction(() => {
    memory.deleteMemory(row.id);
    for (const name of tables) expect(ids(name)).toEqual(["b", "c"]);
    throw new Error("rollback");
  })).toThrow("rollback");
  for (const name of tables) expect(ids(name)).toEqual(["a", "b", "c"]);
  expect(memory.deleteMemory(row.id)).toBe(true);
  for (const name of tables) expect(ids(name)).toEqual(["b", "c"]);
  const replay = db.prepare(`INSERT OR REPLACE INTO memories(id,owner_id,scope,project_path,content,content_key,source,created_at,updated_at)
    VALUES (?,?,'project',?,?,?,?,1,1)`);
  expect(() => replay.run(row.id, first, projectPath, text, memoryContentKey(text), "manual")).toThrow(/删除/);
  expect(() => replay.run("copy", first, projectPath, text, memoryContentKey(text), "automatic")).toThrow(/删除/);
  expect(memory.listMemories()).toEqual([]);
  const fresh = memory.addMemory({ id: "separate", ...project, content: text });
  expect(fresh).toMatchObject({ source: "manual", sourceTaskId: null, sourceSessionId: null, pinned: false });
  expect(fresh.provenance).toBeUndefined();
  expect(() => db.prepare("UPDATE memories SET id='original' WHERE id='separate'").run()).toThrow(/删除/);
  expect(memory.listMemories()).toEqual([fresh]);
});

it("never replays an unkeyed legacy automatic copy or revives its compatible search row", async () => {
  const { database, memory } = fixture();
  const db = database.db;
  const { initializeMemory } = await import("../memory/storage/schema.js");
  const content = "replay protected";
  memory.addMemory({ id: "protected", ...project, content });
  expect(memory.deleteMemory("protected")).toBe(true);
  const original = db.prepare(`INSERT INTO memories(id,owner_id,scope,project_path,source,content,created_at,updated_at)
    VALUES (?,?,'project',?,'automatic',?,1,1)`);
  for (const [id, value] of [["other", "independent"], ["replay", "Replay    protected"]]) {
    original.run(id, first, projectPath, value);
    db.prepare("INSERT INTO memory_search_rows VALUES(?,2,'stale',x'11')").run(id);
  }
  database.transaction(() => initializeMemory(db));
  expect(memory.listMemories().map(row => row.id)).toEqual(["other"]);
  expect(db.prepare("SELECT 1 FROM memory_search_rows WHERE memory_id='replay'").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM memories WHERE id='replay'").get()).toBeUndefined();
});

it("validates legacy search rows written after the first migration even if the index version is readable", async () => {
  const { database, memory } = fixture();
  const db = database.db;
  const { initializeMemory } = await import("../memory/storage/schema.js");
  const content = "Cookie: sessionid=fake-test-cookie";
  expect(sensitiveMemoryReason(content)).toBeTruthy();
  db.prepare(`INSERT INTO memories(id,owner_id,scope,content,created_at,updated_at,content_key)
    VALUES ('imported',?,'global',?,1,1,?)`).run(first, content, memoryContentKey(content));
  db.exec("INSERT INTO memory_search_rows VALUES('imported',2,'stale',x'11')");
  database.transaction(() => initializeMemory(db));
  expect(db.prepare("SELECT embedding FROM memory_search_rows WHERE memory_id='imported'").get()).toEqual({ embedding: null });
  expect(memory.memoryContextCandidates(undefined, undefined, { query: "sessionid" }).some(row => row.similarity)).toBe(false);
});

it("does not let malformed quarantined evidence break claim migration or removing a project", async () => {
  const { database, memory } = fixture();
  const db = database.db;
  const { initializeMemory } = await import("../memory/storage/schema.js");
  db.prepare("INSERT INTO projects(path,name,created_at) VALUES (?,'fixture',1)").run(projectPath);
  memory.addMemory({ id: "corrupt", ...project, content: "project rule" });
  db.prepare("INSERT INTO project_memory_provenance(memory_id,evidence,evidence_owner) VALUES ('corrupt','{',?)").run(first);
  db.exec("DELETE FROM project_memory_claims_migrations WHERE version=1");
  database.transaction(() => initializeMemory(db));
  expect(memory.getMemory("corrupt")).toBeUndefined();
  expect(db.prepare("DELETE FROM projects WHERE path=?").run(projectPath).changes).toBe(1);
  expect(db.prepare("SELECT evidence FROM project_memory_provenance WHERE memory_id='corrupt'").get()).toEqual({ evidence: "{" });
});

it("keeps deletion markers and consumed operations across removal of a Bot with the same ID", () => {
  const { database, memory } = fixture();
  database.createBot({ id: "same", name: "same", avatar: "", persona: "", preferredModelId: null, directory: projectPath });
  const input = { scope: "bot" as const, botId: "same", operationId: "long-running", contents: ["old fact"] };
  expect(memory.addAutomaticMemories(input)).toBe(1);
  expect(memory.deleteMemory(memory.listMemories()[0].id)).toBe(true);
  expect(memory.deleteMemoriesByBot(input.botId)).toBe(0);
  expect(memory.addAutomaticMemories(input)).toBe(0);
  expect(memory.addAutomaticMemories({ ...input, operationId: "other" })).toBe(0);
  expect(memory.addAutomaticMemories({ ...input, contents: ["different fact"] })).toBe(0);
  expect(memory.addAutomaticMemories({ ...input, operationId: "new", contents: ["different fact"] })).toBe(1);
});

it("detaches removed projects, keeps the original conflict and requires review after the same path is registered again", () => {
  const { database, memory } = fixture();
  database.addProject(projectPath, "project");
  const a = memory.addMemory({ id: "jest", ...project, content: "本项目使用 Jest 运行单元测试。" });
  memory.addMemory({ id: "vitest", ...project, content: "本项目使用 Vitest 运行单元测试。" });
  memory.addMemory({ id: "manual", ...project, content: "原目录的可见事实", pinned: true });
  expect(memory.getMemory(a.id)?.provenance?.conflict).toBeDefined();
  database.removeProject(projectPath);
  const removed = memory.getMemory("manual");
  expect(removed).toMatchObject({ scope: "project", projectPath, state: "stale" });
  expect(memory.getMemory("jest")!.updatedAt).toBeGreaterThan(a.updatedAt);
  const recall = () => memory.memoryContextCandidates(projectPath, undefined, { query: "原目录的可见事实" });
  expect(recall()).toEqual([]);
  database.addProject(projectPath, "second");
  expect(recall()).toEqual([]);
  for (const id of ["jest", "vitest"]) expect(memory.updateMemory(id, { state: "active" })).toBe(true);
  expect(memory.getMemory("jest")?.provenance?.conflict).toBeDefined();
  expect(memory.getMemory("vitest")?.provenance?.conflict).toBeDefined();
});

it("lets an approval attach user-edited provenance when a text claim already has a conflict", () => {
  const { memory } = fixture();
  memory.addMemory({ ...project, id: "old", content: "本项目默认使用 Jest 运行单元测试。" });
  const proposed = memory.addMemory({ ...project, id: "choice", content: "本项目默认使用 Vitest 运行单元测试。" });
  expect(proposed.provenance?.conflict).toBeDefined();
  const result = memory.attachProjectMemoryProvenance(proposed.id, first, { edited: true, sources: [] });
  expect(result.provenance).toMatchObject({ edited: true, conflict: { topic: "单元测试" } });
  expect(() => memory.attachProjectMemoryProvenance(proposed.id, first, { edited: false })).toThrow();
});

it("checks the live Bot binding before write, browse, count, scoped clear and final admission", async () => {
  let owner = first;
  const database = new DaemonDatabase(":memory:", () => owner);
  onTestFinished(() => database.close());
  const { memory } = database;
  const { memoryPage } = await import("../memory/storage/browse.js");
  const { previewClear } = await import("../memory/storage/bulk-forget.js");
  const bot = { scope: "bot" as const, botId: "rebound" };
  database.createBot({ id: bot.botId, name: "privateMarker", avatar: "", persona: "", preferredModelId: null, directory: projectPath });
  const input = { id: "bot-private", content: "original fact", ...bot, pinned: true };
  expect(memory.addMemory(input).id).toBe(input.id);
  expect(memory.currentRows([input.id]).size).toBe(1);
  database.db.prepare("UPDATE bot_cloud_state SET owner=? WHERE bot_id=?").run(second, bot.botId);
  expect(memory.listMemories()).toEqual([]);
  expect(memory.getMemory(input.id)).toBeUndefined();
  expect(memory.duplicate(input)).toBeUndefined();
  expect(memory.count()).toBe(0);
  expect(memoryPage(database.db, first, { sessionId: "test", query: "privateMarker" }, row => row))
    .toMatchObject({ matches: 0, total: 0, records: [] });
  expect(memory.memoryContextCandidates(undefined, bot.botId, { query: "original fact" })).toEqual([]);
  expect(memory.currentRows([input.id]).size).toBe(0);
  expect(() => memory.addMemory({ ...input, id: "next" })).toThrow(/botId/);
  expect(previewClear(database).count).toBe(0);
  owner = second;
  expect(memory.listMemories()).toEqual([]);
  expect(memory.addMemory({ ...input, id: "new-owner" }).id).toBe("new-owner");
  expect(memory.count()).toBe(1);
});
