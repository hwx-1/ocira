import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

// Node 22.13+ creates an isolated, synthetic Cursor DB. Only the compiled
// desktop sidecar reads imports; no editor installation or credentials needed.
const binary = process.argv[2] && path.resolve(process.argv[2]);
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-cursor-migration.mjs /path/to/compiled-daemon");
const temp = await realpath(await mkdtemp(path.join(tmpdir(), "ocira-cursor-migration-")));
const home = path.join(temp, "home");
const project = path.join(temp, "My Project");
const root = path.join(temp, "Cursor");
const storage = path.join(root, "User", "globalStorage");
const file = path.join(storage, "state.vscdb");

function launch() {
  const child = spawn(binary, [], { cwd: temp, env: {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, MYAGENT_TRANSPORT: "stdio",
    BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "", seq = 0;
  child.stderr.on("data", data => { stderr = (stderr + data).slice(-1000); });
  const closed = new Promise(resolve => child.once("close", resolve));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 40_000);
  return {
    async rpc(method, params) {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error("Sidecar exited at " + method + ": " + stderr);
        const frame = JSON.parse(line.value);
        if (frame.id !== id) continue;
        if (frame.error) throw new Error(method + ": " + frame.error.message);
        return frame.result;
      }
    },
    async close() {
      child.stdin.end();
      try { assert.equal(await closed, 0, stderr); } finally { clearTimeout(watchdog); }
    }
  };
}

let engine;
try {
  await mkdir(home);
  await mkdir(project);
  await mkdir(storage, { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE composerHeaders(composerId TEXT PRIMARY KEY, lastUpdatedAt INTEGER, isArchived INTEGER, value TEXT);" +
      "CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value BLOB)");
    db.prepare("INSERT INTO composerHeaders VALUES (?,?,?,?)").run("fixture", 7, 0, "{}");
    const insert = db.prepare("INSERT INTO cursorDiskKV VALUES (?,?)");
    insert.run("bubbleId:fixture:aaa", Buffer.from(JSON.stringify({ type: 1, createdAt: 1000, text: "Cursor user fixture" })));
    insert.run("bubbleId:fixture:bbb", Buffer.from(JSON.stringify({ type: 2, createdAt: 1001, text: "Assistant reply not exposed" })));
  } finally { db.close(); }
  const sourceBytes = await readFile(file);
  engine = launch();
  const source = { source: "cursor", root, history: true, historyProjectPath: project };
  const result = await engine.rpc("migration.preview", { sources: [source] });
  assert.ok(result.items.some(x => x.kind === "history" && x.status === "new"), JSON.stringify(result.sources));
  assert.ok(!JSON.stringify(result).includes("Assistant reply not exposed"));
  const ids = result.items.filter(x => x.status === "new").map(x => x.id);
  const receipt = await engine.rpc("migration.apply", { token: result.token, ids });
  assert.equal(receipt.added, 2);
  assert.equal((await engine.rpc("migration.undo", { batchId: receipt.batchId })).undone, 2);
  assert.deepEqual(await readdir(storage), ["state.vscdb"]);
  assert.deepEqual(await readFile(file), sourceBytes);
  console.log("PASS compiled stdio Cursor SQLite: preview, manual binding, apply, undo and source preservation.");
} finally {
  try { await engine?.close(); } finally { await rm(temp, { recursive: true, force: true }); }
}
