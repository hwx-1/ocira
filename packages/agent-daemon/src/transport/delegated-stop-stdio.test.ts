import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { DelegatedTaskDetail } from "@myagent/protocol-sdk";
import { windowsTestHome } from "../testing/windows-environment.js";

type Event = {
  type: string; taskId: string; boardTaskId: string; attemptId: string; status: string;
  title?: string; approvalId?: string; payload?: { filePath?: string }; approved?: boolean;
};

// Only the model is synthetic. Exercise the real desktop transport, approval queue,
// task DAG, tool execution, SQLite projection and two simultaneous writer claims.
it.each([4096, 32768])("stops only the live child over stdio; its pending write cannot be approved and its sibling finishes (window %i)", async (contextWindow) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-child-stop-"));
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  const calls = new Map<string, number>();
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const { model, messages } = JSON.parse(Buffer.concat(parts).toString());
    const role = JSON.stringify(messages).match(/【认领任务】fixture-([AB])/)?.[1] ?? "root";
    const step = (calls.get(role) ?? 0) + 1;
    calls.set(role, step);
    const call = (name: string, params: object, index: number) => ({
      id: [role, step, index].join("_"), index, type: "function", function: { name, arguments: JSON.stringify(params) }
    });
    const actions = role === "root"
      ? step === 1 ? ["A", "B"].map((key, i) => call("agent_create", {
          name: "writer-" + key, role: "worker", systemPrompt: "按分配写入一份文件", capabilities: ["code"]
        }, i))
        : step === 2 ? ["A", "B"].map((key, i) => call("agent_publishTask", {
          title: "fixture-" + key, instruction: "请写入 " + key + ".txt", writePaths: [key + ".txt"]
        }, i)) : []
      : step === 1 ? [call("fs_writeFile", {
          filePath: role + ".txt", newContent: "applied-" + role, reason: "验证子任务审批"
        }, 0)] : [];
    const delta = actions.length ? { tool_calls: actions } : { content: "已核对本轮子任务的执行记录。" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [content, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, actions.length ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: content, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["pipe", "pipe", "pipe"],
    env: { ...windowsTestHome(home), PATH: process.env.PATH, MYAGENT_HOME: home, HOME: home,
      DAEMON_DB_PATH: path.join(home, "test.db"), EXPERTS_DIR: path.join(home, "experts"),
      MYAGENT_ORCHESTRATOR_MODE: "auto", MYAGENT_TRANSPORT: "stdio", MAX_NODES_PER_TASK: "2",
      TASK_QUEUE_AUTO: "0", GROUP_BOARD_AUTO: "0", BOT_WEBHOOK_ENABLED: "0", SANDBOX_MODE: "workspace-write" }
  });
  const closed = once(child, "close");
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(25_000) })[Symbol.asyncIterator]();
  const events: Event[] = [];
  let id = 0;
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error("stdio closed: " + JSON.stringify([Array.from(calls), events.slice(-3)]));
    const msg = JSON.parse(line.value);
    if (msg.method === "daemon.event") events.push(msg.params);
    return msg;
  }
  async function rpc<T>(method: string, params: object): Promise<T> {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    for (;;) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(method + ": " + msg.error.message);
      return msg.result;
    }
  }
  try {
    await rpc("settings.update", { patch: { approval: { policy: "always" } } });
    const model = "delegation-test";
    await rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl, actualModelName: model, apiKey: "fixture" });
    const { taskId } = await rpc<{ taskId: string }>("task.start", {
      workspace, isolation: "local", preferredModelId: model, strict: true,
      prompt: "请并行分工，派发给两个子智能体，分别写入 A.txt 和 B.txt。"
    });
    async function wait(type: string, match: (event: Event) => boolean = () => true) {
      for (;;) {
        const found = events.find(e => e.taskId === taskId && e.type === type && match(e));
        if (found) return found;
        if (events.some(e => e.taskId === taskId && e.type === "task.finished")) {
          const results = events.filter(e => e.taskId === taskId && e.type === "ephemeral.task_finished");
          throw new Error("missing " + type + ": " + JSON.stringify(results));
        }
        await read();
      }
    }
    const a = await wait("ephemeral.task_published", e => e.title === "fixture-A");
    const b = await wait("ephemeral.task_published", e => e.title === "fixture-B");
    const approvalA = await wait("approval.required", e => e.payload?.filePath === "A.txt");
    const approvalB = await wait("approval.required", e => e.payload?.filePath === "B.txt");
    const detail = (e: Event) => rpc<DelegatedTaskDetail>("task.delegation.read", { taskId, boardTaskId: e.boardTaskId });
    const target = { taskId, boardTaskId: a.boardTaskId, attemptId: a.attemptId };
    expect(await detail(a)).toMatchObject({ ...target, status: "running", canStop: true });
    for (const wrong of [{ taskId: "foreign" }, { attemptId: "stale" }, { boardTaskId: "bt_missing" }]) {
      expect(await rpc("task.delegation.stop", { ...target, ...wrong })).toEqual({ status: "not_active" });
    }
    expect(await detail(a)).toMatchObject({ status: "running", canStop: true });
    expect(await rpc("task.delegation.stop", target)).toEqual({ status: "requested" });
    expect((await wait("approval.resolved", e => e.approvalId === approvalA.approvalId)).approved).toBe(false);
    expect(await rpc("approval.resolve", { approvalId: approvalA.approvalId, approved: true })).toEqual({ resolved: false });
    expect((await wait("ephemeral.task_finished", e => e.boardTaskId === a.boardTaskId)).status).toBe("cancelled");
    expect(await rpc("task.delegation.stop", target)).toEqual({ status: "not_active" });
    expect(await detail(b)).toMatchObject({ status: "running", canStop: true });
    expect(await rpc("approval.resolve", { approvalId: approvalB.approvalId, approved: true })).toEqual({ resolved: true });
    expect((await wait("ephemeral.task_finished", e => e.boardTaskId === b.boardTaskId)).status).toBe("completed");
    expect((await wait("task.finished")).status).toBe("failed");
    const ended = await detail(a);
    expect(ended).toMatchObject({ status: "cancelled", canStop: false });
    expect(ended.events.map(e => e.kind).slice(-2)).toEqual(["stop_requested", "finished"]);
    expect(ended.events.filter(e => e.kind === "finished")).toHaveLength(1);
    expect(fs.existsSync(path.join(workspace, "A.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "B.txt"), "utf8")).toBe("applied-B");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    relay.close();
    relay.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 35_000);
