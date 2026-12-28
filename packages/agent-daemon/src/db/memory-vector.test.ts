import path from "node:path";
import os from "node:os";
import { expect, it, onTestFinished, vi } from "vitest";
import { DaemonDatabase, daemonDb } from "./sqlite.js";
import { migrateSearchIndex } from "../memory/storage/indexer.js";
import { MemoryPolicyStore } from "../memory/storage/policy.js";
import { MemoryStore } from "../memory/storage/store.js";
import { rankMemoryContext } from "../memory/ranking.js";
import { buildScopedMemorySources } from "../system/memory-context.js";
import { localModel } from "../rag/model.js";
import { createTurnRetrieval } from "../rag/turn.js";
import { assertSourcesActive } from "../context/sources.js";

const projectPath = path.resolve("vector-project");
const other = path.resolve("other-project");
const project = { scope: "project" as const, projectPath };
const options = { projectOnly: true, query: "Database backup" };
const target = "数据库备份";
const open = (file = ":memory:") => {
  const db = new DaemonDatabase(file);
  onTestFinished(() => db.close());
  return db;
};
const stored = (db: DaemonDatabase, id: string) => db.db.prepare(
  "SELECT embedding_model AS version, embedding AS bytes FROM memory_search_rows WHERE memory_id=?"
).get(id) as { version: string | null; bytes: Buffer | null } | undefined;

it("recalls automatic evidence older than the recent bucket through the actual turn and claim routes", () => {
  const db = daemonDb;
  db.addAutomaticMemories({ ...project, contents: [target] });
  db.db.exec("UPDATE memories SET updated_at=1");
  db.addAutomaticMemories({ ...project, contents: Array.from({ length: 50 }, (_, i) => "水果批发价格 " + i) });
  expect(db.memoryContextCandidates(projectPath).map(r => r.content)).not.toContain(target);
  const lexicalOnly = new MemoryStore(db.db, () => undefined);
  expect(lexicalOnly.memoryContextCandidates(projectPath, undefined, options).map(r => r.content)).not.toContain(target);
  expect(db.memory.semanticStatus()).toBe("off");
  expect(db.memoryContextCandidates(projectPath, undefined, options).map(r => r.content)).not.toContain(target);
  const policy = new MemoryPolicyStore(db.db);
  const initial = policy.reconcile({ memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: false });
  policy.begin({ ...initial, memorySemanticSearch: true }, initial.revision);
  const rows = db.memoryContextCandidates(projectPath, undefined, options);
  expect(rows.find(r => r.content === target)?.similarity).toBeCloseTo(0.66335, 4);
  expect(rankMemoryContext(rows, { ...options, projectPath }).project.map(r => r.content)).toEqual([target]);
  const consent = vi.fn(() => true);
  const turn = createTurnRetrieval({ audience: "private", query: options.query, projectPath },
    { memory: buildScopedMemorySources, canReadMemory: consent });
  const privateSources = turn.assemble();
  const claim = turn.claim(options.query);
  for (const sources of [claim, privateSources]) {
    expect(JSON.stringify(sources)).toContain(target);
    expect(JSON.stringify(sources)).not.toMatch(/similarity|embedding|0\.663|水果/);
  }
  consent.mockReturnValue(false);
  expect(() => assertSourcesActive(privateSources)).toThrow(/权限/);
  expect(turn.claim(options.query)).toEqual([]);
});

it("filters projects, Bots, archived records and secrets before vector hits can enter a prompt", () => {
  const db = open();
  for (const id of ["alice", "bob"]) {
    db.createBot({ id, name: id, avatar: "", persona: "", preferredModelId: null, directory: os.homedir() });
    db.addMemory({ scope: "bot", botId: id, id, content: target });
  }
  db.addMemory({ id: "own", ...project, content: target });
  db.addMemory({ id: "foreign", ...project, projectPath: other, content: target });
  db.addMemory({ id: "global", scope: "global", content: target });
  const content = target + " password: fake-value-12345678";
  expect(() => db.addMemory({ id: "secret", ...project, content })).toThrow(/凭证/);
  // Only pre-existing legacy rows may carry a value now blocked on write.
  db.db.prepare(`INSERT INTO memories(id,scope,project_path,content,created_at,updated_at)
    VALUES('secret','project',?,?,1,1)`).run(projectPath, content);
  migrateSearchIndex(db.db);
  expect(stored(db, "secret")?.bytes).toBeNull();
  const hits = (projectOnly: boolean) => db.memoryContextCandidates(projectPath, "alice", { ...options, projectOnly })
    .filter(r => r.similarity !== undefined).map(r => r.id).sort();
  expect(hits(true)).toEqual(["own"]);
  expect(hits(false)).toEqual(["alice", "global", "own"]);
  db.addMemory({ id: "new", ...project, content: "苹果是一种水果" });
  db.attachProjectMemoryProvenance("new", "owner", { edited: false }, { id: "own", updatedAt: db.getMemory("own")!.updatedAt });
  expect(stored(db, "own")?.bytes).toBeNull();
  expect(hits(true)).toEqual([]);
  expect(hits(false)).toEqual(["alice", "global"]);
  expect(db.memory.deleteMemoriesByBot("alice")).toBe(1);
  expect(stored(db, "alice")).toBeUndefined();
  expect(hits(false)).toEqual(["global"]);
});

it("maintains the index across rollback, edits, deletion, rejected ID replays and a missing model", () => {
  const db = open();
  db.addMemory({ id: "m", ...project, content: target });
  const original = stored(db, "m")!;
  expect(original.bytes?.length).toBe(256 * 4);
  expect(() => db.transaction(() => { db.updateMemory("m", "新合同"); throw new Error("abort"); })).toThrow("abort");
  expect(stored(db, "m")).toEqual(original);
  db.updateMemory("m", "新合同");
  expect(stored(db, "m")!.bytes).not.toEqual(original.bytes);
  expect(db.memoryContextCandidates(projectPath, undefined, options)[0].similarity).toBeUndefined();
  db.deleteMemory("m");
  expect(stored(db, "m")).toBeUndefined();
  const fallback = new MemoryStore(db.db, () => undefined);
  expect(() => fallback.addMemory({ id: "m", ...project, content: "电脑" })).toThrow(/删除/);
  fallback.addMemory({ id: "fresh", ...project, content: "电脑" });
  expect(stored(db, "fresh")!.bytes).toBeNull();
  expect(fallback.memoryContextCandidates(projectPath, undefined, { query: "电脑" })[0].id).toBe("fresh");
  expect(db.memoryContextCandidates(projectPath, undefined, { query: "计算机" })[0].similarity).toBeGreaterThan(0.7);
  expect(stored(db, "fresh")!.bytes).not.toEqual(original.bytes);
});

it("keeps the best neighbors per source, breaks ties deterministically and never revives a disputed value", () => {
  const db = open();
  for (let i = 0; i < 40; i++) db.addMemory({ ...project, id: "m" + (100 + i), content: target });
  db.addAutomaticMemories({ ...project, contents: [target + "。"] });
  db.addMemory({ ...project, id: "pin", content: target, pinned: true });
  db.db.exec("UPDATE memories SET updated_at=1");
  const hits = db.memoryContextCandidates(projectPath, undefined, options).filter(row => row.similarity);
  expect(hits.filter(row => !row.pinned && row.source === "manual").map(row => row.id).sort())
    .toEqual(Array.from({ length: 32 }, (_, i) => "m" + (100 + i)));
  expect(hits.filter(row => row.pinned).map(row => row.id)).toEqual(["pin"]);
  expect(hits.filter(row => row.source === "automatic")).toHaveLength(1);
  const conflict = { state: "unresolved" as const, topic: "private" };
  const ranked = rankMemoryContext(hits.map(row => ({ ...row, provenance: { conflict } })), { ...options, projectPath });
  expect(ranked).toEqual({ global: [], project: [], bot: [], projectConflict: true });
});

it("backfills only the requested scope in batches, repairs a version change, and reuses persisted vectors", () => {
  const file = path.join(os.homedir(), "vectors.db");
  const old = new DaemonDatabase(file);
  try {
    old.addMemory({ id: "target", ...project, content: target });
    old.addMemory({ id: "unseen", ...project, projectPath: other, content: target });
    old.addAutomaticMemories({ ...project, contents: Array.from({ length: 139 }, (_, i) => "苹果是一种水果 " + i) });
    // Simulate the previous lexical-only schema, preserving all postings.
    old.db.exec(`DROP TRIGGER memory_vector_archive_insert; DROP TRIGGER memory_vector_archive_update;
      ALTER TABLE memory_search_rows DROP COLUMN embedding; ALTER TABLE memory_search_rows DROP COLUMN embedding_model;`);
  } finally { old.close(); }
  const db = open(file);
  const hits = () => db.memoryContextCandidates(projectPath, undefined, options).filter(r => r.similarity);
  expect(stored(db, "target")?.bytes).toBeNull();
  expect(hits().map(r => r.id)).toEqual(["target"]);
  expect(db.db.prepare("SELECT count(*) AS n FROM memory_search_rows WHERE embedding IS NOT NULL").get()).toEqual({ n: 140 });
  expect(stored(db, "unseen")?.bytes).toBeNull();
  db.db.prepare("UPDATE memory_search_rows SET embedding_model='old', embedding=zeroblob(1024) WHERE memory_id='target'").run();
  expect(hits().map(r => r.id)).toEqual(["target"]);
  expect(stored(db, "target")?.version).toBe(localModel()!.version);
  const reopened = open(file);
  const embed = vi.fn(localModel()!.embed);
  const store = new MemoryStore(reopened.db, () => ({ ...localModel()!, embed }));
  expect(store.memoryContextCandidates(projectPath, undefined, options).find(r => r.id === "target")?.similarity).toBeGreaterThan(0.66);
  expect(embed.mock.calls).toEqual([[options.query]]);
});

it("keeps old specific terms when a common action saturates the lexical and recent buckets", () => {
  const db = open();
  const store = new MemoryStore(db.db, () => undefined);
  store.addMemory({ ...project, id: "font", content: "文件导出空白曾因字体缺失，补装后恢复。" });
  for (let i = 0; i < 96; i++) {
    store.addMemory({ ...project, id: "site-" + i, content: `车间 ${i} 缺少领用人签名时禁止提交。` });
    store.addMemory({ ...project, id: "line-" + i, content: `产线 ${i} 吊臂验收报告不允许更换原先的责任人。` });
  }
  db.db.prepare("UPDATE memories SET updated_at=1 WHERE id='font'").run();
  const read = (query: string) => store.memoryContextCandidates(projectPath, undefined, { ...options, query });
  expect(read("缺少字体出现什么现象").map(row => row.id)).toContain("font");
  expect(rankMemoryContext(read("更换收件地址"), { projectPath, query: "更换收件地址" }).project).toEqual([]);
  expect(rankMemoryContext(read("吊臂验收报告"), { projectPath, query: "吊臂验收报告" }).project).not.toEqual([]);
});

it("does not let a dense cluster of almost tied templates crowd out a separate paraphrase", () => {
  const db = open();
  const model = {
    version: "repetitive-topics", dimensions: 3,
    embed(text: string) {
      if (text.startsWith("inspection")) return Float32Array.of(.48, Math.sqrt(1 - .48 ** 2), 0);
      if (text.startsWith("freight")) return Float32Array.of(.46, 0, Math.sqrt(1 - .46 ** 2));
      return Float32Array.of(1, 0, 0);
    }
  };
  const store = new MemoryStore(db.db, () => model);
  for (let i = 0; i < 32; i++) store.addMemory({ ...project, id: "form-" + i, content: "inspection checklist for asset " + i });
  const query = "delivery schedule";
  const read = () => rankMemoryContext(store.memoryContextCandidates(projectPath, undefined, { ...options, query }),
    { projectPath, query }).project.map(item => item.id);
  const raw = store.memoryContextCandidates(projectPath, undefined, { ...options, query });
  expect(raw.some(row => (row.similarity ?? 0) > .47)).toBe(true);
  expect(read()).toEqual([]);
  store.addMemory({ ...project, id: "specific", content: "freight arrival estimates" });
  expect(read()).toEqual(["specific"]);
  store.updateMemory("form-0", { pinned: true });
  expect(read()).toEqual(["form-0", "specific"]);
});
