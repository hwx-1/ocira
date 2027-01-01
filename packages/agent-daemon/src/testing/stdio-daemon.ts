import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { windowsTestHome } from "./windows-environment.js";

export type Wire = { model: string; stream?: boolean; tools?: { function: { name: string } }[];
  response_format?: unknown; messages: { role: string; content: string; tool_call_id?: string }[] };
export type Event = { type: string; taskId?: string; status?: string; actionType?: string; approvalId?: string; input?: unknown; canResumeWithFullAccess?: boolean };

export function launch(home: string, mode = "auto", sidecar?: string, timeoutMs = 25_000, tmpdir?: string) {
  const engine = spawn(sidecar ?? process.execPath, sidecar ? [] : ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...windowsTestHome(home), PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      ...(tmpdir && { TMPDIR: tmpdir, TEMP: tmpdir, TMP: tmpdir }),
      MYAGENT_HOME: home, HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0",
      SANDBOX_MODE: "workspace-write", MYAGENT_TRANSPORT: "stdio", MYAGENT_ORCHESTRATOR_MODE: mode,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull
    }
  });
  const closed = once(engine, "close");
  let stderr = "", id = 0;
  engine.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(timeoutMs) })[Symbol.asyncIterator]();
  const events: Event[] = [];
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error("stdio closed: " + stderr);
    const msg = JSON.parse(line.value);
    if (msg.method === "daemon.event") events.push(msg.params);
    return msg;
  }
  async function rpc(method: string, params: object) {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    for (;;) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(method + ": " + msg.error.message);
      return msg.result;
    }
  }
  async function wait(taskId: string, type: string, action?: string, after = 0) {
    for (;;) {
      const event = events.slice(after).find(e => e.taskId === taskId && e.type === type && (!action || e.actionType === action));
      if (event) return event;
      if (events.slice(after).some(e => e.taskId === taskId && e.type === "task.finished")) throw new Error(JSON.stringify(events.slice(-3)));
      await read();
    }
  }
  async function chat(input: object, method = "chat.send") {
    const from = events.length;
    const { sessionId, chatId } = await rpc(method, input);
    for (;;) {
      const done = events.slice(from).find(e => "chatId" in e && e.chatId === chatId &&
        (e.type === "chat.done" || e.type === "chat.error")) as { type: string; message?: string; gitOutcome?: string; timing?: {
          summaries: number; contextEstimatedTokens: number; contextWindow: number; compactionMs: number;
        } } | undefined;
      if (done) {
        if (done.type === "chat.error") throw new Error(done.message);
        if (!done.timing) throw new Error("missing local metrics");
        return { sessionId: String(sessionId), timing: done.timing, gitOutcome: done.gitOutcome };
      }
      await read();
    }
  }
  return { rpc, wait, chat, cursor: () => events.length, stop: async () => { engine.kill("SIGKILL"); await closed; } };
}

// Script only the model. The daemon runs the actual permission store, DAG, tools and SQLite audit.
type Instruction = { name: string; arguments: string };
export function permissionModel(model: string, respond: (last: Wire["messages"][number], wire: Wire) =>
  Promise<Instruction | Instruction[] | undefined>, reply = () => "已核对配置。") {
  let step = 0;
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const wire = JSON.parse(Buffer.concat(parts).toString()) as Wire;
    const last = wire.messages.at(-1)!;
    const call = await respond(last, wire);
    const calls = Array.isArray(call) ? call : call ? [call] : [];
    const delta = calls.length ? { tool_calls: calls.map((operation, index) => ({
      id: "step-" + ++step + operation.name, index, type: "function", function: operation
    })) } : { content: reply() };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [content, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, calls.length ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: content, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  const connect = async (app: ReturnType<typeof launch>) => {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    await app.rpc("models.createLogicalModel", { id: model, displayName: model, capabilities: ["tool_use", "coding"] });
    const snapshot = await app.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl, actualModelName: model, apiKey: "fixture" });
    return snapshot.taskModels.find((m: { logicalModelId: string }) => m.logicalModelId === model).id as string;
  };
  return { relay, connect };
}
