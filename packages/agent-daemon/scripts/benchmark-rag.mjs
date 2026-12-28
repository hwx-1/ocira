// Run inside agent-daemon: node --import tsx scripts/benchmark-rag.mjs [documents] [--legacy [--no-source] [--background] | --vectors | --stream] [--paragraphs] [--verify-all] [--keep] [--holdout | --validation]
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { openDatabase } from "../src/db/connection.ts";
import { initializeMemory } from "../src/memory/storage/schema.ts";
import { MemoryStore } from "../src/memory/storage/store.ts";
import { memoryContentKey, memoryIdentity } from "../src/memory/storage/records.ts";
import { memoryIndexKeys } from "../src/memory/search.ts";
import { vectorSearch } from "../src/memory/storage/vectors.ts";
import { decodeVector, encodeVector, MIN_SIMILARITY } from "../src/rag/vector.ts";
import { localModel } from "../src/rag/model.ts";

const count = Number(process.argv[2] ?? 10000);
assert.ok(Number.isInteger(count) && count >= 1000 && count <= 1000000);
const vectorsOnly = process.argv.includes("--vectors");
const legacy = process.argv.includes("--legacy");
const background = process.argv.includes("--background");
assert.ok(!background || legacy, "--background requires --legacy");
const noSource = process.argv.includes("--no-source");
assert.ok(!noSource || legacy, "--no-source requires --legacy");
const stream = process.argv.includes("--stream");
const paragraphs = process.argv.includes("--paragraphs");
assert.ok([legacy, vectorsOnly, stream].filter(Boolean).length <= 1, "Pick one ingestion mode");
const keep = process.argv.includes("--keep");
const holdout = process.argv.includes("--holdout");
const validation = process.argv.includes("--validation");
assert.ok(!holdout || !validation, "Pick a single query set");
const replay = process.env.RAG_BENCH_REPLAY;
const verifyAll = process.argv.includes("--verify-all");
assert.ok(!replay || !verifyAll, "Read-only query replay skips the import audit");
const home = realpathSync(replay || mkdtempSync(path.join(os.tmpdir(), "ocira-vector-bench-")));
if (replay) {
  assert.match(path.basename(home), /^ocira-vector-bench-[a-zA-Z0-9]{6}$/);
  assert.ok(statSync(path.join(home, "bench.db")).isFile());
}
console.error({ home, count, vectorsOnly, legacy });
let db = openDatabase(path.join(home, "bench.db"));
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
// Long notes arrive in topic order. At one million records the routing
// sample sees only the first topic. Identifiers at both ends catch clipping.
const followups = [
  "负责人逐条标记差异，汇总到当日看板。", "报表保留原始编号，交接时补上变更前后的说明。",
  "审核结束后由组长复核，未确认的信息继续放在待办栏。", "执行期间出现的新情况由现场同事补充记录，交给次日值班员复查。",
  "如遇联调计划变更，先更新通知范围，再将处理过程归入本周档案。", "周会上说明已完成数量和剩余工时，每条问题保留原始截图和复现过程。",
  "归档前对照清单确认日期与负责人，缺失项需另行登记。", "对比上次交接记录后整理遗漏内容，记录时间以实际操作为准。",
  "客服在工作日收集处理结果，月底由项目经理核对。", "请保留书面反馈和最终确认时间，按月整理同类工单。"
];
function document(i) {
  if (!paragraphs) return `${draw(teams)}团队${draw(actions)}${draw(topics)[0]}${draw(formats)}，编号 ${i + 10000}`;
  const topic = topics[Math.floor(i * topics.length / count)][0];
  const team = draw(teams);
  let text = `${team}团队${draw(actions)}${topic}${draw(formats)}，编号 ${i + 10000}。`;
  while (text.length < 450) text += draw(followups);
  return text + `${team}团队已提交${topic}复核清单，结案编号 ${71000000 + i}。`;
}
// A separate query set for checking the chosen search budget. Keep the
// corpus identical, without taking a verbatim sentence from the documents.
const queries = validation ? topics.flatMap(([cn, en], i) => [
  `上次由${teams[(i * 5 + 9) % teams.length]}负责的${cn}，最后怎么处理的？`,
  `List recent updates about ${en} from the team.`,
  `${teams[(i + 2) % teams.length]} / ${en} / ${formats[(i * 7 + 2) % formats.length]}`,
  `${cn} - 请核实编号 ${10000 + (i * 52973 + 421) % count} 的${formats[(i + 4) % formats.length]}`
]) : holdout ? topics.flatMap(([cn, en], i) => [
  `帮我查一下${teams[(i * 7 + 3) % teams.length]}的${cn}工作进展`,
  `Which team submitted the ${en} report?`,
  `${actions[(i + 7) % actions.length]}${cn}，编号 ${10000 + (i * 113 + 19) % count}`
]) : paragraphs ? topics.flatMap(([cn, en], i) => [
  `${cn}的交接和归档进展`, `Which team approved the ${en} report?`,
  `${teams[i % teams.length]}团队上次交接的${cn}工单，负责人确认了哪些差异？`,
  `${cn}需要保留哪些书面反馈和复核记录？月底请核对工单的最终确认时间。`
]) : topics.flatMap(([cn, en], i) => [cn, en, teams[i % teams.length] + " " + en + " 方案",
  teams[i % teams.length] + "团队" + cn + formats[i % formats.length]]);
const percentile = (values, q) => Number(values.slice().sort((a,b) => a-b)[Math.ceil(q * values.length) - 1].toFixed(2));
const summary = values => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95) });
function reopen() {
  db.close();
  db = openDatabase(path.join(home, "bench.db"));
}

const elapsed = start => Math.round(performance.now() - start);
const migrate = () => db.transaction(() => initializeMemory(db)).immediate();
const metrics = () => ({ indexed: 0, scored: 0, routed: 0, rebuilt: 0 });

async function build(model) {
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE projects(path TEXT PRIMARY KEY)");
  const times = {};
  if (legacy || vectorsOnly) {
    // A real pre-index table, no search tables, triggers, content keys or
    // secondary indexes. For --vectors retain the prior vector-only fixture.
    if (noSource) db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY,scope TEXT NOT NULL,
      project_path TEXT,content TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`);
    else if (legacy) db.exec(`CREATE TABLE memories(id TEXT PRIMARY KEY,scope TEXT NOT NULL,
      project_path TEXT,content TEXT NOT NULL,source TEXT NOT NULL DEFAULT 'manual',
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL)`);
    else migrate();
    const insert = db.prepare(noSource
      ? `INSERT INTO memories(id,scope,project_path,content,created_at,updated_at) VALUES(?,'project',?,?,1,1)`
      : `INSERT INTO memories(id,scope,project_path,content,source,created_at,updated_at)
      VALUES(?,'project',?,?,'automatic',1,1)`);
    const persist = vectorsOnly && db.prepare(`INSERT INTO memory_search_rows(memory_id,version,embedding_model,embedding)
      VALUES(?,0,?,?)`);
    const seed = db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const prefix = (Math.imul(i, 2654435761) >>> 0).toString(16).padStart(8, "0");
        const id = "mem_" + prefix + (legacy ? "-1234-4000-8000-000000000000" : "");
        const text = document(i);
        insert.run(id, home, text);
        if (persist) persist.run(id, model.version, encodeVector(model.embed(text)));
      }
    });
    // Fixture-only settings end with this connection. Start cold on disk.
    const start = performance.now();
    db.pragma("cache_size = -262144");
    seed();
    db.pragma("wal_checkpoint(TRUNCATE)");
    reopen();
    times.seedMs = elapsed(start);
    console.error({ seedMs: times.seedMs });
    const migration = performance.now();
    if (legacy) {
      migrate();
      times.schemaMs = elapsed(migration);
      console.error({ schemaMs: times.schemaMs });
    }
    const stats = metrics();
    let documentsEncoded = 0;
    let pendingStep;
    const search = vectorSearch(db, { ...model, embed(text) {
      documentsEncoded++;
      return model.embed(text);
    } }, queries[0], stats, background ? (_, step) => { pendingStep = step; } : undefined);
    documentsEncoded = 0; // exclude the query
    const index = performance.now();
    const ready = search.ensure(scope);
    if (background) {
      assert.equal(ready, false);
      assert.ok(pendingStep);
      assert.equal(documentsEncoded, 0);
      const slices = [];
      try {
        for (;;) {
          await new Promise(resolve => setImmediate(resolve));
          const start = performance.now();
          const done = pendingStep();
          slices.push(performance.now() - start);
          if (done) break;
          assert.ok(slices.length < count, "Background job is not making progress");
        }
      } finally { pendingStep.dispose?.(); }
      assert.equal(search.ensure(scope), true);
      times.ticks = slices.length;
      times.tickMs = { ...summary(slices), max: Number(Math.max(...slices).toFixed(2)) };
    }
    times.rebuildMs = elapsed(index);
    times.migrationMs = elapsed(migration);
    times.documentsEncoded = documentsEncoded;
    // The asynchronous job must finish on its own without a synchronous
    // repair on the next lookup. All originals still need one encoding.
    assert.equal(stats.rebuilt, background ? 0 : count);
    assert.equal(documentsEncoded, legacy ? count : 0);
  } else {
    migrate();
    const store = new MemoryStore(db);
    const start = performance.now();
    function* documents() {
      for (let i = 0; i < count; i++) yield document(i);
    }
    const contents = stream ? documents() : Array.from({ length: count }, (_, i) => document(i));
    assert.equal(store.addAutomaticMemories({ ...scope, contents }), count);
    times.insertMs = elapsed(start);
  }
  console.error(times);
  // Production reads can begin as soon as the write commits. Exercise
  // candidate materialization before SQLite has any planner statistics.
  if (!vectorsOnly) {
    const store = new MemoryStore(db);
    const start = performance.now();
    const first = store.memoryContextCandidates(home, undefined, { projectOnly: true, query: queries[0] });
    times.beforeAnalyzeHybridMs = Number((performance.now() - start).toFixed(2));
    assert.ok(first.length > 0);
    assert.equal(store.currentRows(first.map(row => row.id)).size, first.length);
  }
  const analyze = performance.now();
  db.exec("ANALYZE");
  db.pragma("wal_checkpoint(TRUNCATE)");
  times.analyzeAndCheckpointMs = elapsed(analyze);
  const opened = performance.now();
  reopen();
  // --vectors intentionally contains no lexical index. Never let the
  // migration during a full daemon open turn it into a hybrid benchmark.
  if (!vectorsOnly) migrate();
  times.reopenMs = Number((performance.now() - opened).toFixed(2));
  const warm = metrics();
  const start = performance.now();
  const search = vectorSearch(db, model, queries[0], warm);
  search.ensure(scope);
  search.nearest(scope);
  times.firstQueryMs = Number((performance.now() - start).toFixed(2));
  assert.equal(warm.rebuilt, 0);
  assert.equal(warm.indexed, count);
  return times;
}

function hasPostings() {
  return Boolean(db.prepare("SELECT 1 FROM memory_search_terms LIMIT 1").get() ||
    (db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_postings'").get() &&
     db.prepare("SELECT 1 FROM memory_postings LIMIT 1").get()));
}

// Outside timed operations, also check that the two channels and the source
// table agree. A plausible vector count alone cannot validate an import.
function audit(model) {
  const rows = table => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  let originals = 0, textUnits = 0, shortest = Infinity, longest = 0, vectorsChecked = 0;
  const boundaries = new Set([1, 256, 257, 4096, 4097, 16384, 16385, Math.ceil(count / 2), count]);
  // Compare ordered fixed-width vectors across ingestion modes and runtimes
  // without requiring identical document IDs or retaining their blobs in JS.
  const digest = createHash("sha256");
  state = 37;
  for (const row of db.prepare(`SELECT m.content,m.source,m.content_key,m.project_path,s.embedding_model,s.embedding
      FROM memories m LEFT JOIN memory_search_rows s ON s.memory_id=m.id ORDER BY m.rowid`).iterate()) {
    assert.equal(row.content, document(originals++));
    assert.equal(row.source, noSource ? "manual" : "automatic");
    assert.equal(row.project_path, home);
    if (!vectorsOnly) assert.equal(row.content_key, memoryContentKey(row.content));
    assert.equal(row.embedding_model, model.version);
    assert.equal(row.embedding?.byteLength, model.dimensions * 4);
    digest.update(row.embedding);
    if (verifyAll || boundaries.has(originals)) {
      assert.ok(Buffer.from(row.embedding).equals(encodeVector(model.embed(row.content))),
        "Saved vector does not match original " + originals);
      vectorsChecked++;
    }
    textUnits += row.content.length;
    shortest = Math.min(shortest, row.content.length);
    longest = Math.max(longest, row.content.length);
  }
  const members = rows("memory_vector_entries");
  assert.equal(originals, count);
  assert.equal(members, count);
  assert.equal(rows("memory_search_rows"), count);
  assert.ok(!db.prepare("SELECT 1 FROM memory_vector_entries WHERE leaf IS NULL LIMIT 1").get());
  assert.ok(!db.prepare("SELECT 1 FROM memory_vector_nodes WHERE dirty=1 OR parent<0 LIMIT 1").get());
  const branches = rows("memory_vector_nodes WHERE leaf=0");
  const packedBranches = rows("memory_vector_routes");
  assert.ok(branches > 0 && packedBranches === branches, "All new branches must have routing blocks");
  const sample = db.prepare(`SELECT m.id,m.content,m.content_key,m.scope,m.source,m.pinned,m.project_path,
      s.embedding_model,s.embedding FROM memories m JOIN memory_search_rows s ON s.memory_id=m.id
    WHERE m.rowid=?`);
  const samples = [...boundaries].filter(id => id <= count).map(id => sample.get(id));
  assert.equal(vectorsChecked, verifyAll ? count : samples.length);
  const source = { originals, members, branches, packedBranches, textUnits, shortest, longest, vectorsChecked, vectorSHA256: digest.digest("hex") };
  if (vectorsOnly) return source;
  assert.equal(rows("memory_index_pending"), 0);
  const documents = rows("memory_documents");
  assert.equal(documents, count);
  assert.ok(!db.prepare("SELECT 1 FROM memories WHERE content_key IS NULL LIMIT 1").get());
  const terms = db.prepare(`SELECT lower(hex(t.digest)) AS key FROM memory_documents d
    CROSS JOIN json_each(d.terms) j CROSS JOIN memory_terms t ON t.id=j.value
    CROSS JOIN memory_postings p ON p.term=t.id AND p.segment=(d.id >> 5)
    WHERE d.memory_id=? AND d.lexicon=t.lexicon AND (p.bits & (1 << (d.id & 31))) != 0`);
  for (const row of samples) {
    assert.equal(row.content_key, memoryContentKey(row.content));
    assert.deepEqual(terms.all(row.id).map(t => t.key).sort(), memoryIndexKeys(row).sort());
  }
  const postings = db.prepare("SELECT SUM(json_array_length(terms)) AS n FROM memory_documents").get().n;
  // Count the forward bits independently of the reverse lists. This also
  // catches driver-specific sign extension at the top bit of a segment.
  const cardinality = new Uint8Array(65536);
  for (let i = 1; i < cardinality.length; i++) cardinality[i] = cardinality[i >>> 1] + (i & 1);
  let segments = 0, setBits = 0;
  for (const { bits } of db.prepare("SELECT bits FROM memory_postings").iterate()) {
    assert.ok(Number.isInteger(bits) && bits > 0 && bits <= 0xffffffff);
    setBits += cardinality[bits & 0xffff] + cardinality[bits >>> 16];
    segments++;
  }
  assert.equal(setBits, postings);
  return { ...source, documents, postings, segments, setBits, terms: rows("memory_terms") };
}

try {
  const model = localModel();
  assert.ok(model, "Run rag:prepare first");
  if (replay) {
    db.pragma("query_only = ON");
    // Replays deliberately skip startup migrations. A missing policy
    // column makes the store fail closed and silently run lexical only.
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_schema WHERE type='table'
      AND name IN ('memory_priority','memory_vector_routes')`).get().n, 2,
      "Read-only replay needs a current --keep fixture. Run the storage migration first.");
    if (!vectorsOnly) assert.ok(db.prepare(`SELECT 1 FROM pragma_table_info('memory_policy_state')
      WHERE name='semantic_search'`).get(), "Read-only replay needs a current --keep fixture. This database requires a policy migration.");
  }
  const timings = replay ? {} : await build(model);
  assert.equal(!hasPostings(), vectorsOnly, "Match --vectors to the saved fixture");
  const store = new MemoryStore(db);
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
  const routeBlocks = [], unpackedParents = [];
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
    assert.ok(stats.scored <= 128);
    assert.ok(stats.coarse > 0 && stats.coarse <= 81920 && stats.coarse < count);
    scored.push(stats.scored);
    routed.push(stats.routed);
    if (stats.routeBlocks !== undefined) {
      routeBlocks.push(stats.routeBlocks);
      unpackedParents.push(stats.unpackedParents);
      if (!replay) assert.equal(stats.unpackedParents, 0, "Freshly built tree fell back to individual nodes");
    }
    coarse.push(stats.coarse ?? 0);
    if (wanted.length) {
      effective++;
      first += Number(wanted[0].id === hits[0]);
      total += wanted.length;
      found += wanted.filter(x => hits.slice(0,10).includes(x.id)).length;
    }
    if (vectorsOnly) continue;
    const end = performance.now();
    const candidates = store.memoryContextCandidates(home, undefined, { query: input, projectOnly: true });
    endToEnd.push(performance.now() - end);
    if (hits.length) assert.ok(candidates.some(row => row.id === hits[0] && Number.isFinite(row.similarity)),
      "Hybrid retrieval silently dropped its best semantic hit");
  }
  assert.ok(total > 0);
  const auditStart = performance.now();
  const checked = replay ? undefined : audit(model);
  if (checked) timings.auditMs = elapsed(auditStart);
  // Darwin reports ru_maxrss in bytes. Node normalizes to KiB, Bun 1.3
  // exposes the native value on this platform.
  const rssUnit = process.versions.bun && process.platform === "darwin" ? 2 ** 20 : 1024;
  console.log(JSON.stringify({ count, vectorsOnly, legacy, background, noSource, stream, paragraphs, replay: !!replay, holdout, validation,
    queries: queries.length, effective, checked, ...timings,
    recallAt10: found / total, found, total, top1: first / effective, exactBatchMs, indexMs: summary(indexed),
    hybridMs: vectorsOnly ? undefined : summary(endToEnd), coarse: summary(coarse), scored: summary(scored),
    routed: summary(routed), maxCoarse: Math.max(...coarse), maxScored: Math.max(...scored),
    routeBlocks: routeBlocks.length ? summary(routeBlocks) : undefined,
    maxUnpackedParents: unpackedParents.length ? Math.max(...unpackedParents) : undefined,
    databaseMiB, peakRSSMiB: Math.round(process.resourceUsage().maxRSS / rssUnit) }, null, 2));
  assert.ok(found / total >= 0.9, `Recall@10 below 90%: ${found}/${total}`);
} finally {
  db.close();
  if (!keep && !replay) rmSync(home, { recursive: true, force: true });
}
