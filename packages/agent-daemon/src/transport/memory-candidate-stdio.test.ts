import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { windowsTestHome } from "../testing/windows-environment.js";

type WireRequest = {
  model: string;
  stream?: boolean;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  response_format?: unknown;
};
type Event = { type: string; round?: number; checks?: unknown; taskId?: string; status?: string; nodeId?: string; chunkKind?: string;
  approvalId?: string; actionType?: string; plan?: unknown; checkpoint?: unknown };

test("任务通过真实本地检查后进入桌面记忆审阅，不直接被模型使用", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-planned-8k-"));
  const workspace = path.join(home, "fixture");
  const marker = path.join(workspace, "sync-marker.md");
  const content = "SYNC_MAIN_FIXTURE_V2\n";
  const model = "memory-candidate-fixture";
  let followup = false;
  let followupStream = 0;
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
    const phase = followup ? ++followupStream : 0;
    const call = followup ? phase === 1 ? { name: "fs_writeFile", arguments: JSON.stringify({
      filePath: "sync-marker.md", newContent: "FOLLOWUP_VERIFIED\n", reason: "更新任务本地内容"
    }) } : phase === 3 ? { name: "pty_execCommand", arguments: JSON.stringify({
      command: "npm test", reason: "执行本机固定离线测试"
    }) } : undefined : step === 2 ? { name: "fs_writeFile", arguments: JSON.stringify({
      filePath: "sync-marker.md", newContent: content, reason: "同步测试版本标记"
    }) } : step === 4 ? { name: "fs_readFile", arguments: '{"filePath":"sync-marker.md"}' } : undefined;
    const text = followup ? phase === 4 ? "真实的本地检查已通过。\n[VERIFY_PASSED]" : "已更新工作区。" :
      step === 3 ? "已同步版本标记。"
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
    fs.writeFileSync(path.join(workspace, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
    fs.writeFileSync(path.join(workspace, "check.cjs"), 'const fs = require("node:fs"); if (fs.readFileSync("sync-marker.md", "utf8").trim() !== "FOLLOWUP_VERIFIED") process.exit(1);');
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
    const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(24_000) })[Symbol.asyncIterator]();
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
    const guidance = path.join(workspace, "AGENTS.md");
    const sentinel = "GUIDANCE_ONLY_BEFORE_APPROVAL";
    fs.writeFileSync(guidance, sentinel);
    const projectPath = workspace;
    await rpc("project.add", { path: workspace });
    const initial = await rpc<{ revision: string; enabled: boolean }>("project.guidance.get", { projectPath });
    expect(initial.enabled).toBe(false);
    const permission = { projectPath, revision: initial.revision, enabled: true };
    await expect(rpc("project.guidance.update", permission)).rejects.toThrow(/授权/);
    const enabled = await rpc<{ revision: string }>("project.guidance.update", { ...permission, confirmed: true });
    expect(enabled).toMatchObject({ enabled: true, files: [{ path: "AGENTS.md", bytes: sentinel.length }] });
    expect(JSON.stringify(enabled)).not.toContain(sentinel);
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
    expect(review.plan).toEqual({
      ...plan, nodes: [plan.nodes[0], { ...plan.nodes[1], verificationKind: "static", writePaths: [] }]
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].stream).toBeFalsy();
    expect(bodies[0].messages.find(m => m.role === "system")?.content).toContain(sentinel);
    expect(fs.readFileSync(marker, "utf8")).toBe("SYNC_MAIN_FIXTURE_V1\n");
    expect(await rpc("approval.resolve", { approvalId: review.approvalId, approved: true })).toEqual({ resolved: true });

    const write = await waitFor(e => e.type === "approval.required" && e.actionType === "fs.writeFile");
    expect(bodies).toHaveLength(2);
    expect(fs.readFileSync(marker, "utf8")).toBe("SYNC_MAIN_FIXTURE_V1\n");
    expect(await rpc("approval.resolve", { approvalId: write.approvalId, approved: true })).toEqual({ resolved: true });

    const finish = await waitFor(e => e.type === "task.finished");
    expect(finish.status, JSON.stringify(events) + stderr).toBe("completed");
    expect(await rpc("memory.candidates.list")).toEqual([]);
    expect(bodies.every(b => b.messages.some(m => m.role === "system" && m.content.includes(sentinel)))).toBe(true);
    expect(JSON.stringify(events)).not.toContain(sentinel);
    const firstTurnRequests = bodies.length;
    expect(await rpc("project.guidance.update", { projectPath, revision: enabled.revision, enabled: false }))
      .toMatchObject({ enabled: false, files: [] });
    await rpc("memory.thread.update", { kind: "task", id: taskId, contribute: true });
    followup = true;
    const cutoff = events.length;
    const followupPlan = plan.nodes[1];
    followupPlan.instruction = "在用户项目内运行 npm test，检查通过后写出验证结果。";
    await rpc("task.followUp", {
      taskId, preferredModelId: model, strict: true,
      prompt: "继续修改 sync-marker.md 文件，再运行 npm test 校验，必须执行真实命令。"
    });
    const approved = new Set<string>();
    let secondFinish: Event | undefined;
    while (!secondFinish) {
      for (const e of events.slice(cutoff)) {
        if (e.taskId !== taskId || !e.approvalId || approved.has(e.approvalId)) continue;
        approved.add(e.approvalId);
        if (e.type === "approval.required" || e.type === "plan.review_required") {
          expect(await rpc("approval.resolve", { approvalId: e.approvalId, approved: true })).toEqual({ resolved: true });
        }
      }
      secondFinish = events.slice(cutoff).find(e => e.type === "task.finished" && e.taskId === taskId && e.round === 2);
      if (!secondFinish) await read();
    }
    expect(secondFinish.status, JSON.stringify(events) + stderr).toBe("completed");
    expect(secondFinish.checks, JSON.stringify({followupStream, events: events.slice(cutoff), bodies: bodies.slice(-5).map(b => ({stream:b.stream,tools:b.tools?.map(t=>t.function.name)})), stderr})).toEqual(expect.arrayContaining([expect.objectContaining({ status: "passed", exitCode: 0 })]));
    expect(JSON.stringify(bodies.slice(firstTurnRequests))).not.toContain(sentinel);
    const [candidate] = await rpc<import("@myagent/protocol-sdk").MemoryCandidate[]>("memory.candidates.list");
    expect(candidate).toMatchObject({ projectPath: workspace, sourceTaskId: taskId, sourceRound: 2,
      evidence: { kind: "verification-command", check: "npm test" } });
    expect(await rpc("memory.list")).toEqual([]);
    // A second independent, real task executes exactly the same workspace check.
    // Never fabricate a passing receipt or derive one from an assistant claim.
    followupStream = 0;
    fs.writeFileSync(marker, "SECOND_FIXTURE_NEEDS_REPAIR\\n");
    const after = events.length;
    const second = await rpc<{ taskId: string }>("task.start", {
      workspace, isolation: "local", requirePlanApproval: true, preferredModelId: model, strict: true,
      prompt: "修复项目中 sync-marker.md 的内容并运行 npm test 验证。"
    });
    let checked: Event | undefined;
    while (!checked) {
      for (const e of events.slice(after)) {
        if (e.taskId !== second.taskId || !e.approvalId || approved.has(e.approvalId)) continue;
        approved.add(e.approvalId);
        if (e.type === "approval.required" || e.type === "plan.review_required") {
          expect(await rpc("approval.resolve", { approvalId: e.approvalId, approved: true })).toEqual({ resolved: true });
        }
      }
      checked = events.slice(after).find(e => e.type === "task.finished" && e.taskId === second.taskId);
      if (!checked) await read();
    }
    expect(checked.status, JSON.stringify(events.slice(after).map(e => e.type)) + stderr).toBe("completed");
    expect(checked.checks, JSON.stringify({ followupStream, events: events.slice(after).map(e => [e.type,e.nodeId,e.actionType]) })).toEqual(expect.arrayContaining([expect.objectContaining({ status: "passed", exitCode: 0 })]));
    const scope = { projectPath };
    await rpc("memory.summaries.set", { ...scope, enabled: true });
    for (const id of [taskId, second.taskId]) {
      await rpc("memory.thread.update", { kind: "task", id, contribute: true, summarize: true });
    }
    const fixture = new Database(env.DAEMON_DB_PATH);
    try {
      const ago = Date.now() - 2 * 3600_000;
      fixture.prepare("UPDATE tasks SET updated_at=? WHERE workspace_path=?").run(ago, projectPath);
      fixture.prepare("UPDATE memory_summary_sources SET touched=?, turns=json_set(turns,'$[#-1].completedAt',?) WHERE path=?")
        .run(ago, ago, projectPath);
    } finally { fixture.close(); }
    const before = bodies.length;
    expect(await rpc("memory.summaries.run", scope)).toMatchObject({ idle: 2, pending: 1 });
    const listed = await rpc<import("@myagent/protocol-sdk").SummaryCandidate[]>("memory.candidates.list", scope);
    expect(listed).toHaveLength(1);
    const [repeated] = listed;
    expect(repeated.evidence.insight).toEqual({ kind: "verification", purpose: "回归测试", check: "npm test" });
    expect(repeated.evidence.sources.map(source => source.id).sort()).toEqual([taskId, second.taskId].sort());
    expect(bodies).toHaveLength(before);

    // Use the desktop's real project chat API. The first selection fixes the
    // project; edits and revocations must be reflected without a daemon restart.
    async function send(sessionId?: string) {
      const from = events.length;
      const accepted = await rpc<{ sessionId: string }>("chat.send", {
        ...(sessionId ? { sessionId } : { projectPath }), preferredModelId: model, strict: true,
        messages: [{ role: "user", content: "说明项目测试方式。" }]
      });
      while (!events.slice(from).some(e => e.type === "chat.done" || e.type === "chat.error")) await read();
      expect(events.slice(from).some(e => e.type === "chat.error")).toBe(false);
      return accepted.sessionId;
    }
    await send();
    expect(JSON.stringify(bodies.at(-1))).not.toContain(repeated.content);
    expect(await rpc("memory.candidates.approve", {
      candidateId: repeated.id, expectedRevision: repeated.revision, content: repeated.content
    })).toMatchObject({ source: "manual", content: repeated.content, pinned: false });
    expect(await rpc("memory.candidates.list")).toEqual([]);
    await expect(rpc("memory.candidates.approve", {
      candidateId: candidate.id, expectedRevision: candidate.revision, content: candidate.content
    })).rejects.toThrow();
    const sessionId = await send();
    expect(bodies.at(-1)?.messages.find(m => m.role === "system")?.content).toContain(repeated.content);
    expect(JSON.stringify(bodies.at(-1))).not.toContain(sentinel);
    const off = await rpc<{ revision: string }>("project.guidance.get", { projectPath });
    const on = await rpc<{ revision: string }>("project.guidance.update", { ...permission, revision: off.revision, confirmed: true });
    await send(sessionId);
    expect(bodies.at(-1)?.messages.find(m => m.role === "system")?.content).toContain(sentinel);
    fs.writeFileSync(guidance, "NEW_PROJECT_GUIDANCE");
    await send(sessionId);
    expect(JSON.stringify(bodies.at(-1))).not.toContain(sentinel);
    expect(bodies.at(-1)?.messages.find(m => m.role === "system")?.content).toContain("NEW_PROJECT_GUIDANCE");
    await rpc("project.guidance.update", { projectPath, revision: on.revision, enabled: false });
    await send(sessionId);
    expect(JSON.stringify(bodies.at(-1))).not.toContain("NEW_PROJECT_GUIDANCE");
    expect(JSON.stringify(await rpc("chat.history", { sessionId }))).not.toMatch(/GUIDANCE_ONLY|NEW_PROJECT_GUIDANCE/u);
  } finally {
    const exited = daemon && once(daemon, "close");
    daemon?.kill();
    await exited;
    if (relay.listening) relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 25_000);
