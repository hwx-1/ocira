import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { NamedAgentRun } from "@myagent/protocol-sdk";
import Database from "better-sqlite3";
import { expect, test } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

function desktop(home: string) {
  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: home, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      MYAGENT_TRANSPORT: "stdio", EXPERTS_DIR: path.join(home, "experts"),
      TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
    }, stdio: ["pipe", "pipe", "pipe"]
  });
  let log = "";
  engine.stderr.on("data", chunk => { log = (log + chunk).slice(-2000); });
  const lines = createInterface({ input: engine.stdout })[Symbol.asyncIterator]();
  const events: NamedAgentRun[] = [];
  let id = 0;
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(log || "daemon exited");
    const msg = JSON.parse(line.value);
    if (msg.params?.type === "agent.run.updated") events.push(msg.params.run);
    return msg;
  }
  async function rpc(method: string, params: object = {}) {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    while (true) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  async function until(run: NamedAgentRun, status: NamedAgentRun["status"]) {
    while (true) {
      const latest = events.filter((r) => r.id === run.id).at(-1);
      if (latest?.status === status) return latest;
      if (latest && !["running", "queued"].includes(latest.status)) throw new Error(JSON.stringify(latest));
      await read();
    }
  }
  async function stop(crash = false) {
    if (engine.exitCode !== null || engine.signalCode !== null) return;
    const exit = once(engine, "exit");
    if (crash) engine.kill("SIGKILL"); else engine.stdin.end();
    await exit;
  }
  return { rpc, until, events, read, stop };
}

// Real stdio, SQLite, AI SDK and abort signals; local fixture only, no credentials or live provider.
test("desktop named runs: isolated model call, durable identity, lifecycle, scopes and crash recovery", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-named-"));
  const bodies: { messages: { role: string; content: string }[]; tools?: unknown; reasoning_effort?: string }[] = [];
  let closed = 0;
  let failOnce = true;
  const relay = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/ai/models")) {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      return;
    }
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"accepted":true}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    const prompt = body.messages.at(-1).content;
    if (prompt === "retry-me" && failOnce) {
      failOnce = false;
      res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"SENSITIVE-PROVIDER-ERROR"}}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      res.write("data: " + JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "fixture", choices }) + "\n\n");
    };
    emit({ role: "assistant", content: "<think>PRIVATE-THOUGHT</think>" }, null);
    if (prompt.startsWith("hold-")) {
      res.on("close", () => { closed++; });
      return;
    }
    emit({ content: "answer:" + prompt }, null);
    emit({}, prompt === "cut-short" ? "length" : "stop");
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const base = "http://127.0.0.1:" + (relay.address() as { port: number }).port;
  let app = desktop(home);
  try {
    const { rpc, until, events } = app;
    const model = "fixture";
    await rpc("models.createLogicalModel", { id: model, displayName: "Fixture", capabilities: ["reasoning", "fast"] });
    await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible", baseUrl: base + "/v1",
      actualModelName: model, apiKey: "fixture-key", extraConfig: { reasoningEfforts: ["high"] } });
    await rpc("project.add", { path: home });
    const bot = await rpc("bot.create", { name: "Reviewer", persona: "ROLE-MARKER", projectPath: home,
      preferredModelId: model, reasoningEffort: "high" });
    const input = { requestId: "one", prompt: "private-first", botId: bot.id, projectPath: home };
    await expect(rpc("agent.invoke", { ...input, projectPath: undefined })).rejects.toThrow(/项目/);
    await expect(rpc("agent.invoke", { ...input, sessionId: "missing" })).rejects.toThrow();
    await expect(rpc("agent.invoke", { ...input, tools: [] })).rejects.toThrow();
    await expect(rpc("agent.invoke", { ...input, prompt: "x".repeat(16001) })).rejects.toThrow();
    const first: NamedAgentRun = await rpc("agent.invoke", input);
    expect(first).toMatchObject({ status: "queued", botName: "Reviewer", preferredModelId: model, reasoningEffort: "high" });
    const { sessionId } = first;
    expect(first.userMessageId).toBeGreaterThan(0);
    expect(first.messageId).toBeGreaterThan(first.userMessageId);
    expect((await rpc("agent.invoke", input)).id).toBe(first.id);
    const done = await until(first, "completed");
    expect(events.map((r) => r.status)).toEqual(["queued", "running", "completed"]);
    expect(events[1].updatedAt).toBeGreaterThan(first.updatedAt);
    expect(done.updatedAt).toBeGreaterThan(events[1].updatedAt);
    expect(done).toMatchObject({ result: "answer:private-first", actualModelId: model });
    expect((await rpc("agent.invoke", input)).id).toBe(first.id);
    await expect(rpc("agent.invoke", { ...input, prompt: "other" })).rejects.toThrow(/编号/);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].messages).toEqual([{ role: "system", content: expect.stringContaining("ROLE-MARKER") },
      { role: "user", content: "private-first" }]);
    expect(bodies[0].tools).toBeUndefined();
    expect(bodies[0].reasoning_effort).toBe("high");
    expect(JSON.stringify(bodies)).not.toContain(home);
    expect((await rpc("chat.history", { sessionId })).messages).toMatchObject([
      { id: first.userMessageId, role: "user", content: "private-first" },
      { id: first.messageId, role: "assistant", agentRun: done, content: "【智能体：Reviewer】\nanswer:private-first" }
    ]);
    await expect(rpc("agent.retry", { sessionId, runId: done.id, requestId: "bad" })).rejects.toThrow(/重试/);

    const start = (prompt: string) => rpc("agent.invoke", { ...input, sessionId, requestId: prompt, prompt });
    const slow = await start("hold-until-cancelled");
    await until(slow, "running");
    await expect(rpc("chat.deleteSession", { sessionId })).rejects.toThrow(/智能体/);
    await expect(rpc("chat.recallMessage", { sessionId, messageId: first.messageId })).rejects.toThrow(/智能体/);
    const peer = await start("sibling");
    await until(peer, "completed");
    const chat = await rpc("chat.send", { sessionId, preferredModelId: model, strict: true, messages: [{ role: "user", content: "ordinary" }] });
    while (true) {
      const event = (await app.read()).params;
      if (event?.chatId !== chat.chatId) continue;
      if (event.type === "chat.error") throw new Error(event.message);
      if (event.type === "chat.done") break;
    }
    const ordinary = bodies.find((b) => b.messages.at(-1)?.content === "ordinary")!;
    expect(ordinary.messages.filter((m) => m.role !== "system")).toEqual([{ role: "user", content: "ordinary" }]);
    expect(JSON.stringify(ordinary)).not.toContain("ROLE-MARKER");
    const second = await rpc("agent.invoke", { ...input, requestId: "separate-session" });
    await until(second, "completed");
    await expect(rpc("agent.cancel", { sessionId: second.sessionId, runId: slow.id })).rejects.toThrow(/没有/);
    const cancel = { sessionId, runId: slow.id };
    expect((await rpc("agent.cancel", cancel)).status).toBe("cancelled");
    expect((await rpc("agent.cancel", cancel)).status).toBe("cancelled");
    await expect.poll(() => closed).toBe(1);
    expect((await rpc("agent.runs", { sessionId })).map((r: NamedAgentRun) => r.status)).toEqual(["completed", "cancelled", "completed"]);

    const occupied: NamedAgentRun[] = [];
    for (const key of ["hold-a", "hold-b", "hold-c"]) occupied.push(await until(await start(key), "running"));
    const queued = await start("never-dispatch");
    expect(queued.status).toBe("queued");
    expect((await rpc("agent.cancel", { sessionId, runId: queued.id })).status).toBe("cancelled");
    for (const r of occupied) await rpc("agent.cancel", { sessionId, runId: r.id });
    const failed = await until(await start("retry-me"), "failed");
    expect(JSON.stringify(bodies)).not.toContain("never-dispatch");
    expect(failed.error).toBeTruthy();
    expect(JSON.stringify(failed)).not.toContain("SENSITIVE-PROVIDER-ERROR");
    await rpc("bot.update", { botId: bot.id, name: "Revised", persona: "UPDATED-PERSONA" });
    const retry = { sessionId, runId: failed.id, requestId: "retry-one" };
    const revised = await rpc("agent.retry", retry);
    expect((await rpc("agent.retry", retry)).id).toBe(revised.id);
    expect(await until(revised, "completed")).toMatchObject({ retryOf: failed.id, botName: "Revised", result: "answer:retry-me" });
    expect(revised.userMessageId).toBeGreaterThan(failed.messageId);
    expect(bodies.at(-1)?.messages).toEqual([{ role: "system", content: expect.stringContaining("UPDATED-PERSONA") },
      { role: "user", content: "retry-me" }]);
    expect((await rpc("agent.runs", { sessionId }))[1]).toEqual(failed);
    expect((await until(await start("cut-short"), "failed")).result).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("PRIVATE-THOUGHT");
    await rpc("bot.update", { botId: bot.id, enabled: false });
    await expect(start("disabled")).rejects.toThrow(/已暂停/);
    await rpc("bot.update", { botId: bot.id, enabled: true });

    const calls = bodies.length;
    await rpc("models.createLogicalModel", { id: "not-api", displayName: "CLI", capabilities: ["fast"] });
    await rpc("models.addEndpoint", { logicalModelId: "not-api", providerType: "local-cli", actualModelName: "default",
      extraConfig: { cliKind: "codex", cliPath: path.join(home, "not-installed") } });
    const cli = await rpc("bot.create", { name: "CLI", preferredModelId: "not-api" });
    const denied = await rpc("agent.invoke", { sessionId, botId: cli.id, prompt: "no fallback", requestId: "denied" });
    expect((await until(denied, "failed")).error).toContain("CLI");
    expect(bodies.length).toBe(calls);

    const orphan = await start("hold-across-restart");
    await until(orphan, "running");
    await app.stop(true);
    app = desktop(home);
    expect((await app.rpc("agent.runs", { sessionId }))[0]).toMatchObject({ id: orphan.id, status: "interrupted" });
    const restored = (await app.rpc("chat.history", { sessionId })).messages;
    expect(restored[1].agentRun).toEqual(done);
    expect(restored.at(-1).agentRun.status).toBe("interrupted");
    expect(JSON.stringify(restored)).not.toContain("ROLE-MARKER");
    const reader = new Database(path.join(home, "test.db"), { readonly: true });
    try {
      expect(reader.prepare("SELECT content FROM chat_messages WHERE named_agent_owner IS NULL AND session_id = ? ORDER BY id").all(sessionId))
        .toEqual([{ content: "ordinary" }, { content: "answer:ordinary" }]);
      expect(reader.prepare("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
      await app.rpc("chat.recallMessage", { sessionId, messageId: orphan.messageId, expectedLastId: restored.at(-1).id });
      expect(reader.prepare("SELECT id FROM named_agent_runs WHERE id = ?").get(orphan.id)).toBeUndefined();
      expect(reader.prepare("SELECT id FROM chat_messages WHERE id = ?").get(orphan.userMessageId)).toBeUndefined();
      await app.rpc("chat.deleteSession", { sessionId: second.sessionId });
      expect(reader.prepare("SELECT id FROM named_agent_runs WHERE session_id = ?").all(second.sessionId)).toEqual([]);
    } finally { reader.close(); }

    const auth = await app.rpc("auth.setup", { password: "only-a-test" });
    await app.rpc("auth.logout", { token: auth.token });
    await expect(app.rpc("agent.runs", { sessionId })).rejects.toThrow(/鉴权/);
    await app.rpc("auth.login", { password: "only-a-test" });
    const now = Date.now();
    await app.rpc("cloud.session", { cloudUrl: base, session: {
      accessToken: "test", refreshToken: "test", accessExpiresAt: now + 600_000, refreshExpiresAt: now + 900_000,
      user: { id: "another", email: "fixture@example.test", emailVerified: true, displayName: "Another", createdAt: now }
    } });
    await expect(app.rpc("agent.runs", { sessionId })).rejects.toThrow(/账号/);
    await expect(app.rpc("agent.cancel", { sessionId, runId: done.id })).rejects.toThrow(/账号/);
    await expect(app.rpc("chat.history", { sessionId })).rejects.toThrow(/账号/);
    expect((await app.rpc("chat.sessions")).some((row: { id: string }) => row.id === sessionId)).toBe(false);
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("named agent RPCs reject network clients, even on an open personal daemon", async () => {
  const app = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  try {
    for (const method of ["agent.invoke", "agent.retry", "agent.cancel", "agent.runs"]) {
      await expect(app.rpc(method)).rejects.toThrow(/本机桌面端/);
    }
  } finally { await app.stop(); }
}, 30_000);


test("desktop thread read policy changes actual outgoing model requests and survives restart; WS cannot edit it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-thread-policy-"));
  const wire: string[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    wire.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { "content-type": "text/event-stream" });
    const emit = (delta: object, finish_reason: string | null) => {
      const choices = [{ index: 0, delta, finish_reason }];
      const frame = { id: "thread", object: "chat.completion.chunk", created: 1, model: "fixture", choices };
      res.write("data: " + JSON.stringify(frame) + "\n\n");
    };
    emit({ role: "assistant", content: "已收到请求。" }, null);
    emit({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const base = "http://127.0.0.1:" + (relay.address() as { port: number }).port;
  let app = desktop(home);
  try {
    const model = "fixture";
    await app.rpc("models.createLogicalModel", { id: model, displayName: "Fixture", capabilities: ["reasoning", "fast"] });
    await app.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible", baseUrl: base + "/v1",
      actualModelName: model, apiKey: "fixture-key" });
    await app.rpc("settings.update", { patch: { personalization: { memoryEnabled: true, memoryAutoGenerate: true } } });
    await app.rpc("memory.add", { content: "RECALL_BOUNDARY_TOKEN", scope: "global", pinned: true });
    async function send(text: string, sessionId?: string, projectPath?: string) {
      const reply = await app.rpc("chat.send", { messages: [{ role: "user", content: text }], sessionId,
        projectPath, preferredModelId: model, strict: true });
      while (true) {
        const evt = await app.read();
        if (evt.params?.chatId !== reply.chatId) continue;
        if (evt.params.type === "chat.error") throw new Error(JSON.stringify(evt.params));
        if (evt.params.type === "chat.done") return reply.sessionId as string;
      }
    }
    const id = await send("第一轮原始对话会留存。");
    expect(wire.at(-1)).toContain("RECALL_BOUNDARY_TOKEN");
    const target = { kind: "chat", id };
    const defaults = await app.rpc("memory.thread.get", target);
    expect(defaults).toMatchObject({ read: true, contribute: true, effectiveRead: true, contributionMode: "explicit" });
    await expect(app.rpc("memory.thread.update", { ...target, contribute: "yes" })).rejects.toThrow();
    await expect(app.rpc("memory.thread.update", { ...target, projectPath: home, read: false })).rejects.toThrow();
    await expect(app.rpc("memory.thread.update", { ...target, read: false })).resolves.toMatchObject({ read: false, contribute: true });
    expect(await app.read()).toMatchObject({ params: { type: "memory.thread_updated", ...target } });
    await send("第二轮不使用任何长期记忆。", id);
    expect(wire.at(-1)).not.toContain("RECALL_BOUNDARY_TOKEN");
    expect(wire.at(-1)).toContain("第一轮原始对话会留存");
    expect((await app.rpc("memory.list")).map((row: { content: string }) => row.content)).toContain("RECALL_BOUNDARY_TOKEN");
    await app.stop();
    app = desktop(home);
    expect(await app.rpc("memory.thread.get", target)).toMatchObject({ read: false, effectiveRead: false });
    await app.rpc("memory.thread.update", { ...target, read: true });
    await send("已重新启用。", id);
    expect(wire.at(-1)).toContain("RECALL_BOUNDARY_TOKEN");

    // Two independent owner-local threads, no extra model requests. Only age the
    // isolated fixture after shutdown, never expose a force/clock RPC in prod.
    const projectPath = path.join(home, "project");
    fs.mkdirSync(projectPath);
    await app.rpc("project.add", { path: projectPath });
    await app.rpc("settings.update", { patch: { personalization: { memoryAutoGenerate: false } } });
    const a = await send("这个项目统一使用 pnpm，因为能节省磁盘空间。", undefined, projectPath);
    const b = await send("This project uses pnpm because it saves disk space.", undefined, projectPath);
    await send("本项目放弃全量加载，因为首屏卡顿。", a);
    await send("This project dropped loading all items due to sluggish initial load.", b);
    const incidentProject = path.join(home, "incident");
    fs.mkdirSync(incidentProject);
    await app.rpc("project.add", { path: incidentProject });
    const incidentScope = { projectPath: incidentProject };
    await app.rpc("memory.summaries.set", { ...incidentScope, enabled: true });
    const incidentText = "本项目已查明 ContextBudgetError，根因是工具定义过大，修复方式是按需加载工具。";
    const incidentThread = await send(incidentText, undefined, incidentProject);
    await app.rpc("memory.thread.update", { kind: "chat", id: incidentThread, summarize: true });
    expect(await app.rpc("memory.summaries.run", incidentScope)).toMatchObject({ optedIn: 1, idle: 0, pending: 0 });
    const before = wire.length;
    const scope = { projectPath };
    await expect(app.rpc("memory.summaries.set", { ...scope, enabled: true, owner: "another" })).rejects.toThrow();
    expect(await app.rpc("memory.summaries.get", scope)).toMatchObject({ enabled: false, optedIn: 0, pending: 0 });
    await expect(app.rpc("memory.thread.update", { kind: "chat", id: a, summarize: true })).rejects.toThrow();
    await app.rpc("memory.summaries.set", { ...scope, enabled: true });
    for (const chat of [a, b]) {
      expect(await app.rpc("memory.thread.update", { kind: "chat", id: chat, summarize: true }))
        .toMatchObject({ summarize: true, summaryProjectEnabled: true });
    }
    expect(await app.rpc("memory.summaries.run", scope)).toMatchObject({ idle: 0, optedIn: 2, pending: 0 });
    await app.stop();
    const fixture = new Database(path.join(home, "test.db"));
    try {
      const ago = Date.now() - 2 * 3600_000;
      fixture.prepare("UPDATE chat_sessions SET created_at=?,updated_at=? WHERE project_path=?").run(ago, ago, projectPath);
      fixture.prepare("UPDATE projects SET created_at=? WHERE path=?").run(ago - 1, projectPath);
      fixture.prepare("UPDATE memory_summary_projects SET born=? WHERE path=?").run(ago - 1, projectPath);
      fixture.prepare("UPDATE memory_summary_sources SET born=?,touched=?,turns=json_set(turns,'$[0].completedAt',?,'$[1].completedAt',?) WHERE path=?")
        .run(ago - 1, ago, ago, ago, projectPath);
      fixture.prepare("UPDATE chat_messages SET created_at=? WHERE session_id IN (?,?)").run(ago, a, b);
      fixture.prepare("UPDATE chat_sessions SET created_at=?,updated_at=? WHERE id=?").run(ago, ago, incidentThread);
      fixture.prepare("UPDATE projects SET created_at=? WHERE path=?").run(ago - 1, incidentProject);
      fixture.prepare("UPDATE memory_summary_projects SET born=? WHERE path=?").run(ago - 1, incidentProject);
      fixture.prepare("UPDATE memory_summary_sources SET born=?,touched=?,turns=json_set(turns,'$[0].completedAt',?) WHERE path=?")
        .run(ago - 1, ago, ago, incidentProject);
    } finally { fixture.close(); }
    app = desktop(home);
    expect(await app.rpc("memory.summaries.run", scope)).toMatchObject({ idle: 2, pending: 2 });
    const pending = await app.rpc("memory.candidates.list", scope);
    const candidate = pending.find((c: import("@myagent/protocol-sdk").SummaryCandidate) => c.evidence.insight?.kind === "decision");
    expect(candidate.evidence.insight).toEqual({ kind: "decision", topic: "依赖管理", choice: "pnpm", rationale: "节省磁盘空间" });
    expect(candidate).toMatchObject({ projectPath, evidence: { kind: "session-summary" } });
    expect(candidate.evidence.sources.map((ref: { id: string }) => ref.id).sort()).toEqual([a, b].sort());
    expect(candidate.content).toContain("pnpm");
    expect(JSON.stringify(candidate)).not.toContain("安装依赖");
    expect(wire).toHaveLength(before);
    expect(await app.rpc("memory.list")).toHaveLength(1);
    await app.rpc("memory.thread.update", { kind: "chat", id: a, contribute: false });
    expect(await app.rpc("memory.candidates.list", scope)).toEqual([]);
    await expect(app.rpc("memory.candidates.approve", {
      candidateId: candidate.id, expectedRevision: candidate.revision, content: "stale"
    })).rejects.toThrow();
    await app.rpc("memory.thread.update", { kind: "chat", id: a, contribute: true, summarize: true });
    await app.rpc("memory.summaries.run", scope);
    const freshItems = await app.rpc("memory.candidates.list", scope);
    const fresh = freshItems.find((c: import("@myagent/protocol-sdk").SummaryCandidate) => c.evidence.insight?.kind === "decision");
    const abandoned = freshItems.find((c: import("@myagent/protocol-sdk").SummaryCandidate) => c.evidence.insight?.kind === "ruled-out");
    expect(abandoned.evidence.insight).toEqual({ kind: "ruled-out", topic: "列表加载", choice: "全量加载", reason: "首屏卡顿" });
    expect(wire).toHaveLength(before);
    const question = "回顾依赖管理的选择依据和列表加载的经验。";
    await send(question, undefined, projectPath);
    expect(wire.at(-1)).not.toMatch(/节省磁盘空间|全量加载|首屏卡顿|sluggish initial load/u);
    await app.rpc("memory.candidates.approve", {
      candidateId: abandoned.id, expectedRevision: abandoned.revision, content: abandoned.content
    });
    expect(fresh.id).not.toBe(candidate.id);
    expect(await app.rpc("memory.candidates.approve", {
      candidateId: fresh.id, expectedRevision: fresh.revision, content: fresh.content
    })).toMatchObject({ content: fresh.content, source: "manual", projectPath, pinned: false });
    expect(await app.rpc("memory.summaries.run", scope)).toMatchObject({ pending: 0 });
    expect(wire).toHaveLength(before + 1);
    await send(question, undefined, projectPath);
    expect(wire.at(-1)).toContain(fresh.content);
    expect(wire.at(-1)).toContain(abandoned.content);
    expect(wire.at(-1)).not.toMatch(/sluggish initial load|saves disk space|用户显式置顶的项目规则/u);
    await send(question);
    expect(wire.at(-1)).not.toMatch(/节省磁盘空间|首屏卡顿/u);
    const fixtureRequests = wire.length;
    expect(await app.rpc("memory.summaries.run", incidentScope)).toMatchObject({ idle: 1, pending: 1 });
    expect(wire).toHaveLength(fixtureRequests);
    const [incident] = await app.rpc("memory.candidates.list", incidentScope);
    expect(incident.evidence).toMatchObject({ insight: { kind: "incident" }, sources: [{ id: incidentThread }] });
    const query = "那个 8K 一开聊就报错";
    await send(query, undefined, incidentProject);
    expect(wire.at(-1)).not.toContain("按需加载工具");
    const old = await app.rpc("memory.add", { scope: "project", ...incidentScope, content: "ContextBudgetError 的旧结论：LEGACY_GUESS" });
    for (let i = 0; i < 40; ++i) {
      await app.rpc("memory.add", { scope: "project", ...incidentScope, content: "构建编号 " + i });
    }
    const saved = await app.rpc("memory.candidates.approve", {
      candidateId: incident.id, expectedRevision: incident.revision, content: incident.content,
      supersedesId: old.id, supersedesUpdatedAt: old.updatedAt
    });
    expect(saved.provenance).toMatchObject({ sources: [{ kind: "chat", id: incidentThread }], edited: false });
    expect((await app.rpc("memory.list", incidentScope)).find((x: {id: string}) => x.id === old.id).provenance)
      .toMatchObject({ supersededBy: saved.id });
    await send(query, undefined, incidentProject);
    expect(wire.at(-1)).toContain("按需加载工具");
    expect(wire.at(-1)).not.toContain("LEGACY_GUESS");
    expect(wire.at(-1)).not.toContain(incidentThread);
    await send(query, undefined, projectPath);
    expect(wire.at(-1)).not.toMatch(/按需加载工具|LEGACY_GUESS/u);
    const laterThread = await send("本项目已查明 8K 首轮报错，根因是模型窗口配置错误，修复方式是校正模型窗口。", undefined, incidentProject);
    await app.rpc("memory.thread.update", { kind: "chat", id: laterThread, summarize: true });
    await app.stop();
    const aged = new Database(path.join(home, "test.db"));
    try {
      const ago = Date.now() - 3600_000;
      aged.prepare("UPDATE chat_sessions SET updated_at=? WHERE id=?").run(ago, laterThread);
      aged.prepare("UPDATE memory_summary_sources SET touched=?,turns=json_set(turns,'$[0].completedAt',?) WHERE id=?")
        .run(ago, ago, laterThread);
    } finally { aged.close(); }
    app = desktop(home);
    expect(await app.rpc("memory.summaries.run", incidentScope)).toMatchObject({ idle: 2, pending: 1 });
    const [contradiction] = await app.rpc("memory.candidates.list", incidentScope);
    expect(contradiction.evidence.conflicts).toEqual([{ id: saved.id, updatedAt: saved.updatedAt }]);
    const second = await app.rpc("memory.candidates.approve", {
      candidateId: contradiction.id, expectedRevision: contradiction.revision, content: contradiction.content
    });
    expect(second.provenance.conflict).toMatchObject({ topic: "对话上下文", state: "unresolved" });
    await send(query, undefined, incidentProject);
    expect(wire.at(-1)).not.toMatch(/按需加载工具|校正模型窗口|LEGACY_GUESS/u);
    expect(wire.at(-1)).toMatch(/冲突/u);
    await send("介绍项目名称与配色", undefined, incidentProject);
    expect(wire.at(-1)).not.toMatch(/按需加载工具|校正模型窗口|项目记忆.{0,6}冲突/u);
    await send(query, undefined, projectPath);
    expect(wire.at(-1)).not.toMatch(/按需加载工具|校正模型窗口|项目记忆.{0,6}冲突/u);
    expect(await app.rpc("memory.delete", { id: second.id })).toEqual({ deleted: true });
    await send(query, undefined, incidentProject);
    expect(wire.at(-1)).toContain("按需加载工具");
    await app.rpc("chat.recallMessage", { sessionId: incidentThread, messageId: Number(incident.evidence.sources[0].turn),
      expectedLastId: (await app.rpc("chat.history", { sessionId: incidentThread })).messages.at(-1).id });
    const recalled = (await app.rpc("memory.list", incidentScope)).find((x: { id: string }) => x.id === saved.id);
    expect(recalled.provenance.sources).toEqual([]);
    expect(recalled.content).toBe(saved.content);

  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }

  const ws = await startIsolatedDaemon({ env: { BOT_WEBHOOK_ENABLED: "0" } });
  try {
    await expect(ws.rpc("memory.thread.get", { kind: "chat", id: "unknown" })).rejects.toThrow(/本机桌面端/);
    await expect(ws.rpc("memory.thread.update", { kind: "task", id: "unknown", read: false })).rejects.toThrow(/本机桌面端/);
    for (const method of ["memory.summaries.get", "memory.summaries.set", "memory.summaries.run"]) {
      await expect(ws.rpc(method, { projectPath: "/tmp" })).rejects.toThrow(/本机桌面端/);
    }
  } finally {
    await ws.stop();
  }
}, 45_000);
