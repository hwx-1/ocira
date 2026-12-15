import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-settings-lifecycle.mjs /path/to/compiled-daemon");
const home = await mkdtemp(path.join(os.tmpdir(), "ocira-settings-lifecycle-"));
const proc = spawn(binary, [], {
  env: { PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home,
    BOT_WEBHOOK_ENABLED: "0", MYAGENT_TRANSPORT: "stdio", TASK_QUEUE_AUTO: "0" }
});
let stderr = "";
proc.stderr.on("data", data => { stderr = (stderr + data).slice(-3000); });
const readline = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
let id = 0;
async function rpc(method, params = {}) {
  const requestId = ++id;
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
  for (;;) {
    const next = await readline.next();
    if (next.done) throw new Error(stderr || "daemon exited");
    const frame = JSON.parse(next.value);
    if (frame.id !== requestId) continue;
    if (frame.error) throw new Error(frame.error.message);
    return frame.result;
  }
}
const watchdog = setTimeout(() => proc.kill("SIGKILL"), 45_000);
try {
  const initial = await rpc("settings.get");
  assert.equal(initial.replaceSupported, true);
  const modified = await rpc("settings.update", { patch: {
    execution: { maxConcurrentTasks: 4 }, followUp: { mode: "steer" },
    personalization: { customInstructions: "Testing preferences only" }, browser: { showFullUrl: true }
  } });
  assert.equal(modified.settings.execution.maxConcurrentTasks, 4);
  assert.equal(modified.settings.followUp.mode, "steer");
  const exported = await rpc("settings.export");
  assert.deepEqual(JSON.parse(exported.content), modified.overrides);
  await assert.rejects(rpc("settings.update", { replace: true, patch: { execution: { maxConcurrentTasks: 0 } } }));
  assert.deepEqual((await rpc("settings.get")).overrides, modified.overrides);
  await assert.rejects(rpc("settings.reset", { scope: "not-a-setting" }));
  assert.deepEqual((await rpc("settings.get")).overrides, modified.overrides);
  const reset = await rpc("settings.reset", { scope: "browser" });
  assert.equal(reset.settings.browser.showFullUrl, initial.settings.browser.showFullUrl);
  assert.equal(reset.settings.followUp.mode, "steer");
  const replaced = await rpc("settings.update", { replace: true, patch: {
    execution: { queueAutoDispatch: false }, notifications: { onTaskComplete: false }
  } });
  assert.deepEqual(replaced.overrides, { execution: { queueAutoDispatch: false }, notifications: { onTaskComplete: false } });
  assert.equal(replaced.settings.personalization.customInstructions, initial.settings.personalization.customInstructions);
  assert.equal(replaced.settings.notifications.onTaskComplete, false);
  const saved = JSON.parse(await readFile((await rpc("settings.get")).path, "utf8"));
  assert.deepEqual(saved, replaced.overrides);
  console.log("PASS desktop stdio settings: save, export, invalid import rollback, scoped reset, atomic replacement, on-disk persistence");
} finally {
  clearTimeout(watchdog);
  const exited = proc.exitCode === null && proc.signalCode === null ? once(proc, "exit") : Promise.resolve();
  proc.stdin.end();
  await exited;
  await rm(home, { recursive: true, force: true });
}
