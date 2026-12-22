import { execFileSync, spawn } from "node:child_process";
import { windowsTestHome, nodeCliFixture } from "../testing/windows-environment.js";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, test } from "vitest";

// 任务板自动认领闭环（真实 daemon + 假 CLI 模型）：发布任务 → 自动派发空闲 Bot → 结算后接续 → 无人认领则停止。
// 认领动作本身由模型调用 group.claimTask 完成，这里覆盖的是「没有派发者」这一环：系统必须自己把任务派出去。
test("群任务板发布任务后自动派发空闲 Bot，结算后接续，连续无人认领则停止", async () => {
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
  let release!: () => void;
  const finalizeLead = new Promise<void>(resolve => { release = resolve; });
  const relay = createServer(async (req, res) => {
    if (req.url === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const request = JSON.parse(Buffer.concat(chunks).toString());
      bodies.push(request);
      if (!request.stream) {
        const plan = { goalSummary: "核对交接", nodes: [{ id: "step_1", title: "核对交接",
          instruction: "核对已有的公开约定并简要报告", expertId: "general-assistant", dependsOn: [], isVerificationStep: false }] };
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
        const choices = [{ index: 0, delta, finish_reason }];
        res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "fixture", choices }) + "\n\n");
      };
      emit({ role: "assistant" }, null);
      const sequence = /SEQUENCE_(Lead|Client|Server)/.exec(JSON.stringify(request.messages))?.[1];
      const toolStep = request.messages.filter((m: {role: string}) => m.role === "tool").length;
      if (sequence === "Lead" && toolStep === 2) await finalizeLead;
      const call = [
        { name: "group_claimTask", arguments: "{}" },
        { name: "group_completeTask", arguments: JSON.stringify({ output: sequence ? "DELIVERY_" + sequence : "已核对交接约定" }) }
      ][sequence ? toolStep : bodies.length - 1];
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
    await rpc("bot.files.save", { botId: bot.id, file: "SOUL.md", content: "BOARD_ROLE_MARK" });
    await rpc("bot.skills.save", { botId: bot.id, skillId: "fixture", content: "BOARD_SKILL_MARK" });
    await rpc("group.board.create", { groupId, title: "核对公开约定", instruction: "核对本群约定并报告" });
    const receipt = await waitForMessage(groupId, m => m.kind === "result", 15_000);
    expect(receipt?.meta?.status, JSON.stringify(receipt) + log.slice(-400)).toBe("completed");
    expect(bodies[0].messages.map(m => m.content).join("")).toContain("任务板约定 v37");
    expect(JSON.stringify(bodies[0].messages).match(/BOARD_ROLE_MARK/g)).toHaveLength(1);
    expect(JSON.stringify(bodies[0].messages).match(/BOARD_SKILL_MARK/g)).toHaveLength(1);
    expect(bodies[0].tools.map(t => t.function.name)).toContain("group_readSource");
    expect(bodies[1].messages.filter(m => m.role === "tool").map(m => m.content).join("")).toContain("任务板约定 v37");
    expect(await rpc("group.board.list", { groupId })).toMatchObject([{ status: "completed", output: "已核对交接约定" }]);
    expect(await rpc("group.handoff.read", { groupId })).toMatchObject({ revision: 1,
      receipts: [{ taskId: receipt.taskId, messageId: receipt.id, botId: bot.id, status: "completed" }] });

    // Reproduce a fresh @all dispatch through the real RPC -> planner -> provider.
    // Three separate roles. One requires a structured plan, two are local plans.
    const restricted = "dispatch-compact";
    await rpc("models.createLogicalModel", { id: restricted, displayName: "Small", contextWindow: 16384,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: restricted, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + address.port + "/v1", actualModelName: restricted, apiKey: "fixture-key" });
    const members = [];
    for (const name of ["Product", "Client", "Server"]) {
      const member = await rpc("bot.create", { name, ...(name === "Product" ? {} : { expertId }),
        preferredModelId: restricted, approvalMode: "policy" });
      members.push(member.id);
      await rpc("bot.files.save", { botId: member.id, file: "SOUL.md", content: "ROLE_" + name });
      await rpc("bot.files.save", { botId: member.id, file: "MEMORY.md", content: "PRIVATE_" + name });
      await rpc("bot.skills.save", { botId: member.id, skillId: "large", content: "OMIT_LARGE_" + "冗长".repeat(7000) });
      await rpc("bot.skills.save", { botId: member.id, skillId: "small", content: "CHECK_" + name });
    }
    const batch = await rpc("group.create", { name: "先做方案", projectPath: project, memberIds: members });
    const start = bodies.length;
    const dispatch = await rpc("group.send", { groupId: batch.id, content: "@all 请核对方案 FIRST_TURN_V8", mode: "task" });
    expect(dispatch.dispatches).toHaveLength(3);
    const logs = new Database(db, { readonly: true });
    try {
      const roundOwner = logs.prepare("SELECT json_extract(execution, '$.desktopOwner') FROM task_rounds WHERE task_id=? AND round=1").pluck();
      expect(roundOwner.get(first.meta.dispatches[0].taskId)).toBeNull();
      expect(roundOwner.get(receipt.taskId)).toBeNull();
      for (const item of dispatch.dispatches) {
        expect(roundOwner.get(item.taskId)).toBe("desktop");
        const result = await waitForMessage(batch.id, m => m.kind === "result" && m.taskId === item.taskId, 15_000);
        expect(result?.meta?.status, JSON.stringify(result) + log.slice(-500)).toBe("completed");
        const execution = logs.prepare("SELECT execution FROM task_rounds WHERE task_id=?").pluck().get(item.taskId);
        const nodes = logs.prepare("SELECT input_payload FROM dag_nodes WHERE task_id=?").pluck().all(item.taskId);
        expect(JSON.stringify([execution, nodes])).not.toMatch(/ROLE_|CHECK_|PRIVATE_|OMIT_LARGE_|工作区概览/);
      }
    } finally { logs.close(); }
    const turns = bodies.slice(start);
    expect(turns).toHaveLength(4);
    for (const turn of turns) {
      const system = turn.messages.filter(m => m.role === "system").map(m => m.content).join("");
      const input = turn.messages.filter(m => m.role === "user").map(m => m.content).join("");
      const roles = system.match(/ROLE_(Product|Client|Server)/g);
      expect(roles).toHaveLength(1);
      expect(system.match(/CHECK_(Product|Client|Server)/g)).toEqual([roles![0].replace("ROLE_", "CHECK_")]);
      expect(input.match(/FIRST_TURN_V8/g)).toHaveLength(1);
      expect(input).not.toMatch(/ROLE_|CHECK_|工作区概览/);
      expect(system).not.toMatch(/PRIVATE_|OMIT_LARGE_|FIRST_TURN_V8/);
      expect((turn.tools ?? []).map(t => t.function.name)).not.toContain("group_claimTask");
    }
    expect(turns.filter(t => JSON.stringify(t.messages).includes("ROLE_Product"))).toHaveLength(2);

    // Observable host gate, not a timing assertion: hold the upstream after the
    // model's completion tool, release only once early/manual dispatch is denied.
    const team: string[] = [];
    for (const name of ["Client", "Server", "Lead"]) {
      const member = await rpc("bot.create", { name, expertId, preferredModelId: api, approvalMode: "policy" });
      team.push(member.id);
      await rpc("bot.files.save", { botId: member.id, file: "SOUL.md", content: "SEQUENCE_" + name });
    }
    const staged = (await rpc("group.create", { name: "工作流", projectPath: project, memberIds: team })).id;
    const firstStep = (await rpc("group.board.create", { groupId: staged, title: "产品方案",
      instruction: "给出方案", assigneeBotId: team[2] })).tasks[0];
    const downstream = team.slice(0, 2).map((assigneeBotId, i) => ({
      title: ["前端", "后端"][i], instruction: "遵守产品方案", assigneeBotId, prerequisiteId: firstStep.id
    }));
    await expect(rpc("group.board.create", { groupId: staged, tasks: [
      downstream[0], { ...downstream[1], prerequisiteId: tasks[0].id }
    ] })).rejects.toThrow("本群");
    expect(await rpc("group.board.list", { groupId: staged })).toHaveLength(1);
    const pending = (await rpc("group.board.create", { groupId: staged, tasks: downstream })).tasks;
    expect(pending.map((t: any) => t.status)).toEqual(["waiting_dependency", "waiting_dependency"]);
    const submitted = await waitForMessage(staged, m => m.meta?.boardAction === "submitted", 15_000);
    expect(submitted?.botId, log).toBe(team[2]);
    expect(await rpc("group.board.list", { groupId: staged })).toMatchObject([
      { status: "submitted" }, { status: "waiting_dependency", taskId: null }, { status: "waiting_dependency", taskId: null }
    ]);
    await expect(rpc("group.send", { groupId: staged, content: "@all 现在认领", mode: "board" })).rejects.toThrow("前置任务");
    expect((await rpc("worker.list", { groupId: staged, includeReleased: true }))).toHaveLength(1);
    release();
    for (const item of pending) {
      const finished = await waitForMessage(staged, m => m.meta?.boardTaskId === item.id && m.meta.boardAction === "completed", 15_000);
      expect(finished?.botId, log).toBe(item.assigneeBotId);
    }
    const fromLead = bodies.filter(request => request.messages.some(message =>
      message.role === "tool" && message.content.includes("DELIVERY_Lead") && message.content.includes("prerequisite")));
    for (const name of ["Client", "Server"]) {
      expect(fromLead.some(request => JSON.stringify(request.messages).includes("SEQUENCE_" + name))).toBe(true);
    }
  } finally {
    release();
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
