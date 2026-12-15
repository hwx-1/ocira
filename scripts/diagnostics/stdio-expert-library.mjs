import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
if (!binary) throw new Error("Usage: node scripts/diagnostics/stdio-expert-library.mjs /path/to/compiled-daemon");
const home = await mkdtemp(path.join(os.tmpdir(), "ocira-expert-library-"));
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
  const initial = await rpc("experts.list", { includeDisabled: true });
  const builtin = initial.find(expert => expert.source === "builtin");
  assert.ok(builtin, "bundled expert catalog required");
  const base = {
    id: "test-ocira-expert", name: "验证专家", systemPrompt: "校对应用文案；不使用工具。",
    capabilities: [], modelPreference: { tier: "structured_output", temperature: 0.2 }, createOnly: true
  };
  const created = await rpc("experts.save", { expert: base });
  assert.equal(created.source, "custom");
  assert.deepEqual(created.capabilities, []);
  assert.deepEqual(created.allowedTools, []);
  await assert.rejects(rpc("experts.save", { expert: { ...base, id: builtin.id } }), /已存在|占用/);
  await assert.rejects(rpc("experts.save", { expert: base }), /已存在|占用/);
  const saved = await rpc("experts.save", { expert: { ...base, createOnly: false, name: "更新名称", capabilities: undefined } });
  assert.equal(saved.name, "更新名称");
  assert.equal(saved.modelPreference.tier, "structured_output");
  assert.deepEqual(saved.allowedTools, []);
  const disabled = await rpc("experts.setEnabled", { id: created.id, enabled: false });
  assert.equal(disabled.enabled, false);
  assert.ok(!(await rpc("experts.list")).some(row => row.id === created.id));
  const copies = []; // RPC is serialized by the stdio fixture.
  copies.push(await rpc("experts.duplicate", { id: created.id }), await rpc("experts.duplicate", { id: created.id }));
  assert.notEqual(copies[0].id, copies[1].id);
  assert.deepEqual(copies[0].allowedTools, []);
  assert.equal(copies[0].invocationMode, "manual");
  const exported = await rpc("experts.export", { ids: [created.id] });
  assert.equal(exported.files.length, 1);
  const imported = await rpc("experts.import", { files: [...exported.files, { fileName: "invalid.md", content: "not an expert" }] });
  assert.equal(imported.imported.length, 1);
  assert.equal(imported.skipped.length, 1);
  assert.notEqual(imported.imported[0], created.id);
  const restored = await rpc("experts.resetBuiltin", { id: builtin.id });
  assert.equal(restored.source, "builtin");
  await assert.rejects(rpc("experts.delete", { id: builtin.id }), /不能删除/);
  assert.deepEqual(await rpc("experts.delete", { id: copies[0].id }), { deleted: true });
  assert.ok(!(await rpc("experts.list", { includeDisabled: true })).some(row => row.id === copies[0].id));
  console.log("PASS desktop stdio: create/edit without widening tools, collision protection, disable, duplicate, import/export, builtin safeguards");
} finally {
  clearTimeout(watchdog);
  const exited = proc.exitCode === null && proc.signalCode === null ? once(proc, "exit") : Promise.resolve();
  proc.stdin.end();
  await exited;
  await rm(home, { recursive: true, force: true });
}
