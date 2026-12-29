import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { COMPUTER_TOOL_NAMES } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";

type Wire = { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] };

// Real desktop transport + AI SDK. Only enumerate a synthetic allowlist;
// no window is activated, captured or sent an input event.
test.skipIf(process.platform !== "darwin")("local chat and task respect the same computer access preset over stdio", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-computer-stdio-"));
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const model = "computer-fixture";
  const bundleId = "com.example.TestFixture";
  const calls: Wire[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    let body = "";
    for await (const chunk of req) body += chunk;
    const wire: Wire = JSON.parse(body);
    calls.push(wire);
    const list = wire.messages.at(-1)?.role !== "tool" && wire.tools?.some(t => t.function.name === "computer_apps");
    const delta = list ? { tool_calls: [{ index: 0, id: "id1", type: "function", function: { name: "computer_apps", arguments: "{}" } }] }
      : { content: "应用授权检查已结束。" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, list ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { PATH: process.env.PATH, HOME: home, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0",
      SANDBOX_MODE: "workspace-write", MYAGENT_TRANSPORT: "stdio", MYAGENT_ORCHESTRATOR_MODE: "single" }
  });
  const closed = once(engine, "close");
  const events: Record<string, unknown>[] = [];
  let log = "", id = 0, approved = true;
  engine.stderr.on("data", data => log = (log + data).slice(-1000));
  const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(30_000) })[Symbol.asyncIterator]();
  function send(method: string, params: object) {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    return id;
  }
  async function read() {
    const line = await lines.next();
    if (line.done) throw Error(log + JSON.stringify(events.slice(-2)));
    const msg = JSON.parse(line.value);
    const ev = msg.params;
    if (msg.error || ev?.type === "chat.error") throw Error(JSON.stringify(msg));
    if (ev) events.push(ev);
    if (ev?.type === "computer.review" || ev?.type === "approval.required") {
      send(ev.type === "computer.review" ? "computer.resolve" : "approval.resolve", { approvalId: ev.approvalId, approved });
    }
    return msg;
  }
  async function rpc(method: string, params: object) {
    const request = send(method, params);
    for (;;) {
      const msg = await read();
      if (msg.id === request) return msg.result;
    }
  }
  try {
    await rpc("models.createLogicalModel", { id: model, displayName: model, capabilities: ["coding", "tool_use", "fast"], contextWindow: 65536 });
    const pool = await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (server.address() as { port: number }).port + "/v1", actualModelName: model, apiKey: "fixture" });
    const modelId = pool.taskModels.find((t: { logicalModelId: string }) => t.logicalModelId === model).id;
    const prompt = "用电脑操控查看授权应用列表";
    const chat = { messages: [{ role: "user", content: prompt }], preferredModelId: model };
    const task = { prompt, workspace: project, isolation: "local", modelChoice: { mode: "manual", modelId } };
    for (const [enabled, mode, policy, auto] of [
      [false, "full-access", "never", false],
      [true, "workspace-write", "never", false],
      [true, "full-access", "always", false],
      [true, "full-access", "local-auto", true],
      [true, "full-access", "never", true]
    ] as const) {
      await rpc("settings.update", { patch: { sandbox: { mode }, approval: { policy }, computerUse: { enabled, allowedApps: [bundleId] } } });
      for (const [method, params, done] of [["chat.send", chat, "chat.done"], ["task.start", task, "task.finished"]] as const) {
        calls.length = events.length = 0;
        approved = method === "task.start";
        await rpc(method, params);
        while (!events.some(e => e.type === done)) await read();
        const names = calls[0]?.tools?.map(t => t.function.name).filter(n => n.startsWith("computer_")) ?? [];
        expect(names.sort(), method + JSON.stringify(events.slice(-2))).toEqual(enabled ? COMPUTER_TOOL_NAMES.map(n => n.replace(".", "_")).sort() : []);
        const reviews = events.filter(e => e.type === "computer.review" || e.type === "approval.required");
        expect(reviews, method + " " + mode + " " + policy).toHaveLength(enabled && !auto ? 1 : 0);
        if (!enabled) continue;
        expect(calls[1].messages.at(-1)).toMatchObject({
          role: "tool", content: expect.stringContaining(auto || approved ? bundleId : "用户拒绝")
        });
        if (auto) {
          if (method === "task.start") {
            expect(events.filter(e => e.type === "computer.action").map(e => e.status)).toEqual(["running", "completed"]);
            expect(events).toContainEqual(expect.objectContaining({ type: "approval.resolved", auto: true, resolvedBy: "policy:local-auto" }));
          } else {
            expect(events.filter(e => e.type === "computer.progress").map(e => e.phase)).toEqual(["started", "completed"]);
          }
        } else if (approved) {
          expect(reviews[0]).toMatchObject({ actionType: "computer.apps", desktopOnly: true });
          expect(events.filter(e => e.type === "computer.action").map(e => e.status)).toEqual(["awaiting_approval", "running", "completed"]);
        } else {
          expect(events.some(e => e.type === "computer.review.closed")).toBe(true);
          expect(await rpc("computer.resolve", { approvalId: reviews[0].approvalId, approved: true })).toEqual({ resolved: false });
        }
      }
    }
  } finally {
    engine.stdin.end();
    await closed;
    server.closeAllConnections();
    server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 40_000);
