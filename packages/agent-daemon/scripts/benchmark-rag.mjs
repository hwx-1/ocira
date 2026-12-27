// Run inside agent-daemon: node --import tsx scripts/benchmark-rag.mjs [documents] [--vectors] [--keep] [--holdout]
import { mkdtempSync, rmSync, statSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db/connection.ts";
import { initializeMemory } from "../src/memory/storage/schema.ts";
import { MemoryStore } from "../src/memory/storage/store.ts";
import { memoryIdentity } from "../src/memory/storage/records.ts";
import { vectorSearch } from "../src/memory/storage/vectors.ts";
import { decodeVector, encodeVector, MIN_SIMILARITY } from "../src/rag/vector.ts";
import { localModel } from "../src/rag/model.ts";

const count = Number(process.argv[2] ?? 10000);
assert.ok(Number.isInteger(count) && count >= 1000 && count <= 1000000);
const vectorsOnly = process.argv.includes("--vectors");
const keep = process.argv.includes("--keep");
const holdout = process.argv.includes("--holdout");
const replay = process.env.RAG_BENCH_REPLAY;
const home = realpathSync(replay || mkdtempSync(path.join(os.tmpdir(), "ocira-vector-bench-")));
if (replay) {
  assert.match(path.basename(home), /^ocira-vector-bench-[a-zA-Z0-9]{6}$/);
  assert.ok(statSync(path.join(home, "bench.db")).isFile());
}
console.error({ home, count, vectorsOnly });
const db = openDatabase(path.join(home, "bench.db"));
const scope = memoryIdentity({ scope: "project", projectPath: home });
const topics = [
  ["数据库备份", "Database backup"], ["工资发放", "员工薪酬结算"], ["天气预报", "明天会不会下雨"],
  ["计算机", "电脑"], ["密码重置", "password reset"], ["库存管理", "inventory management"],
  ["订单退款", "order refund"], ["用户登录", "user login"], ["文件上传", "file upload"],
  ["汽车维修", "vehicle repair"], ["会议记录", "meeting notes"], ["客户服务", "customer support"],
  ["网络安全", "network security"], ["数据分析", "data analysis"], ["旅行计划", "travel plan"],
  ["合同签订", "signing contracts"], ["预算审批", "budget approval"], ["发票处理", "invoice processing"],
  ["电子邮件", "email"], ["软件开发", "software development"], ["图像生成", "image generation"],
  ["产品设计", "product design"], ["数据恢复", "data recovery"], ["手机支付", "mobile payment"]
];
const teams = "上海 成都 珠海 重庆 西安 天津 合肥 青岛 南京 长沙 杭州 昆明 深圳 厦门 北京 广州".split(" ");
const actions = "提交 核对 完成 调整 制定 验证 重新评估 跟踪 管理 审查 汇总 归档".split(" ");
const formats = "计划 清单 报告 记录 方案 进展 流程 申请 注意事项 统计表 说明 日志".split(" ");
let state = 37;
const draw = list => list[Math.floor((state = Math.imul(state, 1664525) + 1013904223 >>> 0) / 2 ** 32 * list.length)];
const document = i => `${draw(teams)}团队${draw(actions)}${draw(topics)[0]}${draw(formats)}，编号 ${i + 10000}`;
// A separate query set for checking the chosen search budget. Keep the
// corpus identical, without taking a verbatim sentence from the documents.
const queries = holdout ? topics.flatMap(([cn, en], i) => [
  `帮我查一下${teams[(i * 7 + 3) % teams.length]}的${cn}工作进展`,
  `Which team submitted the ${en} report?`,
  `${actions[(i + 7) % actions.length]}${cn}，编号 ${10000 + (i * 113 + 19) % count}`
]) : topics.flatMap(([cn, en], i) => [cn, en, teams[i % teams.length] + " " + en + " 方案",
  teams[i % teams.length] + "团队" + cn + formats[i % formats.length]]);
const percentile = (values, q) => Number(values.slice().sort((a,b) => a-b)[Math.ceil(q * values.length) - 1].toFixed(2));
const summary = values => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });
function build(store, model) {
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE projects(path TEXT PRIMARY KEY)");
  initializeMemory(db);
  // Separate the persisted-vector upgrade from full text ingestion. These
  // fixtures have no lexical postings, and never report hybrid timings.
  const insert = db.prepare(`INSERT INTO memories(id,scope,project_path,content,source,created_at,updated_at)
    VALUES(?,'project',?,?,'automatic',1,1)`);
  const persist = db.prepare("INSERT INTO memory_search_rows(memory_id,version,embedding_model,embedding) VALUES(?,0,?,?)");
  const seed = db.transaction((start, end) => {
    for (let i = start; i < end; i++) {
      const id = "mem_" + (Math.imul(i, 2654435761) >>> 0).toString(16).padStart(8, "0");
      const text = document(i);
      insert.run(id, home, text);
      persist.run(id, model.version, encodeVector(model.embed(text)));
    }
  });
  const started = performance.now();
  if (vectorsOnly) {
    // Fixture setup only. Restore SQLite defaults before timing the real upgrade.
    const cache = db.pragma("cache_size", { simple: true });
    db.pragma("cache_size = -262144");
    seed(0, count);
    db.pragma(`cache_size = ${cache}`);
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.pragma("shrink_memory");
  } else {
    const documents = Array.from({ length: count }, (_, i) => document(i));
    assert.equal(store.addAutomaticMemories({ ...scope, contents: documents }), count);
  }
  const insertMs = Math.round(performance.now() - started);
  console.error({ insertMs });
  let rebuildMs;
  if (vectorsOnly) {
    const start = performance.now();
    const metrics = { indexed: 0, scored: 0, routed: 0, rebuilt: 0 };
    vectorSearch(db, model, queries[0], metrics).ensure(scope);
    assert.equal(metrics.rebuilt, count);
    rebuildMs = Math.round(performance.now() - start);
    console.error({ rebuildMs });
  }
  db.exec("ANALYZE");
  db.pragma("wal_checkpoint(TRUNCATE)");
  return { insertMs, rebuildMs };
}

try {
  const model = localModel();
  assert.ok(model, "Run rag:prepare first");
  const store = new MemoryStore(db);
  if (replay) {
    db.pragma("query_only = ON");
    assert.equal(!db.prepare("SELECT 1 FROM memory_search_terms LIMIT 1").get(), vectorsOnly, "Match --vectors to the saved fixture");
  }
  const timings = replay ? {} : build(store, model);
  const databaseMiB = Math.round(statSync(path.join(home, "bench.db")).size / 2 ** 20);
  // One streaming pass, every query against every stored vector. Keep only
  // ten winners per query. Ingestion uses a single timestamp in each mode.
  const all = db.prepare("SELECT memory_id AS id,embedding FROM memory_search_rows WHERE embedding IS NOT NULL");
  const references = queries.map(input => ({ input, query: model.embed(input), wanted: [] }));
  const scanStart = performance.now();
  let rows = 0;
  for (const row of all.iterate()) {
    const vector = decodeVector(row.embedding, model.dimensions);
    rows++;
    for (const { query, wanted } of references) {
      let score = 0;
      for (let i = 0; i < vector.length; i++) score += query[i] * vector[i];
      if (score < MIN_SIMILARITY || (wanted.length === 10 && score < wanted[9].score)) continue;
      let at = wanted.length;
      while (at && (score > wanted[at-1].score || (score === wanted[at-1].score && row.id < wanted[at-1].id))) at--;
      if (at < 10) {
        wanted.splice(at, 0, { id: row.id, score });
        if (wanted.length > 10) wanted.pop();
      }
    }
  }
  assert.equal(rows, count);
  const exactBatchMs = Math.round(performance.now() - scanStart);
  const indexed = [], scored = [], routed = [], endToEnd = [], coarse = [];
  let total = 0, found = 0, effective = 0, first = 0;
  for (const { input, wanted } of references) {
    const stats = { indexed: 0, scored: 0, routed: 0, rebuilt: 0 };
    const t = performance.now();
    const search = vectorSearch(db, model, input, stats);
    search.ensure(scope);
    const hits = [...search.nearest(scope).keys()];
    indexed.push(performance.now() - t);
    assert.equal(stats.indexed, count);
    assert.equal(stats.rebuilt, 0);
    assert.ok(stats.scored < count);
    assert.ok((stats.coarse ?? 0) < count);
    scored.push(stats.scored);
    routed.push(stats.routed);
    coarse.push(stats.coarse ?? 0);
    if (wanted.length) {
      effective++;
      first += Number(wanted[0].id === hits[0]);
      total += wanted.length;
      found += wanted.filter(x => hits.slice(0,10).includes(x.id)).length;
    }
    if (vectorsOnly) continue;
    const end = performance.now();
    store.memoryContextCandidates(home, undefined, { query: input, projectOnly: true });
    endToEnd.push(performance.now() - end);
  }
  assert.ok(total > 0);
  console.log(JSON.stringify({ count, vectorsOnly, replay: !!replay, holdout, queries: queries.length, effective, ...timings,
    recallAt10: found / total, found, total, top1: first / effective, exactBatchMs, indexMs: summary(indexed),
    hybridMs: vectorsOnly ? undefined : summary(endToEnd), coarse: summary(coarse), scored: summary(scored),
    routed: summary(routed), databaseMiB, peakRSSMiB: Math.round(process.resourceUsage().maxRSS / 1024) }, null, 2));
  assert.ok(found / total >= 0.9, `Recall@10 below 90%: ${found}/${total}`);
} finally {
  db.close();
  if (!keep && !replay) rmSync(home, { recursive: true, force: true });
}
