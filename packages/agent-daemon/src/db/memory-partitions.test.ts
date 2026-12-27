import { expect, it, onTestFinished, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { DaemonDatabase } from "./sqlite.js";
import { memoryIdentity } from "../memory/storage/records.js";
import { VECTOR_BATCH_SIZE, vectorSearch } from "../memory/storage/vectors.js";
import { MemoryStore } from "../memory/storage/store.js";
import { localModel } from "../rag/model.js";
import { FANOUT, LEAF_SIZE } from "../rag/partitions.js";
import { rankMemoryContext } from "../memory/ranking.js";

const identity = memoryIdentity({ scope: "project", projectPath: path.resolve("partitions") });
const projectPath = identity.projectPath!;
const query = "Database backup: what number was recorded? If not listed, say UNKNOWN.";
const target = "数据库备份编号：72938。";
const open = (file = ":memory:") => {
  const db = new DaemonDatabase(file);
  onTestFinished(() => db.close());
  return db;
};

function recall(db: DaemonDatabase, model = localModel()!) {
  const stats = { indexed: 0, scored: 0, coarse: 0, routed: 0, rebuilt: 0 };
  const search = vectorSearch(db.db, model, query, stats)!;
  search.ensure(identity);
  return { stats, ids: [...search.nearest(identity).keys()] };
}

function checkTree({ db }: DaemonDatabase, count: number) {
  expect(db.prepare(`SELECT n.id FROM memory_vector_nodes n LEFT JOIN memory_vector_blocks b ON b.leaf=n.id
    WHERE n.leaf=1 AND (b.ids IS NULL OR json_array_length(b.ids) != n.size OR
      length(b.codes) != (length(n.total)/4+4)*n.size)`).all()).toEqual([]);
  expect(db.prepare(`SELECT b.leaf FROM memory_vector_blocks b, json_each(b.ids) j
    WHERE NOT EXISTS (SELECT 1 FROM memory_vector_entries e WHERE e.leaf=b.leaf AND e.memory_id=j.value)`).all()).toEqual([]);
  expect(db.prepare(`SELECT COUNT(*) AS n FROM memory_vector_entries WHERE leaf IS NULL`).get()).toEqual({ n: 0 });
  expect(db.prepare(`SELECT COUNT(*) AS n FROM memory_vector_entries e
    JOIN memory_vector_nodes n ON n.id=e.leaf AND n.leaf=1 AND e.scope=n.scope AND e.owner=n.owner
    JOIN memory_search_rows s ON s.memory_id=e.memory_id WHERE s.embedding IS NOT NULL`).get()).toEqual({ n: count });
  expect(db.prepare(`SELECT id FROM memory_vector_nodes n WHERE dirty=1 OR size=0 OR
    (leaf=1 AND (size > ? OR size != (SELECT COUNT(*) FROM memory_vector_entries WHERE leaf=n.id))) OR
    (leaf=0 AND ((SELECT COUNT(*) FROM memory_vector_nodes WHERE parent=n.id) > ?
      OR size != (SELECT SUM(size) FROM memory_vector_nodes WHERE parent=n.id)))`).all(LEAF_SIZE, FANOUT)).toEqual([]);
}

it("routes through multiple levels, persists them, and never scans all vectors on a warm large query", () => {
  const file = path.join(os.homedir(), "partition-reopen.db");
  const original = new DaemonDatabase(file);
  try {
    original.addAutomaticMemories({ ...identity, contents: [target] });
    original.db.exec("UPDATE memories SET updated_at=1");
    original.addAutomaticMemories({ ...identity,
      contents: Array.from({ length: 2048 }, (_, i) => "水果采购清单编号 " + (10000 + i)) });
    original.addMemory({ ...identity, id: "manual", content: target });
    original.addMemory({ ...identity, id: "pin", content: target, pinned: true });
    checkTree(original, 2051);
  } finally { original.close(); }
  const db = open(file);
  db.db.exec("ANALYZE");
  const model = localModel()!;
  const embed = vi.fn(model.embed);
  const { stats, ids } = recall(db, { ...model, embed });
  expect(stats.indexed).toBe(2051);
  expect(stats.rebuilt).toBe(0);
  expect(stats.routed).toBeGreaterThan(FANOUT);
  expect(stats.coarse).toBeGreaterThan(0);
  expect(stats.coarse).toBeLessThan(2048);
  expect(stats.scored).toBeLessThan(1024);
  expect(ids).toHaveLength(3);
  expect(ids).toEqual(expect.arrayContaining(["manual", "pin"]));
  expect(embed.mock.calls).toEqual([[query]]);
  // The published turn path must continue to hit the old automatic record
  // after the two identical records from other buckets have been removed.
  db.deleteMemory("manual");
  db.deleteMemory("pin");
  const options = { query, projectOnly: true, projectPath };
  const candidates = db.memoryContextCandidates(projectPath, undefined, options);
  expect(rankMemoryContext(candidates, options).project.map(r => r.content)).toEqual([target]);
  const [id] = recall(db).ids;
  expect(() => db.transaction(() => { db.deleteMemory(id); throw new Error("rollback"); })).toThrow("rollback");
  expect(recall(db).ids).toEqual([id]);
  db.updateMemory(id, { pinned: true });
  expect(recall(db).ids).toEqual([id]);
  db.deleteMemory(id);
  checkTree(db, 2048);
  expect(recall(db).ids).toEqual([]);
}, 30000);

it("reuses existing embeddings on upgrade, drains only invalidations and rebuilds once per model space", () => {
  const db = open();
  db.addMemory({ ...identity, id: "target", content: target });
  db.addAutomaticMemories({ ...identity, contents: Array.from({ length: 180 }, (_, i) => "车辆检测记录 " + i) });
  db.db.exec("DELETE FROM memory_vector_entries; DELETE FROM memory_vector_nodes; DELETE FROM memory_vector_state");
  const encoder = localModel()!;
  const embed = vi.fn(encoder.embed);
  const model = { ...encoder, embed };
  expect(recall(db, model).stats).toMatchObject({ rebuilt: 181, indexed: 181, scored: 181 });
  expect(embed.mock.calls).toEqual([[query]]);
  expect(recall(db, model).stats.rebuilt).toBe(0);
  db.db.exec("UPDATE memory_search_rows SET embedding=zeroblob(1024) WHERE memory_id='target'");
  const corrected = recall(db, model);
  expect(corrected.stats.rebuilt).toBe(1);
  expect(corrected.ids).toContain("target");
  const switched = { ...model, version: "replacement" };
  expect(recall(db, switched).stats.rebuilt).toBe(181);
  expect(recall(db, switched).stats.rebuilt).toBe(0);
  checkTree(db, 181);
  // SQL invalidation cannot leave an orphan, even when an entire subtree disappears.
  db.db.exec("DELETE FROM memories");
  expect(recall(db, switched).stats.indexed).toBe(0);
  expect(db.db.prepare("SELECT id FROM memory_vector_nodes").get()).toBeUndefined();
  expect(db.db.prepare("SELECT leaf FROM memory_vector_blocks").get()).toBeUndefined();
  expect(db.db.prepare("SELECT leaf FROM memory_vector_outliers").get()).toBeUndefined();
});

it("routes isolated topics independently and invalidates them with their source", () => {
  const db = open();
  const model = { version: "isolated", dimensions: 2, embed: (text: string) =>
    text === query || text === target ? Float32Array.of(0, 1) : Float32Array.of(1, 0) };
  const store = new MemoryStore(db.db, () => model);
  store.addAutomaticMemories({ ...identity, contents: Array.from({ length: 1200 }, (_, i) => "common " + i) });
  store.addAutomaticMemories({ ...identity, contents: [target] });
  const { memory_id } = db.db.prepare("SELECT memory_id FROM memory_vector_outliers").get() as { memory_id: string };
  expect(recall(db, model).ids).toEqual([memory_id]);
  expect(() => db.transaction(() => {
    store.deleteMemory(memory_id);
    expect(recall(db, model).ids).toEqual([]);
    throw new Error("rollback");
  })).toThrow("rollback");
  expect(recall(db, model).ids).toEqual([memory_id]);
  store.updateMemory(memory_id, "common replacement");
  expect(db.db.prepare("SELECT * FROM memory_vector_outliers").get()).toBeUndefined();
  expect(recall(db, model).ids).toEqual([]);
  checkTree(db, 1201);
}, 30000);

it("rolls back earlier flushes and restores SQLite cache settings when a later batch fails", () => {
  const db = open();
  const cache = db.db.pragma("cache_size");
  const model = { version: "fail-late", dimensions: 2, embed: (text: string) =>
    text === "fail" ? Float32Array.of(1) : Float32Array.of(1, 0) };
  const store = new MemoryStore(db.db, () => model);
  const contents = Array.from({ length: VECTOR_BATCH_SIZE }, (_, i) => "batch" + i);
  expect(() => store.addAutomaticMemories({ ...identity, contents: [...contents, "fail"], operationId: "once" }))
    .toThrow("向量模型维度不匹配");
  expect(db.db.pragma("cache_size")).toEqual(cache);
  expect(db.db.prepare("SELECT id FROM memories").get()).toBeUndefined();
  checkTree(db, 0);
  expect(store.addAutomaticMemories({ ...identity, contents: ["ok", "ok"], operationId: "once" })).toBe(1);
  checkTree(db, 1);
}, 30000);

it("keeps unrelated recent records out of directed questions and preserves explicit policy", () => {
  const db = open();
  db.addMemory({ ...identity, id: "latest", content: "水果采购清单编号 12047" });
  db.addMemory({ ...identity, id: "policy", content: "统一使用公制", pinned: true });
  const rows = db.memoryContextCandidates(projectPath, undefined, { query, projectOnly: true });
  expect(rankMemoryContext(rows, { projectPath, query }).project.map(m => m.id)).toEqual(["policy"]);
  expect(rankMemoryContext(rows, { projectPath }).project.map(m => m.id)).toEqual(["policy", "latest"]);
});

it("upgrades a populated previous tree without re-embedding documents or invalidating another scope", () => {
  const db = open();
  db.addMemory({ ...identity, id: "owned", content: target });
  db.addMemory({ scope: "global", id: "unrelated", content: target });
  const generation = db.db.prepare("SELECT generation FROM memory_vector_state WHERE scope='global'").get();
  db.db.exec("UPDATE memory_vector_state SET generation='ivf1:legacy' WHERE scope='project'");
  const model = localModel()!;
  const embed = vi.fn(model.embed);
  const result = recall(db, { ...model, embed });
  expect(result.stats.rebuilt).toBe(1);
  expect(result.ids).toEqual(["owned"]);
  expect(embed.mock.calls).toEqual([[query]]);
  expect(db.db.prepare("SELECT generation FROM memory_vector_state WHERE scope='global'").get()).toEqual(generation);
  expect(recall(db).stats.rebuilt).toBe(0);
  checkTree(db, 2);
});
