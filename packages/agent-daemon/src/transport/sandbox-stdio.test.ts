import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { launch, permissionModel, type Event, type Wire } from "../testing/stdio-daemon.js";

// Also exercise a compiled sidecar by providing its absolute path to the test process.
const sidecar = process.env.OCIRA_TEST_SIDECAR;

test.skipIf(process.platform !== "darwin")("desktop runs a streamed multi-tool step on distinct sandboxes and replays each stdout stream", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sandbox-stream-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sandbox-files-"));
  const model = "parallel-tools";
  const inputs: Wire[] = [];
  const { relay, connect } = permissionModel(model, async (last, wire) => {
    inputs.push(wire);
    if (last.role === "tool" || inputs.length > 1) return;
    return [
      { name: "pty_execCommand", arguments: JSON.stringify({ command: "sleep 0.3 && cat a.txt", readOnly: true }) },
      { name: "pty_execCommand", arguments: JSON.stringify({ command: "cat b.txt" }) },
      { name: "fs_readFile", arguments: JSON.stringify({ filePath: "c.txt" }) },
      { name: "fs_searchCode", arguments: JSON.stringify({ query: "^output-[ac]$", filePattern: "*.txt" }) }
    ];
  });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    execution: { maxNodesPerTask: 4 },
    sandbox: { mode: "workspace-write", networkMode: "off" },
    approval: { policy: "by-risk", allowedCommandPrefixes: ["sleep 0.3"] }
  }));
  for (const key of ["a", "b", "c"]) fs.writeFileSync(path.join(workspace, key + ".txt"), "output-" + key);
  const app = launch(home, "single", sidecar);
  try {
    await connect(app);
    const { taskId } = await app.rpc("task.start", { workspace, preferredModelId: model, strict: true,
      prompt: "用终端和文件工具并行检查三个文件的内容。" });
    const finished = await app.wait(taskId, "task.finished");
    expect(finished.status).toBe("completed");
    const results = inputs[1].messages.filter(m => m.role === "tool");
    expect(results.map(m => m.tool_call_id)).toEqual([
      "step-1pty_execCommand", "step-2pty_execCommand", "step-3fs_readFile", "step-4fs_searchCode"
    ]);
    expect(results.map(m => JSON.parse(m.content))).toMatchObject([
      { exitCode: 0, output: "output-a" }, { exitCode: 0, output: "output-b" }, { content: "output-c" },
      { matches: "a.txt:1:output-a\nc.txt:1:output-c" }
    ]);
    const { events } = await app.rpc("task.events", { taskId });
    const output = events.map((row: { event: Event }) => row.event)
      .filter((e: Event) => e.type === "pty.stdout") as { sandboxId?: string; toolCallId?: string; chunk: string }[];
    expect(output).toEqual([
      expect.objectContaining({ sandboxId: expect.any(String), toolCallId: "step-2pty_execCommand", chunk: "output-b" }),
      expect.objectContaining({ sandboxId: expect.any(String), toolCallId: "step-1pty_execCommand", chunk: "output-a" })
    ]);
    expect(output[0].sandboxId).not.toBe(output[1].sandboxId);
    const { sandboxPool } = await app.rpc("system.diagnostics", {});
    expect(sandboxPool).toMatchObject({ perTask: 4, active: 0, waiting: 0, approving: 0 });
    expect(sandboxPool.peak).toBeGreaterThanOrEqual(2);
    expect(sandboxPool.peak).toBeLessThanOrEqual(4);
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    for (const dir of [home, workspace]) fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(process.platform !== "darwin")("resizing and cancelling a busy project preserves another project's approval and results", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sandbox-stop-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sandbox-input-"));
  const peer = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-sandbox-peer-"));
  const model = "cancel-tools";
  let first = true;
  const receipts: unknown[] = [];
  const { relay, connect } = permissionModel(model, async (last, wire) => {
    if (last.role === "tool") {
      // Issue the write after the peer's reads have settled. A write to a
      // different file can otherwise reach approval while a read is still live.
      if (!receipts.length) {
        receipts.push(...wire.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content)));
        return { name: "fs_writeFile", arguments: JSON.stringify({ filePath: "report.md", newContent: "only-peer", reason: "test" }) };
      }
      receipts.push(JSON.parse(last.content));
      return;
    }
    if (first) {
      first = false;
      return Array.from({ length: 4 }, () => ({
        name: "pty_execCommand", arguments: JSON.stringify({ command: "cat marker.txt && sleep 30", readOnly: true })
      }));
    }
    return [
      { name: "pty_execCommand", arguments: JSON.stringify({ command: "cat marker.txt", readOnly: true }) },
      { name: "fs_readFile", arguments: JSON.stringify({ filePath: "marker.txt" }) }
    ];
  });
  fs.writeFileSync(path.join(workspace, "marker.txt"), "started");
  fs.writeFileSync(path.join(peer, "marker.txt"), "peer");
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({
    execution: { maxConcurrentTasks: 3, maxNodesPerTask: 2 },
    sandbox: { mode: "workspace-write", networkMode: "off" },
    approval: { policy: "by-risk", allowedCommandPrefixes: ["sleep 30"] }
  }));
  const app = launch(home, "single", sidecar);
  const pool = async () => (await app.rpc("system.diagnostics", {})).sandboxPool;
  try {
    await connect(app);
    const { taskId } = await app.rpc("task.start", { workspace, preferredModelId: model, strict: true,
      prompt: "用终端并行读取项目中的 marker.txt。" });
    await app.wait(taskId, "pty.stdout");
    expect(await pool()).toMatchObject({ active: 2, waiting: 2, peak: 2 });
    const second = await app.rpc("task.start", { workspace: peer, preferredModelId: model, strict: true,
      prompt: "用终端和文件工具读取 marker.txt，写入 report.md。" });
    const approval = await app.wait(second.taskId, "approval.required", "fs.writeFile");
    expect(await pool()).toMatchObject({ active: 2, waiting: 2, approving: 1 });
    await app.rpc("settings.update", { patch: { execution: { maxNodesPerTask: 3 } } });
    expect(await pool()).toMatchObject({ perTask: 3, active: 3, waiting: 1, approving: 1 });
    await app.rpc("settings.update", { patch: { execution: { maxNodesPerTask: 1 } } });
    expect(await pool()).toMatchObject({ perTask: 1, active: 3, waiting: 1, approving: 1 });
    expect(await app.rpc("task.cancel", { taskId })).toMatchObject({ cancelled: true });
    expect(await app.wait(taskId, "task.finished")).toMatchObject({ status: "cancelled" });
    expect(await pool()).toMatchObject({ active: 0, waiting: 0, approving: 1 });
    const { events } = await app.rpc("task.events", { taskId });
    const approvals = events.filter(({ event }: { event: Event }) => event.type === "approval.resolved");
    expect(approvals).toHaveLength(3);
    expect(fs.existsSync(path.join(peer, "report.md"))).toBe(false);
    await app.rpc("approval.resolve", { approvalId: approval.approvalId, approved: true });
    expect(await app.wait(second.taskId, "task.finished")).toMatchObject({ status: "completed" });
    expect(receipts).toMatchObject([{ exitCode: 0, output: "peer" }, { content: "peer" }, { status: "applied" }]);
    expect(fs.readFileSync(path.join(peer, "report.md"), "utf8")).toBe("only-peer");
    expect(fs.existsSync(path.join(workspace, "report.md"))).toBe(false);
    expect(await pool()).toMatchObject({ active: 0, waiting: 0, approving: 0 });
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    for (const dir of [home, workspace, peer]) fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
