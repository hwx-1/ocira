import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// 任务板自动认领闭环（真实 daemon + 假 CLI 模型）：发布任务 → 自动派发空闲 Bot → 结算后接续 → 无人认领则停止。
// 认领动作本身由模型调用 group.claimTask 完成，这里覆盖的是「没有派发者」这一环：系统必须自己把任务派出去。
test.skipIf(process.platform === "win32")("群任务板发布任务后自动派发空闲 Bot，结算后接续，连续无人认领则停止", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-board-auto-"));
  const db = path.join(home, "test.db");
  const project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "# demo\n");
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.test" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project, env: gitEnv });
  execFileSync("git", ["add", "-A"], { cwd: project, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: project, env: gitEnv });

  // 假 codex CLI：只回一句最终消息，不会调用 group.claimTask（用来验证「派不出人/没人认领」的处理）
  const binPath = path.join(home, "codex");
  fs.writeFileSync(binPath, `#!/usr/bin/env node
const emit = data => console.log(JSON.stringify(data));
emit({ type: "thread.started", thread_id: "codex_board_auto" });
emit({ type: "item.completed", item: { type: "agent_message", text: "已查看任务板，本轮没有认领任务" } });
emit({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 3 } });
`, { mode: 0o700 });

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
      const call = [
        { name: "group_claimTask", arguments: "{}" },
        { name: "group_completeTask", arguments: JSON.stringify({ output: "已核对交接约定" }) }
      ][bodies.length - 1];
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
    const model = "gpt-6.3-astra";
    const logicalModelId = "local-codex-" + model;
    await rpc("local.importAgent", { kind: "codex", binPath, model });
    const expertId = (await rpc("experts.list"))[0].id;
    const botA = await rpc("bot.create", { name: "Alpha", expertId, preferredModelId: logicalModelId, approvalMode: "policy" });
    const botB = await rpc("bot.create", { name: "Beta", expertId, preferredModelId: logicalModelId, approvalMode: "policy" });
    const group = await rpc("group.create", {
      name: "任务板群", projectPath: project, memberIds: [botA.id, botB.id]
    });

    const { tasks } = await rpc("group.board.create", {
      groupId: group.id, title: "补齐鉴权单测", instruction: "为鉴权中间件补单测并给出验证结果"
    });
    expect(tasks).toHaveLength(1);

    // ① 发布后自动派发：1 条待认领任务 + 2 个空闲 Bot → 只派发 1 个 Bot（每个 Bot 认领一条，避免全员抢同一条）
    const first = await waitForMessage(group.id, (m) => m.meta?.boardAutoDispatch === true && !m.meta?.stopped, 20_000);
    expect(first, `发布任务后没有自动派发，daemon 日志：${log}`).toBeTruthy();
    expect(first.content).toContain("任务板自动派发");
    expect(first.meta.dispatches).toHaveLength(1);
    // 触发来源可能是发布事件，也可能是 daemon 启动扫描（测试里群建立得比启动扫描更早）
    expect(["board_task_published", "startup"]).toContain(first.meta.reason);

    // 假 CLI 很快跑完，worker 可能已释放，这里连已释放的一起查
    const workers = await rpc("worker.list", { groupId: group.id, includeReleased: true });
    expect(workers.some((w: any) => w.botId === first.meta.dispatches[0].botId && w.taskId === first.meta.dispatches[0].taskId)).toBe(true);

    // ② 任务结算后继续接续评估；连续 2 轮仍无人认领 → 停止自动派发并落群提示（避免空转烧模型）
    const stopped = await waitForMessage(group.id, (m) => m.meta?.boardAutoDispatch === true && m.meta?.stopped === true, 40_000);
    expect(stopped, `自动认领未按预期停止，daemon 日志：${log}`).toBeTruthy();
    expect(stopped.content).toContain("任务板自动认领已停止");

    const { messages } = await rpc("group.messages", { groupId: group.id });
    const dispatchRounds = messages.filter((m: any) => m.meta?.boardAutoDispatch === true && !m.meta?.stopped);
    expect(dispatchRounds).toHaveLength(2);
    expect(dispatchRounds.at(-1).meta.reason).toBe("board_task_settled");

    // 停止后不再重复派发：任务板条目保持待认领，等用户手动处理
    const board = await rpc("group.board.list", { groupId: group.id });
    expect(board).toMatchObject([{ title: "补齐鉴权单测", status: "open", claimedByBotId: null }]);

    // Tool-capable route: host-owned handoff flows through real dispatch, model & claim, then back into receipts.
    const api = "board-fixture";
    await rpc("models.createLogicalModel", { id: api, displayName: "Fixture", capabilities: ["tool_use", "coding"] });
    await rpc("models.addEndpoint", { logicalModelId: api, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + address.port + "/v1", actualModelName: api, apiKey: "fixture-key" });
    const bot = await rpc("bot.create", { name: "Gamma", expertId, preferredModelId: api, approvalMode: "policy" });
    const { id: groupId } = await rpc("group.create", { name: "群交接", projectPath: project, memberIds: [bot.id] });
    await rpc("group.handoff.edit", { groupId, action: "save", confirmed: true, revision: 0,
      entry: { kind: "contract", text: "任务板约定 v37", sourceMessageId: null } });
    await rpc("group.board.create", { groupId, title: "核对公开约定", instruction: "核对本群约定并报告" });
    const receipt = await waitForMessage(groupId, m => m.kind === "result", 15_000);
    expect(receipt?.meta?.status, JSON.stringify(receipt) + log.slice(-400)).toBe("completed");
    expect(bodies[0].messages.map(m => m.content).join("")).toContain("任务板约定 v37");
    expect(bodies[0].tools.map(t => t.function.name)).toContain("group_readSource");
    expect(bodies[1].messages.filter(m => m.role === "tool").map(m => m.content).join("")).toContain("任务板约定 v37");
    expect(await rpc("group.board.list", { groupId })).toMatchObject([{ status: "completed", output: "已核对交接约定" }]);
    expect(await rpc("group.handoff.read", { groupId })).toMatchObject({ revision: 1,
      receipts: [{ taskId: receipt.taskId, messageId: receipt.id, botId: bot.id, status: "completed" }] });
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
