import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { DelegatedTaskDetail } from "@myagent/protocol-sdk";
import { contextInputLimit, estimateContextTokens } from "../model-pool/context-compaction.js";
import { windowsTestHome } from "../testing/windows-environment.js";

type Event = { type: string; taskId: string; boardTaskId: string; attemptId: string; title?: string; status?: string };
type WireMessage = {
  role: string; content: string | null; tool_call_id?: string; tool_calls?: { id: string }[];
};
type Role = "A" | "B" | "root";
type WireTool = { function: { name: string; description?: string; parameters: { properties?: Record<string, { enum?: string[] }> } } };
type Wire = { model: string; messages: WireMessage[]; tools?: WireTool[]; stream?: boolean };

// Real task transport, model SDK, file-read tool and SQLite. Only the HTTP model
// response is simulated; the routes differ in their declared context windows.
it.each([4096, 8192, 32768])("delegates with an admitted schema and steers only the exact child (window %i)", async (contextWindow) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-child-steer-"));
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  const bulky = "WIDE_ONLY_MIDDLE";
  fs.writeFileSync(path.join(workspace, "big.txt"), "a".repeat(13000) + bulky + "b".repeat(13000));
  fs.writeFileSync(path.join(workspace, "small.txt"), "SIBLING_RECEIPT");
  const followUp = "fixture-steer-private-新指令-验收项";
  const requests: Record<Role, WireMessage[][]> = { A: [], B: [], root: [] };
  const toolSchemas: Record<Role, WireTool[][]> = { A: [], B: [], root: [] };
  const nonStreaming: Wire[] = [];
  const held = new Map<Role, () => void>();
  const call = (id: string, name: string, params: object, index = 0) =>
    ({ id, index, type: "function", function: { name, arguments: JSON.stringify(params) } });
  const emit = (res: ServerResponse, model: string, delta: object, reason: string | null) =>
    res.write("data: " + JSON.stringify({
      id: "s", model, created: 1, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }]
    }) + "\n\n");
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(parts).toString()) as Wire;
    if (!body.stream) {
      nonStreaming.push(body);
      res.setHeader("content-type", "application/json").end(JSON.stringify({
        id: "summary", object: "chat.completion", created: 1, model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content: "已完成有回执的静态核对。" }, finish_reason: "stop" }]
      }));
      return;
    }
    const role = (body.messages.find(m => m.role === "user" && m.content?.includes("【认领任务】"))
      ?.content?.match(/【认领任务】fixture-([AB])/)?.[1] ?? "root") as Role;
    requests[role].push(body.messages);
    toolSchemas[role].push(body.tools ?? []);
    const step = requests[role].length;
    const probeSelector = contextWindow === 4096 && role === "root";
    const delegateStep = step - (probeSelector ? 3 : 0);
    let actions: ReturnType<typeof call>[] = [];
    if (probeSelector && step === 1) {
      actions = [call("probe-write", "tools_select", { name: "fs_writeFile" }, 0),
        call("probe-terminal", "tools_select", { name: "pty_execCommand" }, 1)];
    } else if (probeSelector && step === 2) {
      actions = [call("select-roots", "tools_select", { name: "fs_listRoots" })];
    } else if (probeSelector && step === 3) {
      actions = [call("list-roots", "fs_listRoots", {})];
    } else if (role === "root" && delegateStep === 1) {
      actions = ["A", "B"].map((key, i) => call("create-" + key, "agent_create", {
        name: "reader-" + key, role: "worker", systemPrompt: "执行静态核对", capabilities: ["read"]
      }, i));
    } else if (role === "root" && delegateStep === 2) {
      actions = ["A", "B"].map((key, i) => call("publish-" + key, "agent_publishTask", {
        title: "fixture-" + key, instruction: "按原始要求静态核对：" + key + " ORIGINAL_" + key, writePaths: []
      }, i));
    } else if (role === "root" && delegateStep === 3) {
      actions = [call("wait-both", "agent_waitTasks", {})];
    } else if (role !== "root" && step === 1) {
      actions = [call("read-" + role, "fs_readFile", { filePath: role === "A" ? "big.txt" : "small.txt" })];
    }
    const finish = () => {
      held.delete(role);
      emit(res, body.model, actions.length ? { tool_calls: actions }
        : { content: role === "root"
          ? "并行结果已汇总。"
          : "已按本轮收到的要求完成静态核对，并保留实际读取记录。CHILD_RESULT_" + role }, null);
      emit(res, body.model, {}, actions.length ? "tool_calls" : "stop");
      res.end("data: [DONE]\n\n");
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    emit(res, body.model, { role: "assistant" }, null);
    if (role !== "root" && step === 1) held.set(role, finish);
    else finish();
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
  let stderr = "";
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  const lines = createInterface({ input: child.stdout, signal: AbortSignal.timeout(25_000) })[Symbol.asyncIterator]();
  const events: Event[] = [];
  let seq = 0;
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error("stdio closed: " + stderr);
    const msg = JSON.parse(line.value);
    if (msg.method === "daemon.event") events.push(msg.params);
    return msg;
  }
  async function rpc<T>(method: string, params: object): Promise<T> {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(method + ": " + msg.error.message);
      return msg.result;
    }
  }
  try {
    const model = "delegated-steer-fixture";
    await rpc("models.createLogicalModel", { id: model, displayName: model, contextWindow, capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl, actualModelName: model, apiKey: "fixture" });
    const { taskId } = await rpc<{ taskId: string }>("task.start", {
      workspace, isolation: "local", preferredModelId: model, strict: true,
      prompt: "请并行分工，派发给两个子智能体，只读检查。"
    });
    async function wait(type: string, match: (event: Event) => boolean = () => true) {
      for (;;) {
        const found = events.find(e => e.taskId === taskId && e.type === type && match(e));
        if (found) return found;
        if (events.some(e => e.taskId === taskId && e.type === "task.finished")) {
          throw new Error("missing " + type + ": " + JSON.stringify(events.slice(-5)));
        }
        await read();
      }
    }
    const a = await wait("ephemeral.task_published", e => e.title === "fixture-A");
    const b = await wait("ephemeral.task_published", e => e.title === "fixture-B");
    await expect.poll(() => held.size, { timeout: 8_000 }).toBe(2);
    const detail = (e: Event) => rpc<DelegatedTaskDetail>("task.delegation.read", { taskId, boardTaskId: e.boardTaskId });
    const target = { taskId, boardTaskId: a.boardTaskId, attemptId: a.attemptId, requestId: randomUUID(), text: followUp };
    const steer = (input: typeof target) => rpc("task.delegation.steer", input);
    expect(await detail(a)).toMatchObject({ status: "running", canSteer: true });
    for (const wrong of [{ taskId: "foreign" }, { attemptId: "stale" }, { boardTaskId: "bt_missing" }]) {
      expect(await steer({ ...target, ...wrong })).toMatchObject({ status: "not_active" });
    }
    expect(await steer(target)).toMatchObject({ status: "queued" });
    expect(await steer(target)).toMatchObject({ status: "duplicate" });
    expect((await detail(a)).events).toContainEqual(expect.objectContaining({ kind: "steer_queued", requestId: target.requestId }));
    expect((await detail(a)).events).not.toContainEqual(expect.objectContaining({ kind: "steer_delivered" }));
    expect(requests.A).toHaveLength(1);
    expect(JSON.stringify(requests.A[0])).not.toContain(followUp);
    expect((await detail(b)).events).not.toContainEqual(expect.objectContaining({ kind: "steer_queued" }));
    held.get("A")!();
    held.get("B")!();
    expect((await wait("task.finished")).status).toBe("completed");
    expect(requests.A).toHaveLength(2);
    expect(requests.B).toHaveLength(2);
    const [_, next] = requests.A;
    const tool = next.findIndex(m => m.role === "tool" && m.tool_call_id === "read-A");
    const follow = next.findIndex(m => m.role === "user" && m.content?.includes(followUp));
    expect(tool).toBeGreaterThan(0);
    expect(next[tool - 1].tool_calls).toContainEqual(expect.objectContaining({ id: "read-A" }));
    expect(follow).toBeGreaterThan(tool);
    expect(JSON.stringify(next)).toContain("ORIGINAL_A");
    expect(JSON.stringify(next)).not.toContain("ORIGINAL_B");
    expect(JSON.stringify(next).split(followUp)).toHaveLength(2);
    expect(JSON.stringify(requests.B)).not.toContain(followUp);
    expect(JSON.stringify(requests.root)).not.toContain(followUp);
    const aggregation = requests.root.at(-1)?.find(message => message.role === "tool" && message.tool_call_id === "wait-both");
    expect(aggregation?.content).toContain("CHILD_RESULT_A");
    expect(aggregation?.content).toContain("CHILD_RESULT_B");
    if (contextWindow < 32768) expect(next[tool].content).not.toContain(bulky);
    else expect(next[tool].content).toContain(bulky);
    // Compare the SDK's actual first payload, not an internal profile label.
    const firstRoot = toolSchemas.root[0];
    const rootNames = firstRoot.map(entry => entry.function.name);
    expect(rootNames).toEqual(expect.arrayContaining(["agent_create", "agent_publishTask", "agent_waitTasks"]));
    const firstWireTokens = estimateContextTokens([requests.root[0][0].content, firstRoot.map(entry => entry.function), requests.root[0].slice(1)]);
    if (process.env.OCIRA_DELEGATION_WIRE_STATS === "1") {
      console.info("delegation wire tokens", JSON.stringify({ contextWindow, firstWireTokens, rootNames,
        childA: toolSchemas.A[0].map(entry => entry.function.name), childB: toolSchemas.B[0].map(entry => entry.function.name) }));
    }
    expect(firstWireTokens)
      .toBeLessThanOrEqual(contextInputLimit(contextWindow));
    expect(nonStreaming.every(request => request.messages[0].content?.includes("上下文摘要器"))).toBe(true);
    const allToolNames = Object.values(toolSchemas).flat(2).map(entry => entry.function.name);
    expect(allToolNames.some(name => /^(?:fs_(?:write|edit)|pty_|job_|computer_|browser_)/.test(name))).toBe(false);
    const firstSelector = firstRoot.find(entry => entry.function.name === "tools_select");
    const profiles = firstSelector?.function.parameters.properties?.profile?.enum ?? [];
    expect(profiles).not.toContain("edit");
    expect(profiles).not.toContain("terminal");
    if (contextWindow === 4096) {
      expect(rootNames).toContain("tools_select");
      expect(rootNames).not.toContain("fs_listRoots");
      const probeReceipts = requests.root[1].filter(message => /^probe-/.test(message.tool_call_id ?? ""));
      expect(probeReceipts).toHaveLength(2);
      for (const receipt of probeReceipts) expect(JSON.parse(receipt.content!)).toHaveProperty("error");
      const loadedNames = toolSchemas.root[2].map(entry => entry.function.name);
      expect(loadedNames).toContain("fs_listRoots");
      expect(loadedNames).not.toContain("git_status");
      expect(requests.root[2].filter(message => message.tool_call_id === "select-roots"))
        .toContainEqual(expect.objectContaining({ content: expect.stringContaining('"loaded":["fs_listRoots"]') }));
      expect(requests.root[3].some(message => message.role === "tool" && message.tool_call_id === "list-roots")).toBe(true);
    }
    for (const role of ["A", "B"] as const) {
      expect(toolSchemas[role][0].map(entry => entry.function.name)).toContain("fs_readFile");
      for (const tools of toolSchemas[role]) {
        expect(tools.some(entry => /^agent_(?:create|publish|wait)/.test(entry.function.name))).toBe(false);
      }
    }
    const ended = await detail(a);
    expect(ended).toMatchObject({ status: "completed", canSteer: false });
    const receipts = ended.events.filter(e => "requestId" in e && e.requestId === target.requestId);
    expect(receipts.map(e => e.kind)).toEqual(["steer_queued", "steer_delivered"]);
    expect(JSON.stringify(ended)).not.toContain(followUp);
    expect(JSON.stringify(events)).not.toContain(followUp);
    expect(await steer({ ...target, requestId: randomUUID() })).toMatchObject({ status: "not_active" });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    relay.close();
    relay.closeAllConnections();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 35_000);
