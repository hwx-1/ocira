import { expect, it, onTestFinished } from "vitest";
import type Database from "better-sqlite3";
import { MEMORY_TEXT_LIMIT } from "@myagent/protocol-sdk";
import { openDatabase } from "./connection.js";
import { MEMORY_PROJECT_RULE_KEY, MEMORY_REPLY_KEY, MEMORY_SEARCH_BUCKET, memoryIndexKeys, memorySearchQuery } from "../memory/search.js";
import { basicMemoryCandidates } from "../memory/storage/candidates.js";
import { memoryIdentity } from "../memory/storage/records.js";
import { initializePostings, postingReader } from "../memory/storage/postings.js";
import { initializePriorities } from "../memory/storage/priorities.js";
import { initializeMemory } from "../memory/storage/schema.js";
import { MemoryStore } from "../memory/storage/store.js";
import { vectorSearch, VECTOR_BATCH_SIZE } from "../memory/storage/vectors.js";
import type { WarmStep } from "../memory/storage/warmup.js";
import { encodeVector, type EmbeddingModel } from "../rag/vector.js";

const global = memoryIdentity({ scope: "global" });
const other = memoryIdentity({ scope: "project", projectPath: "/isolated" });
const model: EmbeddingModel = {
  version: "tiny-1", dimensions: 3,
  embed: text => text.includes("specific") ? Float32Array.of(1, 0, 0) : Float32Array.of(0, 1, 0)
};
const open = () => {
  const db = openDatabase(":memory:");
  onTestFinished(() => { db.close(); });
  db.exec("CREATE TABLE projects(path TEXT PRIMARY KEY)");
  return db;
};
const migrate = (db: Database.Database) => db.transaction(() => initializeMemory(db)).immediate();
const count = (db: Database.Database, table: string) =>
  (db.prepare("SELECT COUNT(*) AS n FROM " + table).get() as { n: number }).n;
function query(db: Database.Database, embedding = model) {
  const stats = { rebuilt: 0, indexed: 0, routed: 0, scored: 0 };
  const search = vectorSearch(db, embedding, "specific", stats)!;
  search.ensure(global);
  return { stats, ids: [...search.nearest(global).keys()] };
}
const keys = (content: string) => memoryIndexKeys({ content, source: "manual", scope: "global", pinned: 0 });

function coldJob(db: Database.Database, embedding = model) {
  let step: WarmStep | undefined;
  const reader = vectorSearch(db, embedding, "specific", undefined, (_, job) => { step = job; })!;
  expect(reader.ensure(global)).toBe(false);
  expect(step).toBeDefined();
  return step!;
}

it("rechecks staged IDs and folds edits and deletions into the final background generation", () => {
  const db = open();
  migrate(db);
  const n = 5200;
  new MemoryStore(db, () => undefined).addAutomaticMemories({
    ...global, contents: Array.from({ length: n }, (_, i) => `ordinary ${i}`)
  });
  const store = new MemoryStore(db, () => model);
  const step = coldJob(db);
  const started = db.prepare("SELECT memory_id AS id FROM memory_vector_entries WHERE leaf IS NOT NULL LIMIT 1");
  const staged = () => db.prepare("SELECT name FROM sqlite_temp_schema WHERE name GLOB 'ocira_routes_*'").pluck().get();
  expect(step()).toBe(false);
  expect(staged()).toBeTruthy();
  const edited = db.prepare("SELECT id FROM memories ORDER BY rowid LIMIT 1").pluck().get() as string;
  expect(store.updateMemory(edited, "specific after scan")).toBe(true);
  for (let i = 0; i < 100 && !started.get(); i++) expect(step()).toBe(false);
  const removed = (started.get() as { id: string }).id;
  expect(removed).not.toBe(edited);
  expect(store.deleteMemory(removed)).toBe(true);
  store.addMemory({ ...global, id: "late", content: "specific during construction" });
  let ticks = 0;
  while (!step()) expect(++ticks).toBeLessThan(150);
  step.dispose?.();
  expect(staged()).toBeUndefined();
  expect(db.prepare("SELECT id FROM memory_vector_nodes WHERE parent<0 OR dirty=1").get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM memory_vector_entries WHERE memory_id=? OR leaf IS NULL").get(removed)).toBeUndefined();
  expect(count(db, "memory_vector_entries")).toBe(n);
  const result = query(db);
  expect(result.stats).toMatchObject({ indexed: n, rebuilt: 0 });
  expect(result.ids.sort()).toEqual([edited, "late"].sort());
});

it("invalidates packed parents transactionally, repairs deletes and reads old trees without repacking", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  const contents = Array.from({ length: 4600 }, (_, i) => (i === 330 ? "specific " : "ordinary ") + i);
  store.addAutomaticMemories({ ...global, contents });
  const initial = query(db);
  expect(initial.ids).toHaveLength(1);
  expect(initial.stats).toMatchObject({ unpackedParents: 0, indexed: contents.length, rebuilt: 0 });
  const branches = count(db, "memory_vector_routes");
  expect(branches).toBeGreaterThan(1);
  expect(branches).toBe(count(db, "memory_vector_nodes WHERE leaf=0"));
  const damageRoot = `UPDATE memory_vector_routes SET data=X'01' WHERE parent=(
    SELECT id FROM memory_vector_nodes WHERE parent=0)`;
  expect(() => db.transaction(() => {
    db.exec(damageRoot);
    expect(query(db)).toMatchObject({ ids: initial.ids, stats: { unpackedParents: 1 } });
    throw new Error("rollback root");
  })()).toThrow("rollback root");
  expect(query(db)).toEqual(initial);
  // A previous engine touched a child without knowing about route blocks.
  db.exec(`UPDATE memory_vector_nodes SET total=total WHERE id=(
    SELECT id FROM memory_vector_nodes WHERE parent=(SELECT id FROM memory_vector_nodes WHERE parent=0) LIMIT 1)`);
  expect(count(db, "memory_vector_routes")).toBe(branches - 1);
  expect(query(db)).toMatchObject({ ids: initial.ids, stats: { unpackedParents: 1, rebuilt: 0 } });
  db.prepare("DELETE FROM memories WHERE id=?").run(initial.ids[0]);
  expect(query(db)).toMatchObject({ ids: [], stats: { unpackedParents: 0, indexed: contents.length - 1 } });
  expect(count(db, "memory_vector_routes")).toBe(count(db, "memory_vector_nodes WHERE leaf=0"));
  db.exec("DELETE FROM memory_vector_routes");
  migrate(db);
  db.pragma("query_only = ON");
  expect(query(db)).toMatchObject({ ids: [], stats: { routeBlocks: 0, rebuilt: 0, indexed: contents.length - 1 } });
});

it("reclaims staging after cancellation and starts over without publishing a partial tree", () => {
  const db = open();
  migrate(db);
  new MemoryStore(db, () => undefined).addAutomaticMemories({
    ...global, contents: Array.from({ length: 1300 }, (_, i) => `specific ${i}`)
  });
  const interrupted = coldJob(db);
  const unfinished = db.prepare("SELECT 1 FROM memory_vector_nodes WHERE parent<0 LIMIT 1");
  for (let i = 0; i < 30 && !unfinished.get(); i++) expect(interrupted()).toBe(false);
  expect(unfinished.get()).toBeTruthy();
  expect(db.prepare("SELECT 1 FROM memory_vector_nodes WHERE parent=0 LIMIT 1").get()).toBeUndefined();
  interrupted.dispose?.();
  expect(db.prepare("SELECT name FROM sqlite_temp_schema WHERE name GLOB 'ocira_routes_*'").get()).toBeUndefined();
  const retry = coldJob(db);
  let ticks = 0;
  while (!retry()) expect(++ticks).toBeLessThan(50);
  retry.dispose?.();
  expect(unfinished.get()).toBeUndefined();
  expect(query(db).stats).toMatchObject({ indexed: 1300, rebuilt: 0 });
});

it("publishes one complete root per source after staging interleaved runs and short tails", () => {
  const db = open();
  migrate(db);
  db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<5003)
    INSERT INTO memories(id,content,pinned,source,created_at,updated_at)
    SELECT 'mixed-'||i,CASE WHEN i<=3 THEN 'specific ' ELSE 'ordinary ' END||i,
      i%3=0,CASE WHEN i%3=1 THEN 'automatic' ELSE 'manual' END,1,1 FROM seq`);
  migrate(db);
  const step = coldJob(db);
  const roots = db.prepare("SELECT bucket,size FROM memory_vector_nodes WHERE parent=0 ORDER BY bucket");
  const reader = vectorSearch(db, model, "specific")!;
  let ticks = 0, witnessed = false;
  while (!step()) {
    expect(++ticks).toBeLessThan(180);
    if (roots.get()) {
      witnessed = true;
      expect(reader.nearest(global).size).toBe(0);
    }
  }
  step.dispose?.();
  expect(witnessed).toBe(true);
  expect(roots.all()).toEqual([
    { bucket: "automatic", size: 1668 }, { bucket: "manual", size: 1668 }, { bucket: "pinned", size: 1667 }
  ]);
  expect(db.prepare("SELECT 1 FROM memory_vector_nodes WHERE parent<0 OR dirty=1 LIMIT 1").get()).toBeUndefined();
  expect(db.prepare(`SELECT 1 FROM memory_vector_entries e JOIN memory_vector_nodes n ON n.id=e.leaf
    JOIN memories m ON m.id=e.memory_id WHERE n.bucket<>CASE WHEN m.pinned=1 THEN 'pinned' ELSE m.source END LIMIT 1`)
    .get()).toBeUndefined();
  expect(query(db).ids.sort()).toEqual(["mixed-1", "mixed-2", "mixed-3"]);
});

it("reclaims a stale model across commits, rejects a competing worker and keeps other owners online", () => {
  const db = open();
  migrate(db);
  const n = 4500;
  const store = new MemoryStore(db, () => model);
  store.addAutomaticMemories({ ...global, contents: Array.from({ length: n }, (_, i) => `ordinary ${i}`) });
  store.addMemory({ ...global, id: "target", content: "specific local" });
  const account = memoryIdentity({ scope: "global" }, "someone");
  new MemoryStore(db, () => model, () => "someone").addMemory({ ...account, id: "private", content: "specific other" });
  const previous = vectorSearch(db, model, "specific")!;
  expect(previous.ensure(global)).toBe(true);
  const newer = { ...model, version: "tiny-2" };
  const step = coldJob(db, newer);
  const competing = coldJob(db, newer);
  const before = count(db, "memory_vector_nodes");
  expect(step()).toBe(false);
  expect(db.inTransaction).toBe(false);
  expect(count(db, "memory_vector_nodes")).toBe(before - 16);
  expect(count(db, "memory_vector_entries")).toBeGreaterThan(n - 1024);
  expect(previous.nearest(global).size).toBe(0);
  expect([...previous.nearest(account).keys()]).toEqual(["private"]);
  expect(competing()).toBe(true);
  competing.dispose?.();
  expect(store.updateMemory("target", "specific edited while retiring")).toBe(true);
  let ticks = 0;
  while (!step()) expect(++ticks).toBeLessThan(150);
  step.dispose?.();
  expect(query(db, newer)).toMatchObject({ ids: ["target"], stats: { rebuilt: 0, indexed: n + 1 } });
  expect([...previous.nearest(account).keys()]).toEqual(["private"]);
  expect(count(db, "memory_vector_entries")).toBe(n + 2);
  expect(db.prepare("SELECT 1 FROM memory_vector_nodes WHERE dirty=1 OR parent<0 LIMIT 1").get()).toBeUndefined();
});

it("defers repairs across commits after an old writer deletes an entire collection", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addAutomaticMemories({ ...global, contents: Array.from({ length: 4300 }, (_, i) => `ordinary ${i}`) });
  db.exec("DELETE FROM memories");
  const dirty = db.prepare("SELECT count(*) FROM memory_vector_nodes WHERE dirty=1").pluck();
  const before = dirty.get() as number;
  expect(before).toBeGreaterThan(16);
  const step = coldJob(db);
  expect(step()).toBe(false);
  expect(dirty.get()).toBe(before - 16);
  let ticks = 0;
  while (!step()) expect(++ticks).toBeLessThan(before);
  step.dispose?.();
  expect(count(db, "memory_vector_nodes")).toBe(0);
  expect(query(db)).toMatchObject({ ids: [], stats: { indexed: 0, rebuilt: 0 } });
});

it("drains edits behind the pending cursor in bounded commits without rebuilding a warm tree", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ id: "a", ...global, content: "ordinary a" });
  store.addAutomaticMemories({ ...global, contents: Array.from({ length: 240 }, (_, i) => `ordinary ${i}`) });
  db.exec("UPDATE memory_search_rows SET embedding=NULL WHERE memory_id!='a'");
  const queued = db.prepare("SELECT count(*) FROM memory_vector_entries WHERE leaf IS NULL").pluck();
  const step = coldJob(db);
  expect(step()).toBe(false);
  expect(queued.get()).toBe(240 - 96);
  expect(new MemoryStore(db, () => undefined).updateMemory("a", "specific edited")).toBe(true);
  expect(queued.get()).toBe(240 - 96 + 1);
  expect(step()).toBe(false);
  expect(step()).toBe(true);
  step.dispose?.();
  expect(queued.get()).toBe(0);
  expect(query(db)).toMatchObject({ ids: ["a"], stats: { rebuilt: 0, indexed: 241 } });
});

it.each([false, true])("fetches candidates and rechecks a continuation by primary key (analyzed=%s)", analyzed => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addAutomaticMemories({ ...global, contents: Array.from({ length: 600 }, (_, i) => `ordinary note ${i}`) });
  store.addMemory({ ...global, id: "needle", content: "specific note" });
  store.addMemory({ ...global, id: "policy", content: "回复默认用中文" });
  new MemoryStore(db, () => model, () => "another").addMemory({ ...global, id: "foreign", content: "specific note" });
  if (analyzed) db.exec("ANALYZE");
  // SQLite can replan after binding parameters. Inspect the same statements
  // with their actual owner, scope and candidate IDs, including after ranking.
  const prepare = db.prepare.bind(db);
  const reads: string[] = [];
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (sql.includes("AS conflictTopic")) {
      const all = statement.all.bind(statement);
      statement.all = (...args: unknown[]) => {
        const plan = prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as { detail: string }[];
        reads.push(...plan.map(p => p.detail).filter(line => /^(SCAN|SEARCH) memories /.test(line)));
        return all(...args);
      };
    }
    return statement;
  }) as typeof db.prepare;
  const candidates = store.memoryContextCandidates(undefined, undefined, { query: "specific" });
  const checked = store.currentRows(["needle", "foreign", "needle"]);
  expect(candidates.find(r => r.id === "needle")?.similarity).toBe(1);
  expect(candidates.some(r => r.id === "policy")).toBe(true);
  expect([...checked.keys()]).toEqual(["needle"]);
  expect(reads.filter(line => /^SEARCH memories .*\(id=\?\)/.test(line))).toHaveLength(4);
  expect(reads.filter(line => line.includes("idx_memories_pinned"))).toHaveLength(1);
  expect(reads.filter(line => line.includes("idx_memories_context_source"))).toHaveLength(2);
  expect(reads).toHaveLength(7);
});

it("backfills only priority terms across owner and page boundaries, including edits by v2 writers", () => {
  const db = open();
  db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY, updated_at INTEGER);
    CREATE TABLE memory_search_terms(scope TEXT,scope_id TEXT,term TEXT,memory_id TEXT,
      PRIMARY KEY(scope,scope_id,term,memory_id)) WITHOUT ROWID;
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<4100)
    INSERT INTO memories SELECT printf('m%04d',i),i FROM seq;
    INSERT INTO memory_search_terms SELECT 'global','','ordinary',id FROM memories`);
  db.prepare("INSERT INTO memory_search_terms SELECT 'global','',?,id FROM memories WHERE updated_at<=4097").run(MEMORY_REPLY_KEY);
  const add = db.prepare("INSERT INTO memory_search_terms VALUES(?,?,?,?)");
  add.run("global", "@ocira/remote/", MEMORY_REPLY_KEY, "m4098");
  add.run("project", "/empty", "ordinary", "m4099");
  add.run("project", "/path", MEMORY_PROJECT_RULE_KEY, "m4100");
  const build = db.transaction((progress?: () => void) => initializePriorities(db, progress));
  expect(() => build(() => { throw new Error("stop migration"); })).toThrow("stop migration");
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_priority'").get()).toBeUndefined();
  build();
  expect(count(db, "memory_priority")).toBe(4099);
  expect(db.prepare("SELECT owner,stamp FROM memory_priority WHERE stamp>4096 ORDER BY stamp").all()).toEqual([
    { owner: "", stamp: 4097 }, { owner: "@ocira/remote/", stamp: 4098 }, { owner: "/path", stamp: 4100 }
  ]);
  db.prepare("UPDATE memory_search_terms SET term=? WHERE memory_id='m4099'").run(MEMORY_PROJECT_RULE_KEY);
  db.exec(`UPDATE memory_search_terms SET scope_id='/other' WHERE memory_id='m4099';
    UPDATE memory_search_terms SET term='removed' WHERE memory_id='m4100';
    DELETE FROM memory_search_terms WHERE memory_id='m4098';
    UPDATE memories SET updated_at=7000 WHERE id='m4099'`);
  expect(db.prepare("SELECT owner,stamp FROM memory_priority WHERE stamp>4097").all()).toEqual([
    { owner: "/other", stamp: 7000 }
  ]);
  build(() => { throw new Error("unexpected second pass"); });
});

it("reads priority records in timestamp order with a covering index before and after ANALYZE", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => undefined);
  const remote = new MemoryStore(db, () => undefined, () => "other");
  const clock = db.prepare("UPDATE memories SET updated_at=? WHERE id=?");
  for (let i = 0; i < 50; i++) {
    const id = "note-" + i;
    store.addMemory({ ...global, id, content: (i < 12 ? "默认用中文回复" : "普通事项") + i });
    clock.run(i, id);
  }
  remote.addMemory({ ...global, id: "remote", content: "默认用中文回复" });
  store.addMemory({ ...other, id: "rule", pinned: true, content: "项目规则：保留源文件" });
  expect(count(db, "memory_priority")).toBe(14);
  const prepare = db.prepare.bind(db);
  const plans: string[][] = [];
  db.prepare = ((sql: string) => {
    const statement = prepare(sql);
    if (sql.includes("AS conflictTopic") && sql.includes("memory_priority")) {
      const all = statement.all.bind(statement);
      statement.all = (...args: unknown[]) => {
        const rows = prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as { detail: string }[];
        plans.push(rows.map(row => row.detail));
        return all(...args);
      };
    }
    return statement;
  }) as typeof db.prepare;
  const recentPreferences = () => store.memoryContextCandidates().slice(0, 8).map(row => row.id);
  expect(recentPreferences()).toEqual([11, 10, 9, 8, 7, 6, 5, 4].map(n => "note-" + n));
  expect(store.updateMemory("note-11", "普通事项")).toBe(true);
  expect(store.deleteMemory("note-10")).toBe(true);
  clock.run(60, "note-0");
  db.exec("ANALYZE");
  expect(recentPreferences()).toEqual([0, 9, 8, 7, 6, 5, 4, 3].map(n => "note-" + n));
  expect(store.memoryContextCandidates("/isolated", undefined, { projectOnly: true })[0].id).toBe("rule");
  expect(plans).toHaveLength(3);
  for (const plan of plans) {
    expect(plan.some(line => line.includes("COVERING INDEX idx_memory_priority"))).toBe(true);
    expect(plan.some(line => line.includes("TEMP B-TREE FOR ORDER BY"))).toBe(false);
  }
  expect(count(db, "memory_priority")).toBe(12);
});

it("merges bounded source windows in SQLite order when derived indexes cannot be used", () => {
  const db = open();
  migrate(db);
  const write = db.prepare(`INSERT INTO memories
    (id,owner_id,scope,content,created_at,updated_at,pinned,source)
    VALUES (?,?,'global','fixture',0,?,?,?)`);
  for (let i = 0; i < MEMORY_SEARCH_BUCKET + 13; i++) {
    write.run("m" + i, "desktop", i, 0, "manual");
    write.run("a" + i, "desktop", i, 0, "automatic");
    write.run("p" + i, "desktop", i, 1, "manual");
  }
  write.run("different-owner", "other", 501, 1, "manual");
  write.run("😀", "desktop", 500, 0, "manual");
  write.run("\uE000", "desktop", 500, 0, "automatic");
  const expected = [1, 0].flatMap(pin => db.prepare(`SELECT id FROM memories
    WHERE owner_id='desktop' AND pinned=? ORDER BY updated_at DESC,id LIMIT ?`).pluck().all(pin, MEMORY_SEARCH_BUCKET));
  const rows = basicMemoryCandidates(db, undefined, undefined, undefined, "desktop");
  expect(rows.map(row => row.id)).toEqual(expected);
});

it("upgrades the recent indexes once and skips disabled and quarantined originals", () => {
  const db = open();
  migrate(db);
  db.exec(`DROP INDEX idx_memories_context_source;
    CREATE INDEX idx_memories_context_source ON memories(owner_id,scope,project_path,bot_id,pinned,source,updated_at DESC,id);
    INSERT INTO memories(id,content,created_at,updated_at) VALUES ('active','current',0,0);
    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<300)
      INSERT INTO memories(id,content,created_at,updated_at,pinned,memory_state,quarantined)
      SELECT 'inactive-'||i,'hidden',0,i,i%2,CASE WHEN i%4<2 THEN 'disabled' ELSE 'active' END,i%4>=2 FROM c;`);
  migrate(db);
  const indexes = () => db.prepare(`SELECT name,sql FROM sqlite_schema
    WHERE name IN ('idx_memories_pinned','idx_memories_context_source') ORDER BY name`).all() as { sql: string }[];
  const saved = indexes();
  expect(saved).toHaveLength(2);
  for (const entry of saved) expect(entry.sql).toContain("quarantined=0 AND memory_state='active'");
  const version = db.pragma("schema_version");
  migrate(db);
  expect(db.pragma("schema_version")).toEqual(version);
  expect(basicMemoryCandidates(db, undefined, undefined, undefined, "desktop").map(row => row.id)).toEqual(["active"]);
  expect(count(db, "memories")).toBe(301);
});

it("reads legacy and compact postings together, cleans shared terms and does not lose IDs on VACUUM", () => {
  const db = open();
  const text = "specific connector";
  db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY, scope TEXT, project_path TEXT, content TEXT,
      created_at INTEGER,updated_at INTEGER);
    INSERT INTO memories VALUES ('old','global',NULL,'specific connector',1,2);
    CREATE TABLE memory_search_rows(memory_id TEXT PRIMARY KEY,version INTEGER NOT NULL,embedding_model TEXT,embedding BLOB);
    CREATE TABLE memory_search_terms(scope TEXT,scope_id TEXT,term TEXT,memory_id TEXT,
      PRIMARY KEY(scope,scope_id,term,memory_id)) WITHOUT ROWID;`);
  db.prepare("INSERT INTO memory_search_rows VALUES('old',2,?,?)").run(model.version, encodeVector(model.embed(text)!));
  for (const term of keys(text)) db.prepare("INSERT INTO memory_search_terms VALUES('global','',?,'old')").run(term);
  migrate(db);
  expect(count(db, "memory_documents")).toBe(0);
  expect(count(db, "memory_search_terms")).toBe(keys(text).length);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ id: "temporary", ...global, content: "temporary value" });
  for (const id of ["one", "two"]) store.addMemory({ id, ...global, content: text });
  store.addMemory({ id: "other", ...other, content: text });
  store.deleteMemory("temporary");
  db.exec("VACUUM; ANALYZE");
  const read = postingReader(db);
  const hits = () => read(global, keys(text)[0], 256).map(x => x.memory_id).sort();
  expect(hits()).toEqual(["old", "one", "two"]);
  expect(read(global, keys(text)[0], 2)).toHaveLength(2);
  expect(read(other, keys(text)[0], 256)).toEqual([{ memory_id: "other" }]);
  expect(count(db, "memory_terms")).toBe(keys(text).length * 2);
  expect(store.updateMemory("old", "replaced")).toBe(true);
  expect(count(db, "memory_search_terms")).toBe(0);
  store.deleteMemory("one");
  expect(hits()).toEqual(["two"]);
  db.exec("DELETE FROM memories");
  for (const table of ["memory_postings", "memory_terms", "memory_documents", "memory_lexicons",
    "memory_index_pending", "memory_vector_entries"]) expect(count(db, table)).toBe(0);
});

it("packs a pair index transactionally without touching stored embeddings or document IDs", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  const contents = Array.from({ length: 66 }, (_, i) => `specific group ${i}`);
  store.addAutomaticMemories({ ...global, contents });
  const addresses = () => db.prepare(`SELECT d.id,d.memory_id,e.leaf,s.embedding
    FROM memory_documents d JOIN memory_search_rows s USING(memory_id)
    JOIN memory_vector_entries e USING(memory_id) ORDER BY d.id`).all();
  const before = addresses();
  const common = memorySearchQuery("specific").keys[0][0];
  const expected = postingReader(db)(global, common, 100);
  expect(expected).toHaveLength(contents.length);
  db.exec(`
    CREATE TABLE pairs(term INTEGER NOT NULL,doc INTEGER NOT NULL,PRIMARY KEY(term,doc)) WITHOUT ROWID;
    CREATE INDEX idx_memory_posting_doc ON pairs(doc);
    INSERT INTO pairs SELECT j.value,d.id FROM memory_documents d, json_each(d.terms) j;
    DROP TRIGGER memory_document_delete;
    DROP TABLE memory_postings;
    ALTER TABLE pairs RENAME TO memory_postings;
    ALTER TABLE memory_documents DROP COLUMN terms;
  `);
  const pairs = count(db, "memory_postings");
  expect(() => db.transaction(() => {
    initializeMemory(db);
    throw new Error("abort physical migration");
  })()).toThrow("abort physical migration");
  expect(db.prepare("SELECT count(doc) FROM memory_postings").pluck().get()).toBe(pairs);
  migrate(db);
  expect(count(db, "memory_postings")).toBeLessThan(pairs);
  expect(addresses()).toEqual(before);
  expect(query(db).stats).toMatchObject({ rebuilt: 0, indexed: contents.length });
  expect(postingReader(db)(global, common, 100)).toEqual(expected);
  expect(store.deleteMemory(expected[0].memory_id)).toBe(true);
  migrate(db);
  expect(postingReader(db)(global, common, 100)).toEqual(expected.slice(1));
});

it("finishes a common term spanning multiple conversion pages and reports only completed ranges", () => {
  const db = open();
  db.exec(`
    CREATE TABLE memory_documents(id INTEGER PRIMARY KEY,memory_id TEXT UNIQUE NOT NULL,lexicon INTEGER NOT NULL);
    CREATE TABLE memory_postings(term INTEGER NOT NULL,doc INTEGER NOT NULL,PRIMARY KEY(term,doc)) WITHOUT ROWID;
    CREATE INDEX by_doc ON memory_postings(doc);
    WITH RECURSIVE docs(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM docs WHERE x<65538)
      INSERT INTO memory_documents SELECT x,'memory-'||x,1 FROM docs;
    INSERT INTO memory_postings SELECT 1,id FROM memory_documents;
    INSERT INTO memory_postings VALUES(2,31),(2,32),(2,65537),(4294967297,65538);
  `);
  const ranges: number[] = [];
  db.transaction(() => initializePostings(db, () => ranges.push(count(db, "memory_postings"))))();
  expect(ranges.slice(-2)).toEqual([2049, 2053]);
  expect(db.prepare("SELECT terms FROM memory_documents WHERE id=65538").get()).toEqual({ terms: "[1,4294967297]" });
  expect(db.prepare("SELECT segment,bits FROM memory_postings WHERE term=2 ORDER BY segment").all()).toEqual([
    { segment: 0, bits: 2147483648 }, { segment: 1, bits: 1 }, { segment: 2048, bits: 2 }
  ]);
  expect(db.prepare("SELECT bits FROM memory_postings WHERE term=1 AND segment=2048").get()).toEqual({ bits: 7 });
  db.transaction(() => initializePostings(db, () => { throw new Error("unexpected reindex"); }))();
});

it("rolls a partial segment and appended segments back together on a late posting error", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ ...global, id: "prior", content: "shared prior" });
  const term = memorySearchQuery("shared").keys[0][0];
  const read = () => postingReader(db)(global, term, 256);
  const batch = { ...global, operationId: "append", contents: Array.from({ length: 110 }, (_, i) => `shared ${i}`) };
  db.exec(`CREATE TEMP TRIGGER fail_post BEFORE INSERT ON memory_postings
    WHEN NEW.segment=2 BEGIN SELECT RAISE(FAIL, 'posting failure'); END`);
  expect(() => store.addAutomaticMemories(batch)).toThrow("posting failure");
  expect(read()).toEqual([{ memory_id: "prior" }]);
  for (const table of ["memories", "memory_documents", "memory_search_rows", "memory_vector_entries"]) {
    expect(count(db, table)).toBe(1);
  }
  expect(count(db, "memory_index_pending")).toBe(0);
  db.exec("DROP TRIGGER fail_post");
  expect(store.addAutomaticMemories(batch)).toBe(110);
  expect(read()).toHaveLength(111);
  expect(query(db).stats).toMatchObject({ indexed: 111, rebuilt: 0 });
});

it("merges partial posting segments, clears bit 31 and never aliases a reused document address", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => undefined);
  const read = postingReader(db);
  const [shared] = memorySearchQuery("shared").keys;
  const postings = () => db.prepare(`SELECT segment,bits FROM memory_postings
    WHERE term=(SELECT id FROM memory_terms WHERE digest=?) ORDER BY segment`)
    .all(Buffer.from(shared[0], "hex"));
  const docs = () => db.prepare("SELECT memory_id FROM memory_documents ORDER BY id DESC")
    .pluck().all() as string[];
  const check = () => {
    const expected = docs();
    for (const n of [1, 31, 32, 33, 65, 128]) {
      expect(read(global, shared[0], n).map(row => row.memory_id)).toEqual(expected.slice(0, n));
    }
  };
  for (const [start, end] of [[0, 17], [17, 59], [59, 96]]) {
    const contents = Array.from({ length: end - start }, (_, i) => "shared " + (start + i));
    store.addAutomaticMemories({ ...global, contents });
    check();
  }
  expect(postings()).toEqual([
    { segment: 0, bits: 0xfffffffe }, { segment: 1, bits: 0xffffffff },
    { segment: 2, bits: 0xffffffff }, { segment: 3, bits: 1 }
  ]);
  db.exec(`DELETE FROM memories WHERE id IN
    (SELECT memory_id FROM memory_documents WHERE id BETWEEN 31 AND 64 OR id>=95)`);
  check();
  expect(postings()).toEqual([{ segment: 0, bits: 0x7ffffffe }, { segment: 2, bits: 0x7ffffffe }]);
  store.addMemory({ id: "replacement", ...global, content: "independent" });
  db.exec("VACUUM; ANALYZE");
  expect(read(global, shared[0], 128)).not.toContainEqual({ memory_id: "replacement" });
  db.exec("DELETE FROM memories");
  for (const table of ["memory_terms", "memory_documents", "memory_postings", "memory_lexicons"]) {
    expect(count(db, table)).toBe(0);
  }
});

it("refreshes lexical versions and SQL invalidations without erasing a compatible vector or rescanning warm scopes", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ id: "a", ...global, content: "specific marker" });
  const old = db.prepare("SELECT embedding,embedding_model FROM memory_search_rows WHERE memory_id='a'").get();
  db.exec("UPDATE memory_search_rows SET version=1 WHERE memory_id='a'");
  expect(count(db, "memory_documents")).toBe(0);
  expect(count(db, "memory_index_pending")).toBe(1);
  migrate(db);
  expect(db.prepare("SELECT embedding,embedding_model FROM memory_search_rows WHERE memory_id='a'").get()).toEqual(old);
  expect(query(db)).toMatchObject({ ids: ["a"], stats: { rebuilt: 0 } });
  db.exec(`UPDATE memories SET content='rewritten', content_key=NULL WHERE id='a';
    INSERT INTO memories(id,content,created_at,updated_at) VALUES('b','specific beta',1,1);`);
  expect(count(db, "memory_index_pending")).toBe(2);
  migrate(db);
  expect(count(db, "memory_index_pending")).toBe(0);
  expect(db.prepare("SELECT 1 FROM memories WHERE content_key IS NULL").get()).toBeUndefined();
  expect(postingReader(db)(global, keys("specific marker")[0], 20)).toEqual([]);
  expect(query(db)).toMatchObject({ ids: ["b"], stats: { rebuilt: 2, indexed: 2 } });
  const changes = db.prepare("SELECT total_changes() AS n");
  const before = changes.get();
  migrate(db);
  expect(changes.get()).toEqual(before);
  expect(query(db).stats.rebuilt).toBe(0);
});

it("rolls back a failed block publication including earlier batches, temp runs, generation and operation ID", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addAutomaticMemories({ ...global, contents: ["specific original"] });
  const original = query(db);
  db.exec(`CREATE TEMP TABLE caller_data(id INTEGER);
    INSERT INTO caller_data VALUES(77);
    CREATE TEMP TRIGGER fail_block BEFORE INSERT ON memory_vector_blocks
      WHEN (SELECT COUNT(*) FROM memory_vector_blocks)>2 BEGIN SELECT RAISE(FAIL,'block failure'); END;`);
  const cache = db.pragma("cache_size"), temp = db.pragma("temp_store");
  const contents = Array.from({ length: VECTOR_BATCH_SIZE + 3 }, (_, i) => "generic " + i);
  const save = () => store.addAutomaticMemories({ ...global, contents, operationId: "replay" });
  db.transaction(() => {
    expect(save).toThrow("block failure");
    expect(query(db)).toEqual(original);
    expect(count(db, "memory_documents")).toBe(1);
    expect(count(db, "memory_capture_operations")).toBe(0);
    expect(count(db, "memory_index_pending")).toBe(0);
    expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'ocira_runs_%'").all()).toEqual([]);
    db.exec("DROP TRIGGER fail_block");
    expect(save()).toBe(contents.length);
    expect(save()).toBe(0);
  })();
  expect(count(db, "memories")).toBe(contents.length + 1);
  expect(count(db, "memory_vector_entries")).toBe(contents.length + 1);
  expect(query(db)).toMatchObject({ ids: original.ids, stats: { rebuilt: 0, indexed: contents.length + 1 } });
  expect(db.prepare("SELECT * FROM caller_data").get()).toEqual({ id: 77 });
  expect(db.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'ocira_runs_%'").all()).toEqual([]);
  expect(db.pragma("cache_size")).toEqual(cache);
  expect(db.pragma("temp_store")).toEqual(temp);
}, 30000);

it("drains more than one page of pending edits exactly once and leaves a prior generation readable after failure", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ id: "a", ...global, content: "specific target" });
  const n = VECTOR_BATCH_SIZE + 7;
  db.exec(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<${n})
      INSERT INTO memories(id,content,created_at,updated_at) SELECT 'm'||i,'ordinary '||i,1,1 FROM seq;`);
  migrate(db);
  const cold = query(db);
  expect(cold).toMatchObject({ ids: ["a"], stats: { rebuilt: n, indexed: n + 1 } });
  expect(query(db).stats.rebuilt).toBe(0);
  let called = 0;
  expect(() => query(db, { ...model, version: "bad-2", embed: text => {
    if (++called > VECTOR_BATCH_SIZE + 3) throw new Error("late encoder failure");
    return model.embed(text);
  }})).toThrow("late encoder failure");
  expect(query(db)).toMatchObject({ ids: ["a"], stats: { rebuilt: 0, indexed: n + 1 } });
  expect(query(db, { ...model, version: "good-2" })).toMatchObject({ ids: ["a"], stats: { rebuilt: n + 1, indexed: n + 1 } });
}, 30000);

it("consumes a one-shot source once, keeps empty retries valid and rolls back a source failure", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  const save = (contents: Iterable<string>) => store.addAutomaticMemories({ ...global, contents, operationId: "file" });
  function* broken() {
    yield "partial";
    throw new Error("read failed");
  }
  expect(save([" ", "\t"])).toBe(0);
  expect(() => save(broken())).toThrow("read failed");
  expect(count(db, "memories")).toBe(0);
  expect(count(db, "memory_capture_operations")).toBe(0);
  expect(save(["specific entry", "  SPECIFIC   entry  ", "additional"].values())).toBe(2);
  expect(save(broken())).toBe(0);
  expect(count(db, "memory_documents")).toBe(2);
  expect(query(db).stats.indexed).toBe(2);
});

it("indexes only accepted originals across SQL pages, deletion guards and account boundaries", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ ...global, id: "prior", content: "prior text" });
  store.addMemory({ ...global, id: "gone", content: "deleted text" });
  store.deleteMemory("gone");
  const corpus = Array.from({ length: 530 }, (_, i) => "accepted original " + i);
  const contents = ["prior text", ...corpus, " DELETED   text ", corpus[0], corpus[1].toUpperCase(), "prior text"];
  const request = { ...global, contents, operationId: "multi-page", sourceTaskId: "task", sourceSessionId: "session" };
  expect(store.addAutomaticMemories(request)).toBe(corpus.length);
  expect(store.addAutomaticMemories(request)).toBe(0);
  const saved = db.prepare(`SELECT content FROM memories WHERE source='automatic'
    AND source_task_id='task' AND source_session_id='session' ORDER BY rowid`).pluck().all();
  expect(saved).toEqual(corpus);
  expect(db.prepare("SELECT 1 FROM memories WHERE id='gone'").get()).toBeUndefined();
  expect(query(db).stats).toMatchObject({ indexed: corpus.length + 1, rebuilt: 0 });
  const second = new MemoryStore(db, () => model, () => "other");
  expect(second.addAutomaticMemories(request)).toBe(corpus.length + 2);
  for (const table of ["memories", "memory_documents", "memory_search_rows", "memory_vector_entries"]) {
    expect(count(db, table)).toBe(2 * corpus.length + 3);
  }
  expect(count(db, "memory_index_pending")).toBe(0);
});

it("keeps the end of a full-length original in both indexes and rejects an oversized batch atomically", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  const tail = " specific tail_marker_72938";
  const text = "📎" + "证".repeat(MEMORY_TEXT_LIMIT - tail.length - 2) + tail;
  const save = (contents: string[]) => store.addAutomaticMemories({ ...global, contents, operationId: "limit" });
  expect(text.length).toBe(MEMORY_TEXT_LIMIT);
  expect(() => save([text, text + "!"])).toThrow();
  expect(count(db, "memories")).toBe(0);
  expect(count(db, "memory_capture_operations")).toBe(0);
  expect(save([text])).toBe(1);
  const [id] = query(db).ids;
  expect(store.getMemory(id)?.content).toBe(text);
  const [word] = memorySearchQuery("tail_marker_72938").keys;
  expect(postingReader(db)(global, word[0], 1)).toEqual([{ memory_id: id }]);
  expect(() => store.updateMemory(id, text + "!")).toThrow();
  expect(query(db).ids).toEqual([id]);
});

it("keeps the first small edit of a cold scope bounded and reuses its embedding on the first read", () => {
  const db = open();
  migrate(db);
  const offline = new MemoryStore(db, () => undefined);
  const prior = Array.from({ length: 800 }, (_, i) => "older " + i);
  offline.addAutomaticMemories({ ...global, contents: prior });
  const encoded: string[] = [];
  const online = { ...model, embed(text: string) { encoded.push(text); return model.embed(text); } };
  const store = new MemoryStore(db, () => online);
  store.addMemory({ id: "new", ...global, content: "specific new" });
  store.addAutomaticMemories({ ...global, contents: ["one more"] });
  expect(encoded).toEqual(["specific new", "one more"]);
  expect(count(db, "memory_vector_entries")).toBe(0);
  expect(count(db, "memory_vector_state")).toBe(0);
  expect(query(db, online)).toMatchObject({ ids: ["new"], stats: { rebuilt: 802, indexed: 802 } });
  expect(encoded.slice(2)).toEqual(["specific", ...prior]);
  expect(query(db).stats.rebuilt).toBe(0);
});

it("handles replacement writes even when SQLite suppresses implicit delete triggers", () => {
  const db = open();
  db.pragma("recursive_triggers = OFF");
  migrate(db);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ id: "record", ...global, content: "specific fact" });
  db.exec(`INSERT OR REPLACE INTO memories(id,content,created_at,updated_at)
    VALUES('record','different fact',1,2)`);
  migrate(db);
  expect(postingReader(db)(global, keys("specific fact")[0], 10)).toEqual([]);
  expect(postingReader(db)(global, keys("different fact")[0], 10)).toEqual([{ memory_id: "record" }]);
  expect(query(db)).toMatchObject({ ids: [], stats: { indexed: 1, rebuilt: 1 } });
  db.exec(`INSERT OR REPLACE INTO memory_search_rows(memory_id,version,embedding_model,embedding)
    SELECT memory_id,version,'stale',NULL FROM memory_search_rows WHERE memory_id='record'`);
  expect(query(db)).toMatchObject({ ids: [], stats: { indexed: 1, rebuilt: 1 } });
  expect(query(db).stats.rebuilt).toBe(0);
  db.exec(`INSERT OR REPLACE INTO memory_search_rows(memory_id,version,embedding_model,embedding)
    SELECT memory_id,1,embedding_model,embedding FROM memory_search_rows WHERE memory_id='record'`);
  expect(count(db, "memory_index_pending")).toBe(1);
  expect(count(db, "memory_documents")).toBe(0);
  migrate(db);
  expect(postingReader(db)(global, keys("different fact")[0], 10)).toEqual([{ memory_id: "record" }]);
  expect(count(db, "memory_index_pending")).toBe(0);
});

it("keeps eligible old embeddings across mixed scopes and strips obsolete or unauthorized ones", () => {
  const db = open();
  db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY,scope TEXT,project_path TEXT,content TEXT,
      created_at INTEGER,updated_at INTEGER);
    INSERT INTO memories VALUES ('g','global',NULL,'specific global',1,1),
      ('p','project','/isolated','specific project',2,2),
      ('retired','project','/isolated','specific old',3,3),
      ('secret','global',NULL,'password: never_index_this',4,4),
      ('bad','project','relative','specific malformed',5,5);
    CREATE TABLE project_memory_provenance(memory_id TEXT PRIMARY KEY,evidence TEXT,evidence_owner TEXT,
      superseded_at INTEGER,superseded_by TEXT);
    INSERT INTO project_memory_provenance(memory_id,superseded_at) VALUES('retired',42);
    CREATE TABLE memory_search_rows(memory_id TEXT PRIMARY KEY,version INTEGER NOT NULL,embedding_model TEXT,embedding BLOB);`);
  db.prepare("INSERT INTO memory_search_rows SELECT id,1,?,? FROM memories")
    .run(model.version, encodeVector(model.embed("specific")!));
  migrate(db);
  expect(db.prepare("SELECT memory_id FROM memory_search_rows WHERE embedding IS NOT NULL ORDER BY memory_id").all())
    .toEqual([{ memory_id: "g" }, { memory_id: "p" }]);
  expect(count(db, "memory_documents")).toBe(2);
  const seen: string[] = [];
  const tracking = { ...model, embed(text: string) { seen.push(text); return model.embed(text); } };
  expect(query(db, tracking).ids).toEqual(["g"]);
  expect(count(db, "memory_vector_entries")).toBe(1);
  const search = vectorSearch(db, tracking, "specific")!;
  search.ensure(other);
  expect([...search.nearest(other).keys()]).toEqual(["p"]);
  expect(seen).toEqual(["specific", "specific"]);
  expect(count(db, "memory_vector_entries")).toBe(2);
});

it("grafts a large second import without repacking established leaves or losing pending writes", () => {
  const db = open();
  migrate(db);
  const store = new MemoryStore(db, () => model);
  const sized = (name: string) => Array.from({ length: 4100 }, (_, i) => name + " " + i);
  store.addAutomaticMemories({ ...global, contents: [...sized("base"), "specific needle"] });
  const before = db.prepare("SELECT leaf,ids FROM memory_vector_blocks ORDER BY leaf").all() as { leaf: number; ids: string }[];
  expect(before.length).toBeGreaterThan(16);
  new MemoryStore(db, () => undefined).addMemory({ id: "pending", ...global, content: "specific pending" });
  store.addAutomaticMemories({ ...global, contents: sized("next") });
  expect(db.prepare("SELECT leaf,ids FROM memory_vector_blocks WHERE leaf<=? ORDER BY leaf")
    .all(before[before.length - 1].leaf)).toEqual(before);
  const result = query(db);
  expect(result.stats).toMatchObject({ indexed: 8202, rebuilt: 1 });
  expect(result.ids).toHaveLength(2);
  expect(result.ids).toContain("pending");
  expect(query(db).stats.rebuilt).toBe(0);
  expect(db.prepare(`SELECT id FROM memory_vector_nodes n WHERE dirty OR (leaf=0 AND
    (size!=(SELECT SUM(size) FROM memory_vector_nodes WHERE parent=n.id)
      OR (SELECT COUNT(*) FROM memory_vector_nodes WHERE parent=n.id)>16))`).all()).toEqual([]);
  expect(count(db, "memory_vector_entries")).toBe(8202);
}, 30000);

it("moves indexed content between owners without retaining old postings or vector memberships", () => {
  const db = open();
  migrate(db);
  const owner = "f".repeat(64);
  const account = memoryIdentity(global, owner);
  const store = new MemoryStore(db, () => model);
  store.addMemory({ ...global, id: "moved", content: "specific handover" });
  const read = postingReader(db);
  const term = keys("specific handover")[0];
  expect(read(global, term, 1)).toHaveLength(1);
  db.prepare("UPDATE memories SET owner_id=? WHERE id='moved'").run(owner);
  expect(count(db, "memory_index_pending")).toBe(1);
  expect(read(global, term, 1)).toEqual([]);
  expect(query(db)).toMatchObject({ ids: [], stats: { indexed: 0 } });
  migrate(db);
  expect(read(account, term, 1)).toEqual([{ memory_id: "moved" }]);
  const search = vectorSearch(db, model, "specific")!;
  search.ensure(account);
  expect([...search.nearest(account).keys()]).toEqual(["moved"]);
  expect(query(db).ids).toEqual([]);
  expect(count(db, "memory_vector_entries")).toBe(1);
  expect(count(db, "memory_index_pending")).toBe(0);
});

it("reviews compatible legacy rows and fills keys in row order over the full SQLite integer range", () => {
  const db = open();
  db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY,scope TEXT,project_path TEXT,content TEXT,
      created_at INTEGER,updated_at INTEGER);
    INSERT INTO memories(rowid,id,scope,content,created_at,updated_at)
      VALUES(-9223372036854775808,'low','global','password: legacy_marker',1,2),
        (9223372036854775807,'high','global','specific high',3,4);
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<4096)
      INSERT INTO memories(rowid,id,scope,content,created_at,updated_at)
      SELECT i,'gap'||i,'global','ordinary '||i,1,2 FROM seq;
    CREATE TABLE memory_search_rows(memory_id TEXT PRIMARY KEY,version INTEGER NOT NULL,embedding_model TEXT,embedding BLOB);`);
  db.prepare("INSERT INTO memory_search_rows VALUES('low',2,?,?)")
    .run(model.version, encodeVector(model.embed("specific")!));
  migrate(db);
  expect(count(db, "memory_search_rows")).toBe(4098);
  expect(count(db, "memory_documents")).toBe(4097);
  expect(db.prepare("SELECT 1 FROM memories WHERE content_key IS NULL").get()).toBeUndefined();
  expect(db.prepare("SELECT embedding FROM memory_search_rows WHERE memory_id='low'").get()).toEqual({ embedding: null });
  expect(query(db)).toMatchObject({ ids: ["high"], stats: { indexed: 4097 } });
  expect(query(db).stats.rebuilt).toBe(0);
}, 30000);
