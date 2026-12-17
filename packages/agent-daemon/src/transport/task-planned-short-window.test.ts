import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { estimateContextTokens } from "../model-pool/context-compaction.js";
import { windowsTestHome } from "../testing/windows-environment.js";

type WireRequest = {
  model: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  response_format?: unknown;
};
type Event = { type: string; taskId?: string; status?: string; nodeId?: string; chunkKind?: string;
  approvalId?: string; actionType?: string; plan?: unknown; checkpoint?: unknown };

test("桌面 stdio：8192 窗口下创建双节点计划，经审批执行同步并独立核验一次", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-planned-8k-"));
  const workspace = path.join(home, "fixture");
  const marker = path.join(workspace, "sync-marker.md");
  const content = "SYNC_MAIN_FIXTURE_V2\n";
  const model = "planned-short-window-fixture";
  const plan = {
    goalSummary: "同步并独立核对本地版本标记",
    nodes: [
      { id: "sync", title: "同步本地版本", expertId: "general-assistant",
        instruction: "更新 sync-marker.md 为当前 main 的版本标记，不连接远端。", dependsOn: [], isVerificationStep: false },
      { id: "verify", title: "独立核对版本", expertId: "general-assistant",
        instruction: "仅静态核查 sync-marker.md 中落盘的版本标记，不修改任何文件，也不需要命令或网络。", dependsOn: ["sync"], isVerificationStep: true }
    ]
  };
  const bodies: WireRequest[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.setHeader("content-type", "application/json").end('{"data":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as WireRequest;
    bodies.push(body);
    if (!body.stream) {
      const name = body.tools?.[0]?.function.name;
      const message = name ? { role: "assistant", content: null,
        tool_calls: [{ id: "structured", type: "function", function: { name, arguments: JSON.stringify(plan) } }] }
        : { role: "assistant", content: JSON.stringify(plan) };
      res.setHeader("content-type", "application/json").end(JSON.stringify({
        id: "plan", object: "chat.completion", created: 1, model,
        choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 32, completion_tokens: 25, total_tokens: 57 }
      }));
      return;
    }
    const step = bodies.length;
    const call = step === 2 ? { name: "fs_writeFile", arguments: JSON.stringify({
      filePath: "sync-marker.md", newContent: content, reason: "同步测试版本标记"
    }) } : step === 4 ? { name: "fs_readFile", arguments: '{"filePath":"sync-marker.md"}' } : undefined;
    const text = step === 3 ? "已同步版本标记，交付 SYNC_HANDOFF_V2。"
      : step === 5 ? "已独立读取落盘标记，仅作静态核查。\n[VERIFY_PASSED]" : "意外的测试请求。";
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write("data: " + JSON.stringify({ id: "stream", object: "chat.completion.chunk", created: 1, model, choices }) + "\n\n");
    };
    emit({ role: "assistant" }, null);
    if (call) {
      emit({ tool_calls: [{ id: "fixture-" + step, index: 0, type: "function", function: call }] }, null);
      emit({}, "tool_calls");
    } else {
      emit({ content: text }, null);
      emit({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });

  let daemon: ReturnType<typeof spawn> | undefined;
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(marker, "SYNC_MAIN_FIXTURE_V1\n");
    const env = {
      ...windowsTestHome(home),
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: home, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0",
      SANDBOX_MODE: "workspace-write", MYAGENT_TRANSPORT: "stdio", MYAGENT_ORCHESTRATOR_MODE: "auto",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull
    };
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace, env, stdio: "pipe" });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const port = (relay.address() as { port: number }).port;

    const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: ["pipe", "pipe", "pipe"]
    });
    daemon = engine;
    let stderr = "";
    engine.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-3000); });
    const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(20_000) })[Symbol.asyncIterator]();
    const events: Event[] = [];
    let rpcId = 0;
    async function read() {
      const line = await lines.next();
      if (line.done) throw new Error("stdio closed or timed out: " + stderr + "\nevents: " + JSON.stringify(events.slice(-5)));
      const msg = JSON.parse(line.value) as {
        id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Event
      };
      if (msg.method === "daemon.event" && msg.params) events.push(msg.params);
      return msg;
    }
    async function rpc<T = unknown>(method: string, params: object = {}): Promise<T> {
      const id = ++rpcId;
      engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const msg = await read();
        if (msg.id !== id) continue;
        if (msg.error) throw new Error(method + ": " + msg.error.message);
        return msg.result as T;
      }
    }

    await rpc("settings.update", { patch: { approval: { policy: "always" } } });
    await rpc("models.createLogicalModel", { id: model, displayName: "Short fixture", contextWindow: 8192,
      capabilities: ["tool_use", "coding", "reasoning"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + port + "/v1", actualModelName: model, apiKey: "fixture-key" });
    const { taskId } = await rpc<{ taskId: string }>("task.start", {
      workspace, isolation: "local", requirePlanApproval: true, preferredModelId: model, strict: true,
      prompt: "同步本地仓库到最新 main：修改本地版本标记，完成后独立核对。只使用测试目录，不访问远端。"
    });
    async function waitFor(predicate: (event: Event) => boolean): Promise<Event> {
      for (;;) {
        const event = events.find(e => e.taskId === taskId && predicate(e));
        if (event) return event;
        const finish = events.find(e => e.taskId === taskId && e.type === "task.finished");
        if (finish) throw new Error("Task finished before expected event: " + JSON.stringify(events));
        await read();
      }
    }
    const review = await waitFor(e => e.type === "plan.review_required");
    expect(review.plan).toEqual(plan);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].stream).toBeFalsy();
    expect(fs.readFileSync(marker, "utf8")).toBe("SYNC_MAIN_FIXTURE_V1\n");
    expect(await rpc("approval.resolve", { approvalId: review.approvalId, approved: true })).toEqual({ resolved: true });

    const write = await waitFor(e => e.type === "approval.required" && e.actionType === "fs.writeFile");
    expect(bodies).toHaveLength(2);
    expect(fs.readFileSync(marker, "utf8")).toBe("SYNC_MAIN_FIXTURE_V1\n");
    expect(await rpc("approval.resolve", { approvalId: write.approvalId, approved: true })).toEqual({ resolved: true });

    const finish = await waitFor(e => e.type === "task.finished");
    expect(finish.status, JSON.stringify(events) + stderr).toBe("completed");
    expect(finish.checkpoint).toMatchObject({ total: 2, completed: 2, verified: 1, failed: 0 });
    expect(events.filter(e => e.taskId === taskId && e.type === "approval.required").map(e => e.actionType))
      .toEqual(["plan.review", "fs.writeFile"]);
    expect(bodies.map(body => Boolean(body.stream))).toEqual([false, true, true, true, true]);
    expect(bodies[1].tools?.map(t => t.function.name)).toEqual(expect.arrayContaining(["fs_writeFile", "pty_execCommand"]));
    expect(bodies[1].tools?.map(t => t.function.name)).not.toContain("agent_create");
    const checks = events.filter(e => e.taskId === taskId && e.type === "dag.node_update" &&
      (e.nodeId === "sync" || e.nodeId === "verify") && e.chunkKind === "status")
      .map(e => [e.nodeId, e.status]);
    expect(checks).toEqual([["sync", "running"], ["sync", "completed"], ["verify", "running"], ["verify", "completed"]]);
    expect(fs.readFileSync(marker, "utf8")).toBe(content);
    expect(bodies[2].messages.some(m => m.role === "tool" && m.content.includes('"status":"applied"'))).toBe(true);
    expect(JSON.stringify(bodies[3].messages)).toContain("SYNC_HANDOFF_V2");
    expect(bodies[4].messages.some(m => m.role === "tool" && m.content.includes("SYNC_MAIN_FIXTURE_V2"))).toBe(true);
    for (const body of bodies) {
      expect(body.model).toBe(model);
      expect(estimateContextTokens([body.messages, body.tools ?? [], body.response_format ?? null])).toBeLessThan(6554);
    }
  } finally {
    const exited = daemon && once(daemon, "close");
    daemon?.kill();
    await exited;
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
