// node --import tsx scripts/memory-eval/evaluate.mjs [--transfer|--audit|--dense] [--quality-gate]
// The synthetic set is a reproducible regression probe, not a blind validation
// set. Use --quality-gate to enforce the proposed product thresholds as well.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { cases as baseline, unrelated as negative } from "./cases.mjs";
import { audit, unrelatedAudit } from "./audit.mjs";
import { transfer, beyond } from "./transfer.mjs";
import { facilitiesFacts } from "./distractors.mjs";
import { checkBoundaries, database } from "./checks.mjs";
import { MemoryStore } from "../../src/memory/storage/store.ts";
import { localModel } from "../../src/rag/model.ts";
import { selectMemory } from "../../src/memory/selection.ts";
import { memorySources } from "../../src/memory/sources.ts";
import { fitContextSources } from "../../src/context/sources.ts";
import path from "node:path";

const auditMode = process.argv.includes("--audit");
const transferMode = process.argv.includes("--transfer");
const dense = process.argv.includes("--dense");
assert.ok([auditMode, transferMode, dense].filter(Boolean).length <= 1, "Choose only one evaluation corpus");
const separate = auditMode || transferMode;
const cases = auditMode ? { audit } : transferMode ? { transfer } : baseline;
const unrelated = auditMode ? unrelatedAudit : transferMode ? beyond : negative;
const roots = path.resolve("fixture");
const texts = [], queries = [];
const labeled = {};
for (const [kind, rows] of Object.entries(cases)) {
  for (const [content, ...questions] of rows) {
    const target = "m" + texts.length;
    texts.push({ id: target, content });
    for (const question of questions) {
      const index = labeled[kind] = (labeled[kind] ?? 0) + 1;
      queries.push({ key: kind + "-" + index, kind, question, target });
    }
  }
}
assert.equal(new Set(queries.map(item => item.question)).size, queries.length);
assert.equal(new Set(unrelated).size, separate ? 40 : 60);
assert.deepEqual(labeled, auditMode ? { audit: 60 } : transferMode ? { transfer: 60 } : { identifier: 60, synonym: 80, project: 60, decision: 50, incident: 50 });

// Keep all primary labels and their insertion order fixed. Add newer,
// unrelated records in the *same* project, beyond all recent windows.
if (dense) {
  for (const content of facilitiesFacts()) {
    if (texts.length === 10_000) break;
    texts.push({ id: "d" + texts.length, content });
  }
  assert.equal(new Set(texts.map(item => item.content)).size, 10_000);
}

function evaluate(model) {
  const db = database();
  const store = new MemoryStore(db, () => model);
  const reader = { enabled: () => true, candidates: (...args) => store.memoryContextCandidates(...args) };
  try {
    for (const [index, row] of texts.entries()) {
      store.addMemory({ ...row, scope: "project", projectPath: roots });
      // No result may depend on the speed of insertion or a clock tick.
      db.prepare("UPDATE memories SET created_at=?, updated_at=? WHERE id=?").run(index + 1, index + 1, row.id);
    }
    const selection = question => selectMemory(reader, roots, undefined, question, { projectOnly: true }, "route");
    const timings = [];
    const scores = {};
    const misses = [];
    const noise = [];
    for (const { key, kind, question, target } of queries) {
      const start = performance.now();
      const hits = selection(question).optional.project.map(row => row.id);
      timings.push(performance.now() - start);
      const rank = hits.indexOf(target) + 1;
      const goal = rank > 0 && rank <= 5;
      if (!goal) misses.push(key);
      if (hits.some(id => id !== target)) noise.push(key);
      for (const group of ["all", kind]) {
        const item = scores[group] ??= { queries: 0, top3: 0, hits: 0, returned: 0, rr: 0 };
        item.queries++;
        item.hits += Number(goal);
        item.returned += Math.min(hits.length, 5);
        item.top3 += Number(rank > 0 && rank <= 3);
        item.rr += rank ? 1 / rank : 0;
      }
    }
    const summary = Object.fromEntries(Object.entries(scores).map(([group, item]) => [group, {
      recall5: item.hits / item.queries, precision5: item.hits / Math.max(item.returned, 1),
      mrr: item.rr / item.queries, top3: item.top3 / item.queries
    }]));
    const irrelevant = [];
    for (const [index, question] of unrelated.entries()) {
      const sources = memorySources(selection(question));
      const { system } = fitContextSources({ window: 8192, messages: [{ role: "user", content: question }], tools: [], sources, system: "" });
      if (system) irrelevant.push(index + 1);
    }
    return { scores: summary, irrelevantRate: irrelevant.length / unrelated.length,
      p95ms: timings.sort((a,b) => a-b)[Math.ceil(timings.length * .95) - 1],
      misses, noise, irrelevant };
  } finally { db.close(); }
}

const model = localModel();
const { counts, failures } = separate ? { counts: {}, failures: [] } : checkBoundaries();
if (!separate) assert.deepEqual(counts, { isolation: 60, conflict: 50, preference: 40, safety: 50, budget: 40 });
const total = queries.length + unrelated.length + Object.values(counts).reduce((a,b) => a+b, 0);
assert.equal(total, separate ? 100 : 600);
const basic = evaluate();
const enhanced = model && evaluate(model);
const gates = {
  ...(!separate && { guards: failures.length === 0, identifier: basic.scores.identifier.top3 >= .95 }),
  basicIrrelevant: basic.irrelevantRate <= .03,
  enhanced: Boolean(enhanced && (separate || enhanced.scores.synonym.recall5 >= .85) && enhanced.scores.all.recall5 >= .90
    && enhanced.scores.all.precision5 >= .85 && enhanced.scores.all.mrr >= .85 && enhanced.irrelevantRate <= .03)
};
console.log(JSON.stringify({ version: 1, total, labeled, negative: unrelated.length, ...counts, failures,
  documents: texts.length, corpusFingerprint: createHash("sha256").update(JSON.stringify(texts)).digest("hex"),
  fingerprint: createHash("sha256").update(JSON.stringify([cases,unrelated])).digest("hex"),
  model: model?.version ?? "unavailable", basic, enhanced, gates }));
if (failures.length || (process.argv.includes("--quality-gate") && !Object.values(gates).every(Boolean))) process.exitCode = 1;
