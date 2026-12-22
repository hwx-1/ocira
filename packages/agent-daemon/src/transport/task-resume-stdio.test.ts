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
import { estimateContextTokens } from "../model-pool/context-compaction.js";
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
  async function chat(input: object) {
    const from = events.length;
    const { sessionId, chatId } = await rpc("chat.send", input);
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
function permissionModel(model: string, respond: (last: Wire["messages"][number]) =>
  Promise<{ name: string; arguments: string } | undefined>) {
  let step = 0;
  const relay = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const parts: Buffer[] = [];
    for await (const chunk of req) parts.push(Buffer.from(chunk));
    const wire = JSON.parse(Buffer.concat(parts).toString()) as Wire;
    const last = wire.messages.at(-1)!;
    const call = await respond(last);
    const delta = call ? { tool_calls: [{ id: "step-" + ++step + call.name, index: 0, type: "function", function: call }] }
      : { content: "已核对配置。" };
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
    await app.rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl, actualModelName: model, apiKey: "fixture" });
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
    await app.rpc("task.editTurn", { taskId, round: 3, prompt: "只读核对设置。" });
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
    await app.rpc("chat.recallMessage", { sessionId, messageId: original.id, forEdit: true });
    await app.chat({ ...large, sessionId, messages: [user(original.content)], attachmentIds: [attachments[0].id, attachments[2].id] });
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
