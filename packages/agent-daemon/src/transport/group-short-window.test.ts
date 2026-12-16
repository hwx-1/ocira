import { execFileSync, spawn } from "node:child_process";
import { windowsTestHome } from "../testing/windows-environment.js";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// Real stdio -> group.send task -> model SSE -> large tool receipt -> public result.
test("群派活首轮大文件返回后仍继续，保留原任务和协作约定", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-board-auto-"));
  const db = path.join(home, "test.db");
  const project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), Array.from({length: 390}, (_, i) => `fixture-line-${i} ` + "abc ".repeat(13)).join("\n"));
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project, env: gitEnv });
  execFileSync("git", ["add", "-A"], { cwd: project, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: project, env: gitEnv });

  const bodies: {messages: {role: string; content: string}[]; tools: {function: {name: string}}[]}[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta: object, finish_reason: string | null) => {
        const choices = [{ index: 0, delta, finish_reason }];
        res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "fixture", choices }) + "\n\n");
      };
      emit({ role: "assistant" }, null);
      const call = bodies.length === 1
        ? { name: "fs_readFile", arguments: '{"filePath":"README.md"}' }
        : undefined;
      if (call) {
        emit({ tool_calls: [{ id: "call" + bodies.length, index: 0, type: "function", function: call }] }, null);
        emit({}, "tool_calls");
      } else {
        emit({ content: "已核对公开约定，完成。" }, null);
        emit({}, "stop");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "test", display_name: "Cloud", capabilities: ["fast"], pricing: { input_per_1k: 1, output_per_1k: 1 } }] }));
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("test relay unavailable");

  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...windowsTestHome(home),
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: home, MYAGENT_HOME: home, DAEMON_DB_PATH: db, MYAGENT_TRANSPORT: "stdio",
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let log = "";
  engine.stderr.on("data", (chunk) => { log = (log + chunk).slice(-2000); });
  const lines = createInterface({ input: engine.stdout })[Symbol.asyncIterator]();
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(log);
    return JSON.parse(line.value);
  }
  let id = 0;
  async function rpc(method: string, params: object = {}): Promise<any> {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    while (true) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  /** 轮询群消息，直到出现满足条件的消息（或超时） */
  async function waitForMessage(groupId: string, predicate: (message: any) => boolean, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { messages } = await rpc("group.messages", { groupId });
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return undefined;
  }

  try {
    const api = "short-window-fixture";
    await rpc("models.createLogicalModel", { id: api, displayName: "Short fixture", contextWindow: 8192,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: api, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + address.port + "/v1", actualModelName: api, apiKey: "fixture-key" });
    const experts = await rpc("experts.list");
    const expert = experts.find((e: any) => e.allowedTools?.includes("fs.readFile")) ?? experts[0];
    const bot = await rpc("bot.create", { name: "Gamma", expertId: expert.id, preferredModelId: api, approvalMode: "policy" });
    await rpc("bot.files.save", { botId: bot.id, file: "SOUL.md", content: "# Fixture role sentinel:" + " focus".repeat(50) });
    const { id: groupId } = await rpc("group.create", { name: "群交接", projectPath: project, memberIds: [bot.id] });
    await rpc("group.handoff.edit", { groupId, action: "save", confirmed: true, revision: 0,
      entry: { kind: "contract", text: "派活确认约定 V37", sourceMessageId: null } });
    const instruction = "@all 读取 README 并给出结论";
    await rpc("group.send", { groupId, mode: "task", content: instruction });
    const receipt = await waitForMessage(groupId, m => m.kind === "result", 15_000);
    expect(receipt?.meta?.status, JSON.stringify(receipt) + log.slice(-500)).toBe("completed");
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      const prompt = JSON.stringify(body.messages);
      expect(prompt).toContain("派活确认约定 V37");
      expect(prompt).toContain(instruction);
      expect(prompt.match(/Fixture role sentinel:/g)).toHaveLength(1);
    }
    const tool = bodies[1].messages.find(m => m.role === "tool");
    expect(tool).toBeDefined();
    expect(tool?.content).toContain("README.md");
    expect(tool?.content).toContain("fixture-line-0");
    expect(tool?.content.length).toBeLessThan(18_000);
  } finally {
    if (engine.exitCode === null && engine.signalCode === null) {
      const exit = once(engine, "exit");
      engine.stdin.end();
      await exit;
    }
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 90_000);
