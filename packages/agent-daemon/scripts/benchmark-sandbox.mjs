// Run with Node 22 and --import tsx. The provider is deterministic. Every
// approval, tool call, OS sandbox, process and tool result below is real.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ocira-sandbox-bench-"));
const home = path.join(root, "home");
const project = path.join(root, "project");
let closeDatabase;
fs.mkdirSync(home);
fs.mkdirSync(project);
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, MYAGENT_HOME: path.join(home, "engine"),
  DAEMON_DB_PATH: path.join(home, "engine", "bench.db"), EXPERTS_DIR: path.join(home, "experts"),
  SHELL: "/bin/sh", TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
});
try {
  const { createTestRuntime } = await import("../src/testing/daemon-runtime.ts");
  const { expertRegistry } = await import("../src/experts/loader.ts");
  expertRegistry.close();
  const { providerRegistry } = await import("../src/model-provider-runtime/global.ts");
  const { runProviderTask } = await import("../src/model-provider-runtime/task-runner.ts");
  const { daemonDb } = await import("../src/db/sqlite.ts");
  const { engineSettings } = await import("../src/system/settings.ts");
  const { getSandboxCapabilities } = await import("../src/sandbox/os-sandbox.ts");
  const { beginAttempt } = await import("../src/system/task-settlement.ts");
  const { namedAgentOwner } = await import("../src/transport/named-agent-runtime.ts");
  const { tasks, terminal, events } = createTestRuntime();
  closeDatabase = () => daemonDb.close();
  terminal.start();
  const count = 8;
  const samples = 3;
  const runtime = tasks.tools.sandboxes;
  const broadcast = events.broadcast.bind(events);
  let peak = 0;
  events.broadcast = (event, seq) => {
    if (event.type === "pty.stdout") peak = Math.max(peak, runtime.snapshot().active);
    return broadcast(event, seq);
  };
  const delayMs = process.platform === "win32" || process.argv.includes("--no-delay") ? 0 : 120;
  const prefix = delayMs ? "sleep 0.12" : process.platform === "win32" ? "Get-Content" : "cat";
  const file = i => "fixture-" + i + ".txt";
  const instructions = Array.from({ length: count }, (_, i) => {
    fs.writeFileSync(path.join(project, file(i)), "receipt-" + i);
    return prefix + (delayMs ? " && cat " : " ") + file(i);
  });
  engineSettings.update({
    sandbox: { mode: "read-only", networkMode: "off" },
    approval: { policy: "by-risk", allowedCommandPrefixes: [prefix] }
  });
  const capabilities = getSandboxCapabilities();
  if (!capabilities.confined) throw new Error(capabilities.detail);
  const original = providerRegistry.generate;
  let received = 0;
  providerRegistry.generate = async (_model, input, emit) => {
    const results = input.messages.filter(m => m.role === "tool");
    if (!results.length) {
      for (const [i, command] of instructions.entries()) {
        emit({ type: "tool-call", id: "call-" + i, name: "pty_execCommand",
          arguments: JSON.stringify({ command, readOnly: true, timeoutSec: 5 }) });
      }
      emit({ type: "finish", finishReason: "tool-calls" });
    } else {
      assert.equal(results.length, count);
      for (const [i, result] of results.entries()) {
        assert.equal(result.toolCallId, "call-" + i);
        const receipt = JSON.parse(result.content);
        assert.equal(receipt.exitCode, 0, JSON.stringify(receipt));
        assert.equal(receipt.output.trim(), "receipt-" + i);
        received++;
      }
      emit({ type: "text-delta", text: "verified" });
      emit({ type: "finish", finishReason: "stop" });
    }
    return { providerId: "benchmark" };
  };
  const run = async limit => {
    engineSettings.update({ execution: { maxNodesPerTask: limit } });
    const taskId = randomUUID();
    daemonDb.createTask({ id: taskId, prompt: "bench", workspacePath: project, status: "running" });
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(() => controller.abort(), 15000);
    tasks.state.activeTasks.set(taskId, {
      controller, started: true, localWorkspace: true, externalOutput: true,
      attemptId: beginAttempt(taskId, 1), delegationOwner: namedAgentOwner()
    });
    peak = 0;
    try {
      const catalog = tasks.tools.hooks().getAllSystemTools({ primary: project, extra: [] }, taskId, signal);
      const start = performance.now();
      const text = await runProviderTask({ taskId, tools: { pty_execCommand: catalog["pty.execCommand"] },
        logicalModelId: "bench", system: "", prompt: "read", maxSteps: 2, abortSignal: signal,
        recordUsage: false, onText: () => {} });
      const elapsed = Math.round(performance.now() - start);
      assert.equal(text, "verified");
      const output = daemonDb.getTaskEvents({ taskId }).map(r => r.event).filter(e => e.type === "pty.stdout");
      const ids = new Set(output.map(e => e.sandboxId));
      assert.equal(ids.size, count);
      assert(!ids.has(undefined));
      for (const [i] of instructions.entries()) {
        const chunks = output.filter(e => e.toolCallId === "call-" + i);
        assert.equal(new Set(chunks.map(e => e.sandboxId)).size, 1);
        assert.equal(chunks.map(e => e.chunk).join("").trim(), "receipt-" + i);
      }
      const { active, waiting, approving } = runtime.snapshot();
      assert.deepEqual({ active, waiting, approving }, { active: 0, waiting: 0, approving: 0 });
      assert.equal(peak, limit);
      return elapsed;
    } finally {
      clearTimeout(deadline);
      controller.abort();
      await runtime.closeRound(signal);
      tasks.state.activeTasks.delete(taskId);
    }
  };
  try {
    await run(4);
    received = 0;
    const times = { 1: [], 4: [], 8: [] };
    for (let sample = 0; sample < samples; sample++) {
      for (const limit of [1, 4, 8]) times[limit].push(await run(limit));
    }
    const medianMs = Object.fromEntries(Object.entries(times).map(([key, values]) =>
      [key, [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]]));
    assert.equal(received, count * samples * Object.keys(times).length);
    const speedup = Number((medianMs[1] / medianMs[8]).toFixed(2));
    console.log(JSON.stringify({ backend: capabilities.backend, count, delayMs, received, times, medianMs, speedup }, null, 2));
  } finally { providerRegistry.generate = original; }
} finally {
  // Windows cannot remove a SQLite database while the connection holds it open.
  try { closeDatabase?.(); }
  finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
}
