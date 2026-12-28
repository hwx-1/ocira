// node --import tsx scripts/memory-eval/browse.mjs
// SQLite + JSON only. No application profile, disk, RPC or WebView timings.
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import assert from "node:assert/strict";
import { memoryPage } from "../../src/memory/storage/browse.ts";
import { database } from "./checks.mjs";

const db = database();
try {
  const sessionId = randomUUID();
  const insert = db.prepare("INSERT INTO memories(id,scope,project_path,content,created_at,updated_at,pinned) VALUES (?,'project',?,?,?,?,?)");
  const project = path.resolve("fixture");
  let saved = 0;
  const load = db.transaction(count => {
    while (saved < count) {
      const i = ++saved;
      const content = `支付回调记录 ${i}，按订单编号合并重复投递。检查 src/order_sync/job_${i}.ts，在发布到 queue 之前更新订单状态。`;
      insert.run("memory-" + i, project, content, i, i, Number(i % 971 === 0));
    }
  });
  const page = options => memoryPage(db, "desktop", { sessionId, limit: 30, ...options }, row => row);
  function measure(name, selection, matches) {
    const latencies = [];
    for (let i = -3; i < 30; i++) {
      const start = performance.now();
      const result = page(selection);
      JSON.stringify(result);
      if (i >= 0) latencies.push(performance.now() - start);
      assert.equal(result.total, saved);
      assert.equal(result.matches, matches);
      assert.equal(result.records.length, Math.min(30, matches));
    }
    latencies.sort((a, b) => a - b);
    const quantile = p => +latencies[Math.ceil(p * latencies.length) - 1].toFixed(2);
    console.log(JSON.stringify({ saved, name, matches, samples: latencies.length,
      p50Ms: quantile(0.5), p95Ms: quantile(0.95), p99Ms: quantile(0.99) }));
  }
  for (const count of [10_000, 100_000]) {
    load(count);
    measure("first", {}, count);
    const first = page({});
    assert.ok(first.next);
    const after = { after: first.next };
    assert.equal(new Set([...first.records, ...page(after).records].map(row => row.id)).size, 60);
    measure("next", after, count);
    measure("identifier", { query: "job_7777.ts" }, 1);
    measure("many", { query: "支付 回调" }, count);
  }
} finally {
  db.close();
}
