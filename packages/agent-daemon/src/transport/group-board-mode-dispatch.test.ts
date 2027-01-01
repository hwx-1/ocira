import { execFileSync, spawn } from "node:child_process";
import { windowsTestHome, nodeCliFixture } from "../testing/windows-environment.js";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// 回归：group.send 的 board 模式不能替 worker 预先落一条 claimed 任务板记录。
// 否则 group.claimTask 会命中「你已经认领了任务」，worker 永远认领不到本来那条 open 任务，
// 任务板上还会多出一张自造卡片。
test("board 模式派活不新增任务板行，worker 仍能认领已有的 open 条目", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-board-mode-"));
  const db = path.join(home, "test.db");
  const project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "# demo\n");
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project, env: gitEnv });
  execFileSync("git", ["add", "-A"], { cwd: project, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: project, env: gitEnv });

  const binPath = path.join(home, "codex");
  fs.writeFileSync(binPath, `#!/usr/bin/env node
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex_board_mode" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fixture" } }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`, { mode: 0o700 });

  // 假模型：先出结构化计划，再按工具轮次依次调用 group.claimTask / group.completeTask。
  const relay = createServer(async (req, res) => {
    if (req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString());
      if (!request.stream) {
        const plan = { goalSummary: "认领任务", nodes: [{ id: "step_1", title: "认领任务",
          instruction: "认领任务板上的待认领任务并报告", expertId: "general-assistant",
          dependsOn: [], isVerificationStep: false }] };
        const name = request.tools?.[0]?.function?.name;
        const message = name ? { role: "assistant", content: null,
          tool_calls: [{ id: "planCall", type: "function", function: { name, arguments: JSON.stringify(plan) } }] }
          : { role: "assistant", content: JSON.stringify(plan) };
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "plan", object: "chat.completion", created: 1, model: "fixture",
          choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const emit = (delta: object, finish_reason: string | null) => {
        res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1,
          model: "fixture", choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
      };
      emit({ role: "assistant" }, null);
      const toolStep = request.messages.filter((m: { role: string }) => m.role === "tool").length;
      const call = [
        { name: "group_claimTask", arguments: "{}" },
        { name: "group_completeTask", arguments: JSON.stringify({ output: "已认领并完成" }) }
      ][toolStep];
      if (call) {
        emit({ tool_calls: [{ id: "call" + toolStep, index: 0, type: "function", function: call }] }, null);
        emit({}, "tool_calls");
      } else {
        emit({ content: "已在任务板上认领并完成任务。" }, null);
        emit({}, "stop");
      }
      res.end("data: [DONE]\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "test", display_name: "Cloud", capabilities: ["fast"],
      pricing: { input_per_1k: 1, output_per_1k: 1 } }] }));
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("test relay unavailable");

  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...windowsTestHome(home),
      ...nodeCliFixture(binPath),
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
  async function waitForMessage(groupId: string, predicate: (message: any) => boolean, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { messages } = await rpc("group.messages", { groupId });
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return undefined;
  }

  try {
    const api = "board-mode-fixture";
    const expertId = (await rpc("experts.list"))[0].id;
    await rpc("models.createLogicalModel", { id: api, displayName: "Fixture",
      capabilities: ["tool_use", "coding"] });
    await rpc("models.addEndpoint", { logicalModelId: api, providerType: "openai-compatible",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, actualModelName: api, apiKey: "fixture-key" });
    const bot = await rpc("bot.create", { name: "Gamma", expertId, preferredModelId: api,
      approvalMode: "policy" });
    const group = await rpc("group.create", { name: "板模式", projectPath: project,
      memberIds: [bot.id] });
    const original = (await rpc("group.board.create", { groupId: group.id,
      title: "补齐鉴权单测", instruction: "为鉴权中间件补单测并给出验证结果" })).tasks[0];
    expect(original.status).toBe("open");

    const dispatch = await rpc("group.send", { groupId: group.id,
      content: "@all 认领任务板上的待认领任务", mode: "board" });
    expect(dispatch.mode).toBe("board");
    expect(dispatch.dispatches?.[0]?.taskId, JSON.stringify(dispatch) + log.slice(-400)).toBeTruthy();

    // 关键断言：board 模式不落板，任务板仍只有用户发布的那一条，没有自造的 claimed 卡片。
    expect((await rpc("group.board.list", { groupId: group.id })).map((t: any) => t.id))
      .toEqual([original.id]);

    const receipt = await waitForMessage(group.id, (m) => m.kind === "result", 25_000);
    expect(receipt?.meta?.status, JSON.stringify(receipt) + log.slice(-500)).toBe("completed");

    const board = await rpc("group.board.list", { groupId: group.id });
    expect(board).toHaveLength(1);
    expect(board[0]).toMatchObject({ id: original.id, title: "补齐鉴权单测",
      status: "completed", claimedByBotId: bot.id, output: "已认领并完成" });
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
