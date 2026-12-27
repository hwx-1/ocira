import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { TaskInputSchema } from "@myagent/protocol-sdk";
import { estimateContextTokens } from "../context/compaction.js";
import { windowsTestHome } from "../testing/windows-environment.js";

type Wire = { model: string; stream?: boolean; tools?: { function: { name: string } }[];
  response_format?: unknown; messages: { role: string; content: string }[] };
type Event = { type: string; taskId?: string; status?: string; actionType?: string; approvalId?: string; input?: unknown; canResumeWithFullAccess?: boolean };

function launch(home: string, mode = "auto") {
  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...windowsTestHome(home), PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      MYAGENT_HOME: home, HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0",
      SANDBOX_MODE: "workspace-write", MYAGENT_TRANSPORT: "stdio", MYAGENT_ORCHESTRATOR_MODE: mode,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull
    }
  });
  const closed = once(engine, "close");
  let stderr = "", id = 0;
  engine.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2000); });
  const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(25_000) })[Symbol.asyncIterator]();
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
        (e.type === "chat.done" || e.type === "chat.error")) as { type: string; message?: string; timing?: {
          summaries: number; contextEstimatedTokens: number; contextWindow: number; compactionMs: number;
        } } | undefined;
      if (done) {
        if (done.type === "chat.error") throw new Error(done.message);
        if (!done.timing) throw new Error("missing local metrics");
        return { sessionId: String(sessionId), timing: done.timing };
      }
      await read();
    }
  }
  return { rpc, wait, chat, cursor: () => events.length, stop: async () => { engine.kill("SIGKILL"); await closed; } };
}

// Script only the model. The daemon runs the actual permission store, DAG, tools and SQLite audit.
function permissionModel(model: string, respond: (last: Wire["messages"][number], wire: Wire) =>
  Promise<{ name: string; arguments: string } | undefined>, reply = () => "已核对配置。") {
  let step = 0;
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const wire = JSON.parse(Buffer.concat(parts).toString()) as Wire;
    const last = wire.messages.at(-1)!;
    const call = await respond(last, wire);
    const delta = call ? { tool_calls: [{ id: "step-" + ++step + call.name, index: 0, type: "function", function: call }] }
      : { content: reply() };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [content, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, call ? "tool_calls" : "stop"]]) {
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

test.skipIf(process.platform === "win32")("desktop shell runs the legacy preset and only resumes requests from the selected conversation", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-permission-shell-"));
  const model = "permission-shell";
  const outputs: string[] = [];
  const { relay, connect } = permissionModel(model, async last => {
    if (last.role === "tool") {
      outputs.push(last.content);
      return;
    }
    return { name: "pty_execCommand", arguments: JSON.stringify({
      command: "cd . && sed -n 1,2p zh.ts && echo ---- && sed -n 1,2p en.ts", reason: "查看权限文案"
    }) };
  });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ sandbox: { mode: "full-access" } }));
  const app = launch(home, "single");
  const start = async (name: string) => {
    const workspace = path.join(home, name);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "zh.ts"), "first-" + name);
    fs.writeFileSync(path.join(workspace, "en.ts"), "second-" + name);
    return (await app.rpc("task.start", { workspace, preferredModelId: model, strict: true,
      prompt: "运行终端命令检查中英文文案。" })).taskId;
  };
  try {
    await connect(app);
    const legacy = await start("legacy");
    const done = await app.wait(legacy, "task.finished");
    expect(done.status, JSON.stringify({ done, outputs })).toBe("completed");
    const { events } = await app.rpc("task.events", { taskId: legacy });
    expect(events.filter(({ event }: { event: Event }) => event.type.startsWith("approval.")))
      .toEqual([expect.objectContaining({ event: expect.objectContaining({
        type: "approval.resolved", approved: true, auto: true, resolvedBy: "policy:local-auto"
      }) })]);
    expect(outputs[0]).toContain("first-legacy");
    expect(outputs[0]).toContain("second-legacy");

    // 旧版本保存的「完全访问 + 按风险」仍按完全访问生效，不弹人工同意。
    const updated = await app.rpc("settings.update", { patch: { approval: { policy: "by-risk" } } });
    expect(updated.settings.approval.policy).toBe("local-auto");
    expect(updated.overrides.approval.policy).toBe("by-risk");
    const inherited = await start("inherited");
    expect((await app.wait(inherited, "task.finished")).status).toBe("completed");
    const inheritedEvents = (await app.rpc("task.events", { taskId: inherited })).events;
    expect(inheritedEvents.filter(({ event }: { event: Event }) => event.type.startsWith("approval.")))
      .toEqual([expect.objectContaining({ event: expect.objectContaining({
        type: "approval.resolved", approved: true, auto: true, resolvedBy: "policy:local-auto"
      }) })]);

    // A same-sandbox approval change can resume only the selected conversation.
    await app.rpc("settings.update", { patch: { sandbox: { mode: "full-access" }, approval: { policy: "always" } } });
    const other = await start("other");
    const blocked = await app.wait(other, "approval.required", "pty.execCommand");
    const selected = await start("selected");
    const pending = await app.wait(selected, "approval.required", "pty.execCommand");
    expect(pending.canResumeWithFullAccess).toBe(true);
    const patch = { sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } };
    // Reject stale clients that send all waiting tasks, even before the settings write.
    await expect(app.rpc("settings.update", { patch, resumeTaskIds: [selected, other] })).rejects.toThrow(/当前对话/);
    await expect(app.rpc("settings.update", { patch, resumeTaskIds: [selected, other],
      resumeScope: { kind: "group", id: "different-group" } })).rejects.toThrow(/当前对话/);
    await expect(app.rpc("settings.update", { patch, resumeTaskId: selected, resumeTaskIds: [other] }))
      .rejects.toThrow(/单个任务/);
    expect((await app.rpc("settings.get", {})).settings.approval.policy).toBe("always");
    // Enabling the preset globally must leave both conversations paused.
    await app.rpc("settings.update", { patch });
    expect(await app.rpc("approval.list", {})).toEqual(expect.arrayContaining([
      expect.objectContaining({ approvalId: blocked.approvalId }),
      expect.objectContaining({ approvalId: pending.approvalId, canResumeWithFullAccess: true })
    ]));
    await app.rpc("settings.update", { patch, resumeTaskId: selected });
    expect(await app.wait(selected, "approval.resolved")).toMatchObject({
      approvalId: pending.approvalId, auto: true, approved: true, resolvedBy: "policy:local-auto"
    });
    expect((await app.wait(selected, "task.finished")).status).toBe("completed");
    expect(outputs).toHaveLength(3);
    expect(outputs[2]).toContain("second-selected");
    expect(await app.rpc("approval.list", {})).toEqual([expect.objectContaining({ approvalId: blocked.approvalId })]);
    expect(await app.rpc("approval.resolve", { approvalId: pending.approvalId, approved: true })).toEqual({ resolved: false });
    // An outstanding command must never run under a different sandbox, even with an old approval card.
    await app.rpc("settings.update", { patch: { sandbox: { mode: "read-only" } } });
    expect(await app.wait(other, "approval.resolved")).toMatchObject({
      approvalId: blocked.approvalId, auto: true, approved: false, resolvedBy: "policy:terminal-profile-changed"
    });
    expect(await app.rpc("approval.list", {})).toEqual([]);
    expect(await app.rpc("approval.resolve", { approvalId: blocked.approvalId, approved: true })).toEqual({ resolved: false });
    await app.wait(other, "task.finished");
    expect(outputs.at(-1)).toContain("旧命令未执行");
    expect(outputs.join("")).not.toContain("second-other");
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test("桌面完全访问可在首轮、回答问题、排队追问、编辑重跑和直接追问读取工作区外文件", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-permission-turns-"));
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  const filePath = path.join(home, "settings.json");
  const model = "permission-turns";
  const replies: string[] = [];
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { relay, connect } = permissionModel(model, async last => {
    const read = last.role !== "tool";
    if (read) await hold;
    else replies.push(last.content);
    return read ? { name: "fs_readFile", arguments: JSON.stringify({ filePath }) }
      : replies.length === 1 ? { name: "user_ask", arguments: JSON.stringify({
        summary: "输出格式", questions: [{ question: "展示方式？", options: ["表格", "列表"] }]
      }) } : undefined;
  });
  const app = launch(home, "single");
  try {
    await connect(app);
    await app.rpc("settings.update", { patch: { sandbox: { mode: "full-access" }, followUp: { mode: "queue" } } });
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "local",
      preferredModelId: model, strict: true, prompt: "查看配置，再询问展示方式。" });
    const finish = () => app.wait(taskId, "task.finished", undefined, app.cursor());
    expect(await app.rpc("task.followUp", { taskId, prompt: "再核对设置。" })).toMatchObject({ queued: true });
    release();
    const { requestId, round } = TaskInputSchema.parse((await finish()).input);
    await app.rpc("task.followUp", { taskId, inputReply: { requestId, round, answers: [{ choice: 0 }] } });
    // The reply drains the queued turn before publishing one terminal receipt.
    expect((await finish()).status).toBe("completed");
    expect(replies).toHaveLength(3);
    await app.rpc("task.editTurn", { taskId, round: 3, expectedRound: 3,
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq, prompt: "只读核对设置。" });
    expect((await finish()).status).toBe("completed");
    await app.rpc("task.followUp", { taskId, prompt: "最后检查配置。" });
    expect((await finish()).status).toBe("completed");
    expect(replies).toHaveLength(5);
    for (const reply of replies) expect(reply).toContain("full-access");
  } finally {
    release();
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

test.each([false, true])("桌面 stdio：中断前已真实写入=%s，重启不重放，换到 8K 后规划与执行看到同一份接续事实", async applied => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-resume-"));
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  const marker = path.join(workspace, "marker.md");
  fs.writeFileSync(marker, "untouched");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    ...args], { cwd: workspace, stdio: "pipe", env: { ...windowsTestHome(home), PATH: process.env.PATH,
      HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull } });
  git("init", "-q");
  git("add", "marker.md");
  git("commit", "-qm", "fixture");
  const bodies: Wire[] = [];
  const beforeRestart = applied ? 3 : 2;
  const afterResume = beforeRestart + (applied ? 3 : 2);
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(parts).toString()) as Wire;
    bodies.push(body);
    const { model } = body;
    const first = model === "resume-wide";
    if (!body.stream) {
      const name = body.tools?.[0]?.function.name;
      const plan = { goalSummary: "本地标记", nodes: [{ id: "marker", title: "检查标记", expertId: "general-assistant",
        instruction: first ? "修改 marker.md" : "只读核对本地状态", dependsOn: [], isVerificationStep: false }] };
      const args = JSON.stringify(plan);
      const message = name ? { role: "assistant", content: null, tool_calls: [{ id: "plan", type: "function",
        function: { name, arguments: args } }] } : { role: "assistant", content: args };
      res.setHeader("content-type", "application/json").end(JSON.stringify({
        id: "plan", object: "chat.completion", model, created: 1,
        choices: [{ index: 0, message, finish_reason: name ? "tool_calls" : "stop" }]
      }));
      return;
    }
    const call = { name: "fs_writeFile", arguments: JSON.stringify({
      filePath: "marker.md", newContent: "DO_NOT_REPLAY", reason: "验证本地写入审批"
    }) };
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (applied && first && bodies.length === 3) {
      // The actual write has returned to the model. Keep the next turn open
      // until the test kills the daemon, before a terminal task receipt exists.
      res.write(": pending\n\n");
      return;
    }
    const read = applied && !first && bodies.length === beforeRestart + 2;
    const action = read ? { name: "fs_readFile", arguments: JSON.stringify({ filePath: "marker.md" }) } : first ? call : undefined;
    const delta = action ? { tool_calls: [{ id: read ? "reread" : "pending", index: 0, type: "function", function: action }] }
      : { content: bodies.length === afterResume ? "上次写入需复核。" + "旧的冗长回复".repeat(1800) + "必须核对。" : "未改动任何文件。" };
    for (const [content, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, action ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: content, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  let app: ReturnType<typeof launch> | undefined;
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    app = launch(home);
    await app.rpc("settings.update", { patch: { approval: { policy: "always" } } });
    for (const [id, contextWindow] of [["resume-wide", 32768], ["resume-short", 8192]]) {
      await app.rpc("models.createLogicalModel", { id, displayName: id, contextWindow, capabilities: ["tool_use", "coding", "reasoning"] });
      await app.rpc("models.addEndpoint", { logicalModelId: id, providerType: "openai-compatible", baseUrl,
        actualModelName: id, apiKey: "fixture" });
    }
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "local", requirePlanApproval: true,
      preferredModelId: "resume-wide", strict: true, prompt: "只改导出模块，禁止上传。修改本地项目的 marker.md，禁止发布。" });
    const review = await app.wait(taskId, "plan.review_required");
    await app.rpc("approval.resolve", { approvalId: review.approvalId, approved: true });
    const pending = await app.wait(taskId, "approval.required", "fs.writeFile");
    if (applied) {
      expect(await app.rpc("approval.resolve", { approvalId: pending.approvalId, approved: true })).toEqual({ resolved: true });
      await expect.poll(() => bodies.length, { timeout: 10_000 }).toBe(beforeRestart);
      expect(bodies.at(-1)?.messages.some(m => m.role === "tool" && m.content.includes('"applied"'))).toBe(true);
      expect(fs.readFileSync(marker, "utf8")).toBe("DO_NOT_REPLAY");
    }
    await app.stop();
    if (applied) {
      // External Git activity between sessions must invalidate assumptions,
      // but an uncommitted index must not be changed by the probe.
      git("commit", "--allow-empty", "-qm", "later");
      git("add", "marker.md");
    }
    const savedIndex = fs.readFileSync(path.join(workspace, ".git", "index"));
    // A second identical write would change mtime even though the bytes match.
    fs.utimesSync(marker, 1_700_000_000, 1_700_000_000);
    const originalMtime = fs.statSync(marker).mtimeMs;
    app = launch(home);
    const replay = await app.rpc("task.events", { taskId, sinceSeq: 0 });
    expect(replay.checkpoint).toMatchObject({ status: "interrupted", completed: 0, total: 1, possibleChanges: true });
    expect(await app.rpc("approval.resolve", { approvalId: pending.approvalId, approved: true })).toEqual({ resolved: false });
    expect(bodies).toHaveLength(beforeRestart);
    expect(replay.checkpoint.totalChecks).toBe(0);
    expect(replay.checkpoint.appliedFileWrites).toBe(applied ? 1 : undefined);
    await app.rpc("task.followUp", { taskId, prompt: "只读检查，核对 marker.md，说明上次为什么停下。", preferredModelId: "resume-short", strict: true });
    const next = await app.wait(taskId, "plan.review_required");
    expect(next.approvalId).not.toEqual(review.approvalId);
    await app.rpc("approval.resolve", { approvalId: next.approvalId, approved: true });
    expect((await app.wait(taskId, "task.finished")).status).toBe("completed");
    expect(bodies).toHaveLength(afterResume);
    if (applied) expect(bodies.at(-1)?.messages.some(m => m.role === "tool" && m.content.includes("DO_NOT_REPLAY"))).toBe(true);
    for (const body of bodies.slice(beforeRestart)) {
      expect(body.model).toBe("resume-short");
      const text = body.messages.map(m => m.content).join("");
      expect(text).toMatch(/第 1 轮中断.*0\/1.*不.*重放/s);
      expect(text.includes("文件工具当时已写入 1 次")).toBe(applied);
      if (!applied) expect(text).toContain("过期");
      expect(text).toContain(applied ? "HEAD 与上轮开始时不同，暂存区与 HEAD 有差异" : "HEAD 与上轮开始时一致，暂存区与 HEAD 一致");
      expect(text).toContain("未核对工作区文件");
      expect(text).toContain("只改导出模块，禁止上传");
      expect(text).toContain("禁止发布");
      expect(text).toContain("只读检查");
      if (!applied || body !== bodies.at(-1)) expect(text).not.toContain("DO_NOT_REPLAY");
      expect(estimateContextTokens([body.messages, body.tools ?? [], body.response_format ?? null])).toBeLessThan(6554);
    }
    expect(bodies.at(-1)?.tools?.map(t => t.function.name)).not.toContain("fs_writeFile");
    // A third planned turn used to put 10k+ CJK characters in a single planner
    // message. Both the planner and the root executor must fit the actual wire.
    const after = app.cursor();
    await app.rpc("task.followUp", { taskId, prompt: "只读检查，概括当前进展和风险。" });
    const third = await app.wait(taskId, "plan.review_required", undefined, after);
    await app.rpc("approval.resolve", { approvalId: third.approvalId, approved: true });
    expect((await app.wait(taskId, "task.finished", undefined, after)).status).toBe("completed");
    expect(bodies).toHaveLength(afterResume + 2);
    for (const body of bodies.slice(afterResume)) {
      expect(body.model).toBe("resume-short");
      const text = body.messages.map(m => m.content).join("");
      expect(text).toContain("第 1 轮曾未完成");
      expect(text.includes("文件工具当时已写入 1 次")).toBe(applied);
      if (!applied) expect(text).toContain("过期");
      expect(text).toContain("概括当前进展和风险");
      expect(text).not.toContain("DO_NOT_REPLAY");
      expect(estimateContextTokens([body.messages, body.tools ?? [], body.response_format ?? null])).toBeLessThan(6554);
    }
    expect(fs.readFileSync(marker, "utf8")).toBe(applied ? "DO_NOT_REPLAY" : "untouched");
    expect(fs.statSync(marker).mtimeMs).toBe(originalMtime);
    expect(fs.readFileSync(path.join(workspace, ".git", "index"))).toEqual(savedIndex);
  } finally {
    await app?.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

test("桌面 stdio：真实附件上传，32K 转 8K，冷/热缓存、重启及同名换图逐次核对发送字节", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-chat-resume-"));
  const summaries: string[] = [];
  const streams: string[] = [];
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const raw = Buffer.concat(parts).toString();
    const { stream, model } = JSON.parse(raw);
    if (!stream) {
      summaries.push(raw);
      res.setHeader("content-type", "application/json").end(JSON.stringify({
        id: "summary", model, created: 1, object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "摘要编号:" + summaries.length + "." } }]
      }));
      return;
    }
    streams.push(raw);
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "结果待确认。" }, null], [{}, "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  let app = launch(home);
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    const baseUrl = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1";
    for (const [id, contextWindow] of [["large", 32768], ["small", 8192], ["tiny", 1024]]) {
      await app.rpc("models.createLogicalModel", { id, displayName: id, contextWindow, capabilities: ["vision"],
        fallbackIds: id === "tiny" ? ["large"] : [] });
      await app.rpc("models.addEndpoint", { logicalModelId: id, providerType: "openai-compatible", baseUrl,
        actualModelName: id, apiKey: "fixture" });
    }
    const gif = (red: number) => {
      const bytes = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
      bytes[16] = red;
      return bytes.toString("base64");
    };
    const images = [gif(10), gif(20), gif(30)];
    const attachments = [];
    for (const data of images) attachments.push(await app.rpc("attachment.upload", {
      name: "export.gif", mimeType: "image/gif", data
    }));
    expect(attachments.every(a => a.name === "export.gif")).toBe(true);
    const goal = "只改导出模块，禁止上传";
    const log = "旧日志片段".repeat(1500);
    const user = (content: string) => ({ role: "user", content });
    const large = { preferredModelId: "large", strict: true };
    const start = await app.chat({ ...large, messages: [user(goal), { role: "assistant", content: log }, user("对照 export.gif")],
      attachmentIds: [attachments[0].id, attachments[1].id] });
    const { sessionId } = start;
    expect(start.timing.contextEstimatedTokens).toBeGreaterThan(6554);
    const ageImages = async () => {
      // Move both pictures into the summarized prefix, not just the uncached tail.
      await app.chat({ ...large, sessionId, messages: [user("核对这一轮。")] });
      await app.chat({ ...large, sessionId, messages: [user("请保留原始约束。")] });
    };
    await ageImages();
    const check = async (prompt: string, expectedImage: number, hot: boolean) => {
      const count = summaries.length;
      const previous = streams.length;
      const { timing } = await app.chat({ sessionId, preferredModelId: "small", strict: true, messages: [user(prompt)] });
      expect(streams).toHaveLength(previous + 1);
      const wire = streams.at(-1)!;
      expect(JSON.parse(wire).model).toBe("small");
      expect(wire).toContain(goal);
      expect(wire).toContain(prompt);
      expect(wire).not.toContain("旧日志片段");
      expect(wire).toContain(images[0]);
      expect(wire).toContain(images[expectedImage]);
      expect(wire).not.toContain(images[expectedImage === 1 ? 2 : 1]);
      expect(wire).toContain("摘要编号:" + summaries.length + ".");
      expect(timing.contextWindow).toBe(8192);
      expect(timing.contextEstimatedTokens).toBeLessThan(6554);
      expect(timing.summaries).toBe(summaries.length - count);
      expect(timing.summaries === 0).toBe(hot);
      if (process.env.OCIRA_CONTEXT_TEST_METRICS === "1") {
        console.log({ summaries: timing.summaries, initial: start.timing.contextEstimatedTokens,
          projected: timing.contextEstimatedTokens, compactionMs: timing.compactionMs });
      }
    };
    await check("换模型继续", 1, false);
    await check("追加核对", 1, true);
    await app.stop();
    app = launch(home);
    await check("重启后继续", 1, false);
    const history = await app.rpc("chat.history", { sessionId });
    expect(history.messages[1].content).toBe(log);
    const original = history.messages[2];
    expect(original.images).toEqual(images.slice(0, 2).map(img => "data:image/gif;base64," + img));
    await app.chat({ ...large, sessionId, messageId: original.id, expectedLastId: history.messages.at(-1).id,
      messages: [user(original.content)], attachmentIds: [attachments[0].id, attachments[2].id] }, "chat.editMessage");
    await ageImages();
    await check("换模型继续", 2, false);
    await check("追加核对", 2, true);
    expect(summaries.every(raw => !images.some(image => raw.includes(image)))).toBe(true);
    // Both images alone exceed a pinned 1K window. The failed request may be
    // retried explicitly with fallback, not silently truncated or duplicated.
    const before = { summaries: summaries.length, streams: streams.length };
    const tiny = { sessionId, preferredModelId: "tiny", messages: [user("需要两张图，一起核对。")] };
    await expect(app.chat({ ...tiny, strict: true })).rejects.toThrow(/预算.*1024/);
    expect(summaries).toHaveLength(before.summaries);
    expect(streams).toHaveLength(before.streams);
    const retry = await app.chat({ ...tiny, strict: false, retry: true });
    expect(retry.timing.contextWindow).toBe(32768);
    expect(streams).toHaveLength(before.streams + 1);
    const retried = streams.at(-1)!;
    expect(JSON.parse(retried).model).toBe("large");
    expect(retried.match(/需要两张图，一起核对。/g)).toHaveLength(1);
    for (const value of [goal, images[0], images[2], log]) expect(retried).toContain(value);
    expect(retried).not.toContain(images[1]);
  } finally {
    await app.stop();
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

test("project turns survive restart without recalled context, empty chat and deleted sessions fail explicitly", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ocira-recall-")));
  const workspace = path.join(home, "project");
  fs.mkdirSync(workspace);
  const model = "recall-fixture";
  let answer = "FIRST_REPLY";
  const requests: string[] = [];
  const { relay, connect } = permissionModel(model, async (_, wire) => {
    requests.push(JSON.stringify(wire.messages));
    return undefined;
  }, () => answer);
  let app = launch(home, "single");
  try {
    const modelId = await connect(app);
    const { taskId } = await app.rpc("task.start", { workspace, isolation: "local", prompt: "请回复 FIRST_INPUT",
      modelChoice: { mode: "manual", modelId } });
    expect((await app.wait(taskId, "task.finished")).status).toBe("completed");
    const follow = async (prompt: string) => {
      const from = app.cursor();
      await app.rpc("task.followUp", { taskId, prompt });
      expect((await app.wait(taskId, "task.finished", undefined, from)).status).toBe("completed");
    };
    answer = "SECRET_REPLY";
    await follow("继续回答 SECRET_INPUT");
    expect(requests.at(-1)).toContain("FIRST_INPUT");
    await expect(app.rpc("task.recallTurn", { taskId, round: 2, expectedRound: 1 })).rejects.toThrow("已更新");
    await app.rpc("task.recallTurn", { taskId, round: 2, expectedRound: 2,
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq });
    await app.stop();
    app = launch(home, "single");
    for (const args of [{}, { tail: 200 }]) {
      const history = JSON.stringify(await app.rpc("task.events", { taskId, ...args }));
      expect(history).toContain("FIRST_REPLY");
      expect(history).not.toContain("SECRET_");
    }
    answer = "THIRD_REPLY";
    await follow("请回复 THIRD_INPUT");
    expect(requests.at(-1)).toContain("FIRST_INPUT");
    expect(requests.at(-1)).not.toContain("SECRET_");
    await app.rpc("task.recallTurn", { taskId, round: 1, expectedRound: 3,
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq });
    expect((await app.rpc("task.get", { taskId })).prompt).toBe("");
    answer = "NEW_REPLY";
    await follow("请回答 NEW_INPUT");
    expect(requests.at(-1)).not.toMatch(/FIRST_|SECRET_|THIRD_/);
    expect(requests.at(-1)).toContain("NEW_INPUT");
    const checkTitle = async (expected: string) => {
      const task = await app.rpc("task.get", { taskId });
      const list = await app.rpc("task.list", {});
      const activity = await app.rpc("project.activity", { projectPath: workspace, kind: "task" });
      expect(task.prompt).toBe("");
      expect(task.title).toContain(expected);
      expect(list.find((t: { id: string }) => t.id === taskId).title).toBe(task.title);
      expect(activity.items).toEqual([expect.objectContaining({ id: taskId, title: task.title })]);
      expect(activity.items[0]).not.toHaveProperty("firstPrompt");
    };
    await checkTitle("NEW_INPUT");
    const cursor = app.cursor();
    await app.rpc("task.editTurn", { taskId, round: 4, expectedRound: 4, prompt: "请回答 EDITED_INPUT",
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq });
    await app.wait(taskId, "task.finished", undefined, cursor);
    await checkTitle("EDITED_INPUT");
    await app.rpc("task.recallTurn", { taskId, round: 4, expectedRound: 4,
      lastSeq: (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq });
    expect((await app.rpc("task.get", { taskId })).title).toBeNull();

    const input = { preferredModelId: model, strict: true, projectPath: workspace,
      messages: [{ role: "user", content: "chat fixture" }] };
    const { sessionId } = await app.chat(input);
    await app.rpc("chat.deleteSession", { sessionId });
    const before = requests.length;
    await expect(app.chat({ ...input, sessionId })).rejects.toThrow("会话不存在");
    expect(requests).toHaveLength(before);
    answer = "   ";
    await expect(app.chat(input)).rejects.toThrow("没有返回回复内容");
  } finally {
    await app.stop();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45_000);

test("stale, repeated and archived edits cannot overwrite a project turn", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-turn-guard-"));
  const app = launch(home, "single");
  const { relay, connect } = permissionModel("guard-task", async () => undefined);
  try {
    const modelId = await connect(app);
    const { taskId } = await app.rpc("task.start", { workspace: home, isolation: "local", prompt: "原始问题",
      modelChoice: { mode: "manual", modelId } });
    await app.wait(taskId, "task.finished");
    const seq = async () => (await app.rpc("task.events", { taskId, tail: 1 })).events.at(-1).seq;
    const old = { taskId, round: 1, expectedRound: 1, lastSeq: await seq(), prompt: "新版问题" };
    const from = app.cursor();
    await app.rpc("task.followUp", { taskId, prompt: "必须保留的追问" });
    await app.wait(taskId, "task.finished", undefined, from);
    await expect(app.rpc("task.editTurn", old)).rejects.toThrow(/更新/);
    expect(JSON.stringify(await app.rpc("task.events", { taskId }))).toContain("必须保留的追问");
    await expect(app.rpc("task.editTurn", { ...old, expectedRound: 2, lastSeq: Number.MAX_SAFE_INTEGER })).rejects.toThrow(/更新/);
    const before = app.cursor();
    await app.rpc("task.editTurn", { ...old, expectedRound: 2, lastSeq: await seq() });
    await app.wait(taskId, "task.finished", undefined, before);
    expect(await app.rpc("task.get", { taskId })).toMatchObject({ title: "新版问题", prompt: "新版问题" });
    await expect(app.rpc("task.editTurn", old)).rejects.toThrow(/更新/);
    const current = { ...old, lastSeq: await seq() };
    await app.rpc("task.archive", { taskId });
    await expect(app.rpc("task.editTurn", current)).rejects.toThrow(/归档/);
  } finally { await app.stop(); relay.close(); fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("chat replacement validates before truncation, binds the exact suffix and blocks orphan replies", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-chat-guard-"));
  const app = launch(home, "single");
  const model = "guard-chat";
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  let answer = "回答";
  let sent: Wire["messages"] = [];
  const { relay, connect } = permissionModel(model, async (last, wire) => {
    sent = wire.messages;
    if (last.content === "hold") await gate;
    return undefined;
  }, () => answer);
  try {
    await connect(app);
    const input = (content: string) => ({ preferredModelId: model, strict: true, messages: [{ role: "user", content }] });
    const { sessionId } = await app.chat(input("original"));
    const history = async () => (await app.rpc("chat.history", { sessionId })).messages;
    const rows = await history();
    const target = { sessionId, messageId: rows[0].id, expectedLastId: rows[1].id };
    await expect(app.rpc("chat.recallMessage", { ...target, forEdit: true })).rejects.toThrow();
    await expect(app.rpc("chat.editMessage", { ...target, ...input("rejected"), attachmentIds: ["missing"] })).rejects.toThrow(/附件/);
    await expect(app.rpc("chat.recallMessage", { ...target, messageId: rows[1].id })).rejects.toThrow();
    expect(await history()).toEqual(rows);
    answer = "";
    await expect(app.chat({ ...target, ...input("empty") }, "chat.editMessage")).rejects.toThrow();
    expect(await history()).toEqual(rows);
    answer = "新回答";
    await app.chat({ ...target, ...input("edited") }, "chat.editMessage");
    expect(sent.filter(row => row.role === "user").map(row => row.content)).toEqual(["edited"]);
    expect((await history())[0].content).toBe("edited");
    await expect(app.rpc("chat.recallMessage", { ...target, expectedLastId: (await history()).at(-1).id })).rejects.toThrow();
    const current = await history();
    await app.rpc("chat.send", { sessionId, ...input("hold") });
    const live = (await history()).at(-1).id;
    await expect(app.rpc("chat.recallMessage", { sessionId, messageId: live, expectedLastId: live })).rejects.toThrow(/回复/);
    unblock();
    for (let i = 0; i < 100 && (await history()).at(-1).id === live; i++) await new Promise(resolve => setTimeout(resolve, 25));
    await expect(app.rpc("chat.recallMessage", {sessionId, messageId: current[0].id, expectedLastId: current[1].id})).rejects.toThrow(/更新/);
    await app.rpc("chat.recallMessage", { sessionId, messageId: live, expectedLastId: (await history()).at(-1).id });
    expect(await history()).toEqual(current);
  } finally { unblock(); await app.stop(); relay.close(); fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("group edits invalidate only their own replies, retain receipts, and refuse quoted sources", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-group-changes-"));
  const app = launch(home, "single");
  const model = "group-changes";
  const { relay, connect } = permissionModel(model, async () => undefined);
  try {
    await connect(app);
    const { id: botId } = await app.rpc("bot.create", { name: "Editor", preferredModelId: model });
    const { id: groupId } = await app.rpc("group.create", { name: "A", memberIds: [botId], projectPath: home });
    const rows = async () => (await app.rpc("group.messages", { groupId })).messages;
    const send = async (content: string, requestId: string, replyToId?: number) => {
      const { messageId } = await app.rpc("group.send", { groupId, requestId, content, mode: "chat", replyToId });
      for (let i = 0; i < 150; i++) {
        const response = (await rows()).find((m: any) => m.meta?.replyToId === messageId && m.sender === "bot");
        if (response) return { messageId, responseId: response.id };
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(JSON.stringify(await rows()));
    };
    const first = await send("讨论 OG_TEXT", "send_one");
    const other = await send("讨论 OTHER_TEXT", "send_two");
    const target = { groupId, messageId: first.messageId, revision: 1 };
    const edit = { ...target, action: "edit", content: "开始执行 NEW_TEXT" };
    await app.rpc("group.changeMessage", edit);
    await expect(app.rpc("group.changeMessage", edit)).rejects.toThrow("更新");
    expect(await app.rpc("group.send", { groupId, content: "讨论 OG_TEXT", mode: "chat", requestId: "send_one" }))
      .toMatchObject({ duplicated: true, messageId: first.messageId });
    expect((await rows()).find((m: any) => m.id === first.responseId)).toMatchObject({ content: "", meta: { editState: "superseded" } });
    await app.rpc("group.changeMessage", { ...target, action: "recall", revision: 2 });
    const messages = await rows();
    expect(JSON.stringify(messages)).not.toMatch(/OG_TEXT|NEW_TEXT/);
    expect(messages.find((m: any) => m.id === other.messageId).content).toContain("OTHER_TEXT");
    await send("接着讨论", "send_three", other.responseId);
    await expect(app.rpc("group.changeMessage", { groupId, messageId: other.messageId, action: "recall", revision: 1 }))
      .rejects.toThrow("引用");
    await expect(app.rpc("group.changeMessage", { ...target, messageId: other.responseId, action: "recall" })).rejects.toThrow();
    await expect(app.rpc("group.send", { groupId, replyToId: first.messageId, content: "stale" })).rejects.toThrow("引用");
    await expect(app.rpc("group.share", { groupId, projectPath: home, memberIds: [], requestId: "changed", content: "test" })).rejects.toThrow("成员");
    await app.rpc("group.share", { groupId, projectPath: home, memberIds: [botId], requestId: "share_1", content: "立即开工" });
    await expect(app.rpc("group.share", { groupId, projectPath: home + "-other", content: "test" })).rejects.toThrow("项目");
    expect(await app.rpc("task.list", { includeGroupTasks: true })).toEqual([]);
  } finally { await app.stop(); relay.close(); fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);

test("project activity pages through live task, group and private chat IDs without crossing scopes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-project-activity-"));
  const app = launch(home, "single");
  const model = "activity";
  const { relay, connect } = permissionModel(model, async () => undefined);
  try {
    const modelId = await connect(app);
    const path = (await app.rpc("project.add", { path: home })).path;
    const { id: botId } = await app.rpc("bot.create", { name: "Activity", preferredModelId: model, projectPath: path });
    const { id: groupId } = await app.rpc("group.create", { name: "Local", memberIds: [botId], projectPath: path });
    await app.rpc("group.botChat.open", { groupId, botId });
    const input = { preferredModelId: model, messages: [{ role: "user", content: "hello" }] };
    const { sessionId } = await app.chat({ ...input, botId, projectPath: path });
    await app.chat(input);
    const { taskId } = await app.rpc("task.start", { workspace: path, isolation: "local", prompt: "project",
      modelChoice: { mode: "manual", modelId } });
    await app.wait(taskId, "task.finished");
    const read = (before?: unknown) => app.rpc("project.activity", { projectPath: path, limit: 1, before });
    const one = await read();
    const two = await read(one.next);
    const three = await read(two.next);
    expect(three.next).toBeUndefined();
    const items = [...one.items, ...two.items, ...three.items];
    expect(items.map(item => item.id).sort()).toEqual([taskId, sessionId, groupId].sort());
    expect(items.find(item => item.kind === "chat")).toMatchObject({ botId, id: sessionId });
    await app.rpc("task.archive", { taskId });
    expect((await app.rpc("project.activity", { projectPath: path, kind: "task" })).items).toEqual([]);
    await expect(app.rpc("project.activity", { projectPath: home + "-other" })).rejects.toThrow("未登记");
  } finally { await app.stop(); relay.close(); fs.rmSync(home, { recursive: true, force: true }); }
}, 30_000);
