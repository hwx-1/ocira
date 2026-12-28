/**
 * Two real stdio engines, one *disposable* SQLite database. Supply the built
 * dist/index.js from the reviewed Git snapshot, never a user's data directory.
 * Add --sidecar /path/to/compiled-daemon to run the current side with Bun,
 * or --schema to print a Markdown schema inventory from a Node replay.
 * The cases use synthetic inputs. They are not production history or sign-off.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { describeSchema, memorySchema } from "./memory-eval/schema.mjs";

const report = process.argv.includes("--schema");
const status = report ? console.error : console.log;
const sidecarIndex = process.argv.indexOf("--sidecar");
const sidecar = sidecarIndex >= 0 && process.argv[sidecarIndex + 1];
if (sidecarIndex >= 0 && (!sidecar || !existsSync(sidecar) || report)) {
  throw new Error("Select a compiled daemon with --sidecar PATH, separately from --schema");
}

const legacy = path.resolve(process.argv[2] || "");
if (!process.argv[2] || !existsSync(legacy) || path.basename(legacy) !== "index.js") {
  throw new Error("Supply the compiled historical agent-daemon dist/index.js");
}
const current = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const loader = import.meta.resolve("tsx");
const home = mkdtempSync(path.join(os.tmpdir(), "ocira-memory-upgrade-"));
const projectPath = path.join(home, "sample");
const dbPath = path.join(home, "exercise.sqlite");
const settings = path.join(home, "settings.json");
mkdirSync(projectPath);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const evidence = { synthetic: true, os: os.platform(), arch: os.arch(), node: process.version,
  historicalEntrySha256: sha(readFileSync(legacy)), started: new Date().toISOString(), cases: [] };
function inspect(fn) {
  const db = new Database(dbPath, { fileMustExist: true });
  try { return fn(db); } finally { db.close(); }
}
function check(id, validates, condition) {
  evidence.cases.push({ id, validates, pass: Boolean(condition) });
  status(id, condition ? "OK" : "FAIL", validates);
}
async function engine(old, run) {
  const useBinary = !old && sidecar;
  const child = spawn(useBinary ? path.resolve(sidecar) : process.execPath,
    old ? [legacy] : useBinary ? [] : ["--import", loader, current], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home,
      DAEMON_DB_PATH: dbPath, MYAGENT_TRANSPORT: "stdio", BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0" }
  });
  const done = once(child, "exit");
  const timeout = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let messageId = 0;
  let lastError = "";
  child.stderr.on("data", data => { lastError = (lastError + data).slice(-1000); });
  async function rpc(method, params = {}) {
    const id = ++messageId;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error("engine exited during " + method);
      const response = JSON.parse(line.value);
      if (response.id !== id) continue;
      if (response.error) throw new Error(method + " " + response.error.message);
      return response.result;
    }
  }
  try { await run(rpc); }
  finally {
    child.stdin.end();
    const [status] = await done;
    clearTimeout(timeout);
    if (status !== 0) throw new Error((old ? "old" : "current") + " engine failed " + lastError.replaceAll(home, "[fixture]"));
  }
}

const scope = { scope: "project", projectPath };
let first, second, stale, future;
try {
  await engine(true, async rpc => {
    await rpc("project.add", { path: projectPath });
    first = await rpc("memory.add", { ...scope, content: "legacy migration probe", pinned: true });
  });
  const initialSchema = report && inspect(memorySchema);
  evidence.snapshotSha256 = sha(readFileSync(dbPath));
  evidence.sqlite = inspect(db => db.prepare("SELECT sqlite_version()").pluck().get());
  if (sidecar) {
    // The trigger runs on the actual writer connection. No diagnostic RPC or
    // changes to the packaged binary are needed. Only the disposable fixture
    // receives this probe, after taking the digest of the legacy database.
    evidence.sidecarSha256 = sha(readFileSync(sidecar));
    inspect(db => db.exec(`CREATE TABLE runtime_probe(version TEXT, opt TEXT);
      CREATE TRIGGER capture_runtime AFTER INSERT ON memories WHEN NOT EXISTS(SELECT 1 FROM runtime_probe) BEGIN
        INSERT INTO runtime_probe SELECT sqlite_version(), compile_options FROM pragma_compile_options;
      END;`));
  }
  await engine(false, async rpc => {
    const { sessionId } = await rpc("memory.v2.policy", { op: "get" });
    const scope = { kind: "project", projectPath };
    const create = async content => {
      const saved = await rpc("memory.v2.create", { requestId: randomUUID(), sessionId, scope, content });
      return rpc("memory.v2.get", { sessionId, ...saved });
    };
    const { records: rows } = await rpc("memory.v2.list", { sessionId, projectPath });
    check("DB-01", "old insert and first upgrade preserve identity, scope, text and pin exactly once",
      rows.length === 1 && rows[0].id === first.id && rows[0].projectPath === projectPath && rows[0].pinned && rows[0].content === first.content);
    second = await create("compatible new fact");
    stale = await create("never replay this fixture");
    future = await create("future evidence fixture");
    await create("本项目统一使用 pnpm。");
  });
  if (sidecar) {
    inspect(db => {
      const options = db.prepare("SELECT version,opt FROM runtime_probe ORDER BY opt").all();
      assert.ok(options.length);
      const [version] = new Set(options.map(r => r.version));
      assert.match(version, /^\d+\.\d+\.\d+/u);
      evidence.sidecarSqlite = { version, options: options.map(r => r.opt).filter(o => /^[A-Z0-9_]+(?:=[0-9]+)?$/u.test(o)) };
      db.exec("DROP TRIGGER capture_runtime; DROP TABLE runtime_probe");
    });
  }
  const upgradedSchema = report && inspect(memorySchema);
  await engine(true, async rpc => {
    const rows = await rpc("memory.list");
    check("DB-02", "current insert is readable by the old engine in the local compatibility scope",
      rows.filter(row => row.id === second.id && row.content === second.content).length === 1);
    assert.equal((await rpc("memory.delete", { id: first.id })).deleted, true);
    await rpc("memory.add", { ...scope, content: "本项目统一使用 npm。" });
  });
  // The old schema has no V2 type field. Simulate an opaque future evidence
  // kind and an unmappable scope. Neither may be destructively coerced.
  inspect(db => {
    db.prepare("INSERT INTO project_memory_provenance(memory_id,evidence,evidence_owner) VALUES(?,?,?)")
      .run(future.id, JSON.stringify({ kind: "future_evidence" }), "desktop");
    db.prepare("INSERT INTO memories(id,scope,content,created_at,updated_at) VALUES('bad-scope','project','unbound',1,1)").run();
  });
  await engine(false, async rpc => {
    const rows = await rpc("memory.list");
    check("DB-03", "old deletion survives restart", !rows.some(row => row.id === first.id));
    check("DB-05", "unrecognized provenance is withheld from normal use", !rows.some(row => row.id === future.id));
    check("DB-06", "missing project scope is not exposed as a global record or counted",
      !rows.some(row => row.id === "bad-scope") && (await rpc("system.diagnostics")).counts.memories === rows.length);
    check("DB-07", "two exclusive project decisions are both suspended",
      rows.filter(row => row.provenance?.conflict?.state === "unresolved").length === 2);
    const { sessionId } = await rpc("memory.v2.policy", { op: "get" });
    assert.deepEqual(await rpc("memory.v2.delete", {
      id: stale.id, requestId: randomUUID(), sessionId, expectedRevision: stale.updatedAt
    }), { deleted: true, recallBlocked: true });
    await rpc("settings.update", { patch: { personalization: { memoryEnabled: false } } });
  });
  const blocked = inspect(db => {
    assert.equal(db.prepare("SELECT count(*) FROM memories WHERE id IN (?,?)").pluck().get("bad-scope", future.id), 2);
    assert.equal(JSON.parse(db.prepare("SELECT evidence FROM project_memory_provenance WHERE memory_id=?").pluck().get(future.id)).kind, "future_evidence");
    let denied = false;
    try {
      db.prepare("INSERT INTO memories(id,scope,project_path,content,created_at,updated_at) VALUES(?,'project',?,?,1,1)")
        .run(stale.id, projectPath, stale.content);
    } catch (error) { if (error.code !== "SQLITE_CONSTRAINT_TRIGGER") throw error; denied = true; }
    db.exec("DELETE FROM memory_search_rows; DELETE FROM memory_vector_state;");
    return denied;
  });
  writeFileSync(settings, JSON.stringify({ personalization: { memoryEnabled: true } }));
  await engine(false, async rpc => {
    const rows = await rpc("memory.list");
    check("DB-04", "deleted ID is refused on replay and absent after derived index rebuild",
      blocked && !rows.some(row => row.id === stale.id) && rows.some(row => row.id === second.id));
    const config = await rpc("settings.get");
    check("projection", "stale file cannot re-enable memory after restart",
      config.settings.personalization.memoryEnabled === false && config.memoryProjectionState === "failed");
  });
  inspect(db => {
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
    for (const table of ["memory_search_rows", "memory_documents", "memory_vector_entries"]) {
      assert.equal(db.prepare("SELECT count(*) FROM " + table + " WHERE memory_id IN (?,?)").pluck().get(first.id, stale.id), 0);
    }
    assert.equal(db.prepare("SELECT count(*) FROM memory_search_rows WHERE memory_id=?").pluck().get(second.id), 1);
  });
  status(JSON.stringify(evidence));
  if (evidence.cases.some(row => !row.pass)) process.exitCode = 1;
  else if (report) console.log(describeSchema(initialSchema, upgradedSchema, evidence.sqlite));
} finally {
  rmSync(home, { recursive: true, force: true });
}
