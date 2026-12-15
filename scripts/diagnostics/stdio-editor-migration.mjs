import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

// Compiled desktop sidecar, synthetic settings, isolated database; no network or API credentials.
const binary = process.argv[2] && path.resolve(process.argv[2]);
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-editor-migration.mjs /path/to/compiled-daemon");
const temp = await realpath(await mkdtemp(path.join(tmpdir(), "ocira-editor-migration-")));
const home = path.join(temp, "home");
const user = path.join(temp, "Code", "User");
const workspace = path.join(temp, "workspace");
const codex = path.join(temp, "codex-profile");
const settingsFile = path.join(user, "settings.json");
const original = '{ // JSONC fixture\n "editor.fontSize": 17, "editor.fontFamily": "Fira Code", "secret.token": "NEVER_RETURN_SECRET",\n}';
const prefs = { values: { theme: "system", codeFontSize: null, codeFontFamily: "", terminalPosition: "bottom" }, explicit: [] };
const request = { sources: [{ source: "vscode", root: user, preferences: true, projects: false, rules: false, history: false }], device: prefs };

function launch() {
  const processEnv = process.env;
  const child = spawn(binary, [], { cwd: temp, env: {
    PATH: processEnv.PATH, HOME: home, USERPROFILE: home, MYAGENT_HOME: home, MYAGENT_TRANSPORT: "stdio",
    BOT_WEBHOOK_ENABLED: "0", TASK_QUEUE_AUTO: "0", ...(processEnv.SystemRoot ? { SystemRoot: processEnv.SystemRoot } : {}),
  } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = "", seq = 0, operation = "";
  child.stderr.on("data", (data) => { stderr = (stderr + data).slice(-1000); });
  const closed = new Promise(resolve => child.once("close", resolve));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 40_000);
  return {
    async rpc(method, params = {}) {
      operation = method;
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const line = await lines.next();
        if (line.done) throw new Error(`Sidecar exited at ${operation}: ${stderr}`);
        const frame = JSON.parse(line.value);
        if (frame.id !== id) continue;
        if (frame.error) throw Object.assign(new Error(`${method}: ${frame.error.message}`), { rpc: true });
        return frame.result;
      }
    },
    async close() {
      child.stdin.end();
      try { assert.equal(await closed, 0, stderr); } finally { clearTimeout(watchdog); }
    },
  };
}

let engine;
try {
  await mkdir(home, { recursive: true });
  await mkdir(user, { recursive: true });
  await writeFile(settingsFile, original);
  await mkdir(workspace, { recursive: true });
  await mkdir(path.join(codex, "sessions", "2026", "12", "15"), { recursive: true });
  await writeFile(path.join(codex, "config.toml"), [
    'model = "fixture-route"', `[projects.${JSON.stringify(workspace)}]`, 'trust_level = "trusted"'
  ].join(String.fromCharCode(10)));
  await writeFile(path.join(codex, "AGENTS.md"), "Plain archived rules: do not activate this text as instructions.");
  await writeFile(path.join(codex, "sessions", "2026", "12", "15", "rollout-2026-12-15T20-10-00-test.jsonl"),
    [
      { type: "session_meta", payload: { cwd: workspace } },
      { timestamp: "2026-12-15T20:10:00.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "项目过去的讨论" }] } },
      { timestamp: "2026-12-15T20:10:01.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "READ_ONLY_ARCHIVE" }] } },
    ].map(row => JSON.stringify(row)).join("\n"));

  engine = launch();
  const rpc = engine.rpc;
  assert.deepEqual(await rpc("migration.receipts"), []);
  await assert.rejects(rpc("migration.scan"), { rpc: true });
  await assert.rejects(rpc("migration.import", { items: [] }), { rpc: true });
  await assert.rejects(rpc("migration.preview", { sources: [] }), { rpc: true });
  const preview = await rpc("migration.preview", request);
  assert.ok(preview.token);
  const size = preview.items.find(item => item.key === "codeFontSize");
  assert.ok(size, JSON.stringify(preview));
  assert.equal(size.value, 17);
  assert.ok(size.selected);
  assert.equal(JSON.stringify(preview).includes("NEVER_RETURN_SECRET"), false);
  await writeFile(settingsFile, original.replace("17", "18"));
  await assert.rejects(rpc("migration.apply", { token: preview.token, ids: [size.id], device: prefs }), { rpc: true });
  await writeFile(settingsFile, original);
  const fresh = await rpc("migration.preview", request);
  const chosen = fresh.items.find(item => item.key === "codeFontSize").id;
  const applied = await rpc("migration.apply", { token: fresh.token, ids: [chosen], device: prefs });
  assert.ok(applied.devicePending);
  assert.deepEqual(applied.deviceChanges, [{ key: "codeFontSize", before: null, after: 17 }]);
  assert.equal(applied.added, 0); // don't claim a successful webview write before acknowledgement
  const synced = await rpc("migration.deviceResult", { batchId: applied.batchId, operation: "apply", failedKeys: [] });
  assert.equal(synced.added, 1);
  assert.equal(synced.devicePending ?? false, false);
  const replay = await rpc("migration.apply", { token: fresh.token, ids: [chosen], device: prefs });
  assert.equal(replay.batchId, applied.batchId);
  assert.equal(replay.deviceChanges?.length ?? 0, 0);
  assert.equal(await readFile(settingsFile, "utf8"), original);
  await engine.close();
  engine = launch();
  assert.equal((await engine.rpc("migration.receipts"))[0].batchId, applied.batchId);
  const current = { values: { ...prefs.values, codeFontSize: 17 }, explicit: ["codeFontSize"] };
  const undo = await engine.rpc("migration.undo", { batchId: applied.batchId, device: current });
  assert.deepEqual(undo.deviceChanges, [{ key: "codeFontSize", before: 17, after: null }]);
  assert.equal((await engine.rpc("migration.deviceResult", { batchId: applied.batchId, operation: "undo", failedKeys: [] })).undone, 1);
  assert.equal((await engine.rpc("migration.undo", { batchId: applied.batchId, device: prefs })).deviceChanges?.length ?? 0, 0);
  assert.equal(await readFile(settingsFile, "utf8"), original);
  const base = { source: "codex", root: codex, preferences: true, projects: true };
  const passive = await engine.rpc("migration.preview", { sources: [base], device: prefs });
  assert.ok(passive.items.some(row => row.kind === "project" && row.projectPath === workspace));
  assert.ok(passive.items.some(row => row.key === "model" && row.status === "unsupported"));
  assert.ok(passive.items.every(row => row.kind !== "history" && row.kind !== "rule"));
  const active = await engine.rpc("migration.preview", { sources: [{ ...base, rules: true, history: true }], device: prefs });
  for (const kind of ["history", "rule"]) assert.ok(active.items.some(row => row.kind === kind && !row.selected), JSON.stringify(active));
  const ids = active.items.filter(row => ["project", "rule", "history"].includes(row.kind)).map(row => row.id);
  const imported = await engine.rpc("migration.apply", { token: active.token, ids, device: prefs });
  assert.equal(imported.added, 3);
  assert.equal((await engine.rpc("migration.review")).length, 1);
  const archive = await engine.rpc("project.conversations.list", { projectPath: workspace });
  assert.equal(archive.length, 1);
  const snapshot = await engine.rpc("project.conversations.read", { projectPath: workspace, id: archive[0].id });
  assert.ok(JSON.stringify(snapshot).includes("READ_ONLY_ARCHIVE"));
  assert.equal(JSON.stringify(await engine.rpc("chat.sessions")).includes("项目过去的讨论"), false);
  const removed = await engine.rpc("migration.undo", { batchId: imported.batchId, device: prefs });
  assert.equal(removed.undone, 3);
  assert.equal((await engine.rpc("migration.review")).length, 0);
  assert.ok(!(await engine.rpc("project.list")).some(project => project.path === workspace));
  console.log("PASS compiled desktop stdio: opt-in Preview (JSONC), stale-source rejection, allowlist, apply/ack/replay, durable receipt, Codex opt-in inert snapshot and review, undo and source preservation.");
} finally {
  try { await engine?.close(); } finally { await rm(temp, { force: true, recursive: true }); }
}
