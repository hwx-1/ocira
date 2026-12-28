// node --import tsx scripts/memory-eval/warmup.mjs [10000]
// In-memory SQLite, real bundled encoder. No desktop profile or network.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { database } from "./checks.mjs";
import { MemoryStore } from "../../src/memory/storage/store.ts";
import { MemoryPolicyStore } from "../../src/memory/storage/policy.ts";
import { localModel } from "../../src/rag/model.ts";

const n = Number(process.argv[2] ?? 10_000);
assert.ok(Number.isSafeInteger(n) && n >= 2000 && n <= 1_000_000);
const db = database();
const model = localModel();
assert.ok(model, "Local model is required for a warmup benchmark");
let calls = 0;
const encoder = { ...model, embed(input) { calls++; return model.embed(input); } };
const memory = new MemoryStore(db, () => encoder, () => "desktop", true);
const query = query => memory.memoryContextCandidates(undefined, undefined, { query });

try {
  const policy = new MemoryPolicyStore(db);
  const start = policy.reconcile({ memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: false });
  function* source() {
    yield "数据库备份";
    for (let i = 1; i < n; ++i) yield "配送服务 parcel_" + i + " 在派件前检查订单区域 " + (i % 105);
  }
  assert.equal(memory.addAutomaticMemories({ scope: "global", contents: source() }), n);
  assert.equal(calls, 0);
  policy.begin({ ...start, memorySemanticSearch: true }, start.revision);
  const t = performance.now();
  const first = query("parcel_1900");
  const coldMs = performance.now() - t;
  const coldCalls = calls;
  assert.ok(coldCalls < 128 && first.some(row => row.content.includes("parcel_1900")));
  assert.equal(memory.semanticStatus(), "building");
  const ticks = [];
  while (memory.semanticStatus() === "building") {
    const begin = performance.now();
    await setImmediate();
    ticks.push(performance.now() - begin);
    assert.ok(ticks.length < n);
  }
  const buildMs = performance.now() - t;
  assert.equal(memory.semanticStatus(), "local");
  const { indexed } = db.prepare("SELECT count(*) AS indexed FROM memory_vector_entries WHERE leaf IS NOT NULL").get();
  assert.equal(indexed, n);
  const hot = performance.now();
  const target = query("Database backup").find(row => row.content === "数据库备份");
  const hotMs = performance.now() - hot;
  assert.ok(target?.similarity > 0.6);
  ticks.sort((a, b) => a - b);
  console.log(JSON.stringify({ records: n, coldCalls, coldMs, buildMs, turns: ticks.length,
    p95TurnMs: ticks[Math.ceil(ticks.length * 0.95) - 1], maxTurnMs: ticks.at(-1),
    hotMs, indexed, retrieved: true }));
} finally {
  memory.stopWarmup();
  db.close();
}
