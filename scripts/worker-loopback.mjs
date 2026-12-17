#!/usr/bin/env node
/**
 * worker-loopback.mjs — worker 体系（一期）端到端联调。
 *
 * 自起隔离的 agent-daemon + 进程内 OpenAI-compatible mock 模型，验证：
 * Bot 单聊、独立任务审批与自动化向单聊或群聊交付；
 * 群聊派发 → 每 bot 一个 worker（强制独立 worktree）→ 指令队列（追加 / requestId 幂等）
 * → 覆盖改写（作废排队与执行中指令、审计留痕、自动接上新回合）→ 游标读取 → wait
 * → 最小邮箱（worker_done / question / reply / requestShow）→ 打断与恢复 → 生命周期
 * → followUp 转发 → Run 失败隔离 → CLI 显式验收。
 *
 * 运行：在仓库根目录构建协议 SDK 后执行 node scripts/worker-loopback.mjs
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireDaemon = createRequire(path.join(ROOT, "packages/agent-daemon/package.json"));
const { WebSocket } = requireDaemon("ws");
const Database = requireDaemon("better-sqlite3");
const loader = pathToFileURL(requireDaemon.resolve("tsx")).href;
await import(loader);
const { windowsTestHome } = await import("../packages/agent-daemon/src/testing/windows-environment.ts");

const DAEMON_PORT = Number(process.env.LOOPBACK_DAEMON_PORT ?? 9540);
const MOCK_PORT = Number(process.env.LOOPBACK_MOCK_PORT ?? 9740);
const DAEMON_WS = `ws://127.0.0.1:${DAEMON_PORT}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-worker-"));
const HOME = path.join(TMP, "daemon-home");
const DB_PATH = path.join(HOME, "agent-daemon.db");
const EXPERTS_DIR = path.join(HOME, "experts");
const PROJECT = path.join(TMP, "project");
const DAEMON_LOG = path.join(TMP, "daemon.log");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- mock 模型（OpenAI-compatible）

let mockDelayMs = 0;
let lastStreamingMessages = [];
const mockServer = http.createServer((req, res) => {
  if (req.url?.startsWith("/__control")) {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      try {
        mockDelayMs = Number(JSON.parse(body || "{}").delayMs ?? 0);
      } catch {
        /* ignore */
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ delayMs: mockDelayMs }));
    });
    return;
  }
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      /* ignore */
    }
    if (body.stream && Array.isArray(body.messages)) lastStreamingMessages = body.messages;
    console.log(`[mock] ${req.method} ${req.url} stream=${Boolean(body.stream)} tools=${(body.tools ?? []).length} delay=${mockDelayMs}`);
    // 联调用：指令里带 FORCE_FAIL 时直接回 500，让节点失败以验证重试链与熔断
    if (raw.includes("FORCE_FAIL")) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "forced failure", type: "server_error" } }));
      console.log("[mock] 强制失败响应");
      return;
    }
    const delay = mockDelayMs;
    await sleep(delay);
    // 只看响应侧是否已结束 / 连接已断（请求体读完后 req.destroyed 可能为 true，不能用来判断客户端是否还在）
    if (res.writableEnded || res.destroyed) {
      console.log("[mock] 客户端已断开，放弃响应");
      return;
    }
    const created = Math.floor(Date.now() / 1000);
    if (body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created,
          model: "mock-coder",
          choices: [{ index: 0, delta, finish_reason: finish }]
        })}\n\n`;
      res.write(chunk({ role: "assistant", content: "mock " }));
      res.write(chunk({ content: "done" }));
      res.write(chunk({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      console.log("[mock] SSE 响应完成");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        created,
        model: "mock-coder",
        choices: [{ index: 0, message: { role: "assistant", content: "mock done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    );
  });
});
await new Promise((resolve) => mockServer.listen(MOCK_PORT, "127.0.0.1", resolve));

// ---------------------------------------------------------------- 隔离环境

fs.mkdirSync(HOME, { recursive: true });
fs.cpSync(path.join(ROOT, "packages/agent-daemon/experts"), EXPERTS_DIR, { recursive: true });
fs.mkdirSync(PROJECT, { recursive: true });
fs.writeFileSync(path.join(PROJECT, "README.md"), "# worker loopback\n");
const git = (args, cwd = PROJECT) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
git(["init", "-q"]);
git(["config", "user.email", "loopback@example.com"]);
git(["config", "user.name", "loopback"]);
git(["add", "-A"]);
git(["commit", "-q", "-m", "init"]);

// 直接启动引擎以便准确核对 PID 和退出状态，且不继承开发机凭据。
let daemon;
function startDaemon() {
  const child = spawn(process.execPath, ["--import", loader, "src/index.ts"], {
    cwd: path.join(ROOT, "packages/agent-daemon"),
    windowsHide: true,
    env: {
      PATH: process.env.PATH, HOME: TMP, TMPDIR: TMP, ...windowsTestHome(TMP),
      LANG: process.env.LANG, NODE_ENV: "test",
      MYAGENT_HOME: HOME,
      DAEMON_DB_PATH: DB_PATH,
      EXPERTS_DIR,
      DAEMON_HOST: "127.0.0.1",
      DAEMON_PORT: String(DAEMON_PORT),
      BOT_WEBHOOK_ENABLED: "0",
      APPROVAL_TIMEOUT_MS: "5000",
      // 只验证 Run 层的任务执行次数，关闭节点级修复。
      DAG_MAX_FIX_RETRIES: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const stream = fs.createWriteStream(DAEMON_LOG, { flags: "a" });
  child.stdout.pipe(stream, { end: false });
  child.stderr.pipe(stream, { end: false });
  const closed = new Promise(resolve => child.once("close", () => stream.end(resolve)));
  daemon = { child, closed };
}

async function stopDaemon() {
  if (!daemon) return;
  const { child, closed } = daemon;
  if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
    daemon = undefined;
  }
}

async function waitForHealth() {
  for (let i = 0; i < 120; i++) {
    const { child } = daemon;
    if (child.exitCode !== null || child.signalCode) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${DAEMON_PORT}/health`);
      if (res.ok && (await res.json()).pid === child.pid) return true;
    } catch {
      /* 还没起来 */
    }
    await sleep(400);
  }
  return false;
}

// 先起一次建表。等待引擎释放文件锁后再写入临时模型数据。
startDaemon();
if (!(await waitForHealth())) {
  await stopDaemon();
  throw new Error(`daemon 未能启动，日志在 ${DAEMON_LOG}`);
}
await stopDaemon();
{
  const db = new Database(DB_PATH);
  const now = Date.now();
  db.prepare(
    "INSERT OR REPLACE INTO logical_models (id, display_name, capabilities, context_window, fallback_ids, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  ).run("mock-model", "Mock Model", JSON.stringify(["coding", "reasoning", "tool_use", "structured_output"]), 128000, "[]", now);
  db.prepare(
    "INSERT OR REPLACE INTO model_endpoints (endpoint_id, logical_model_id, provider_type, base_url, actual_model_name, api_key, weight, enabled, extra_config, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("ep-mock-model", "mock-model", "openai-compatible", `http://127.0.0.1:${MOCK_PORT}/v1`, "mock-coder", "test", 10, 1, null, now);
  db.close();
}
startDaemon();
if (!(await waitForHealth())) {
  await stopDaemon();
  throw new Error(`daemon 重启失败，日志在 ${DAEMON_LOG}`);
}

// ---------------------------------------------------------------- RPC 客户端

function daemonClient() {
  const ws = new WebSocket(DAEMON_WS);
  const pending = new Map();
  const events = [];
  let seq = 0;
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "daemon.event" && msg.params) events.push(msg.params);
  });
  const ready = new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      // 防御：RPC 无响应时快速失败，避免联调脚本无限挂起
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new Error(`RPC 超时（120s）：${method} ${JSON.stringify(params).slice(0, 200)}`));
      }, 120_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  return { ws, ready, request, events };
}

const client = daemonClient();
await client.ready;

async function poll(fn, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

async function expectError(name, method, params, code) {
  try {
    await client.request(method, params);
    check(name, false, "预期报错但成功");
  } catch (err) {
    check(name, err.code === code, `code=${err.code} message=${err.message}`);
  }
}

// 不消费无关审批。每一步只接受本次测试创建的任务、动作和内容。
async function pendingApproval(taskId, action, matches) {
  if (!taskId) throw new Error(`找不到 ${action} 审批对应的任务`);
  const found = await poll(async () => (await client.request("approval.list")).find(item =>
    item.taskId === taskId && item.actionType === action && matches(item.payload)
  ));
  if (!found) throw new Error(`未收到预期的 ${action} 审批，任务 ${taskId}`);
  return found;
}

async function approve({ approvalId }) {
  const result = await client.request("approval.resolve", { approvalId, approved: true });
  if (!result.resolved) throw new Error(`审批已失效 ${approvalId}`);
}

let exitCode = 0;
try {
  // ---------------------------------------------------------------- 基础环境
  const experts = await client.request("experts.list");
  check("专家目录可用", Array.isArray(experts) && experts.length > 0, `count=${experts?.length}`);
  const expertId = experts[0].id;

  const bot = await client.request("bot.create", {
    name: "LoopBot",
    avatar: "🧪",
    expertId,
    persona: "联调用机器人",
    preferredModelId: "mock-model"
  });
  const group = await client.request("group.create", {
    name: "worker 联调群",
    projectPath: PROJECT,
    isolation: "worktree",
    memberIds: [bot.id]
  });
  check("机器人与群创建成功", Boolean(bot.id && group.id), `bot=${bot.id} group=${group.id}`);

  // ---------------------------------------------------------------- Bot 单聊、任务与自动化交付
  await client.request("bot.files.save", { botId: bot.id, file: "MEMORY.md", content: "BOT_LOOPBACK_MEMORY" });
  const chat = await client.request("chat.send", {
    botId: bot.id, requestId: "bot-chat-1", messages: [{ role: "user", content: "讨论键盘导航" }]
  });
  const chatReply = await poll(() => client.events.find((e) => e.type === "chat.done" && e.chatId === chat.chatId), 10_000);
  const chatSystem = lastStreamingMessages.find((m) => m.role === "system")?.content;
  check("Bot 单聊使用 SOUL 和 MEMORY，并关联流请求", chatReply?.requestId === "bot-chat-1" &&
    chatSystem?.includes("联调用机器人") && chatSystem?.includes("BOT_LOOPBACK_MEMORY"));
  const normalChats = await client.request("chat.sessions");
  const botChats = await client.request("chat.sessions", { botId: bot.id });
  check("普通对话与 Bot 会话列表隔离", !normalChats.some((s) => s.id === chat.sessionId) && botChats.some((s) => s.id === chat.sessionId));
  try {
    await client.request("chat.send", { sessionId: chat.sessionId, messages: [{ role: "user", content: "普通对话越过 Bot 范围" }] });
    check("Bot 会话只能以其身份继续", false);
  } catch (err) {
    check("Bot 会话只能以其身份继续", err.message.includes("其他对话"));
  }
  const reconnected = daemonClient();
  try {
    await reconnected.ready;
    const resumed = await reconnected.request("chat.send", {
      botId: bot.id, sessionId: chat.sessionId, messages: [{ role: "user", content: "继续讨论焦点顺序" }]
    });
    const resumedReply = await poll(() => reconnected.events.find((e) => e.type === "chat.done" && e.chatId === resumed.chatId), 10_000);
    check("重新连接后可按原 Bot 会话续聊", Boolean(resumedReply) && resumed.sessionId === chat.sessionId &&
      lastStreamingMessages.some((message) => message.content === "讨论键盘导航"));
  } finally {
    reconnected.ws.close();
  }

  const directTask = await client.request("bot.task.create", {
    botId: bot.id, sessionId: chat.sessionId, projectPath: PROJECT, prompt: "检查键盘导航回归"
  });
  const pendingPlan = await pendingApproval(directTask.taskId, "plan.review", payload => payload.round === 1);
  const approvalChat = await client.request("chat.history", { sessionId: chat.sessionId });
  const pendingWorker = (await client.request("worker.show", { workerId: directTask.workerId })).worker;
  check("Bot 无须创建自动化即可派发，审批前不建工作树",
    Boolean(pendingPlan) && !pendingWorker.worktreePath &&
    approvalChat.messages.some((m) => m.task?.id === directTask.taskId && m.task.status === "waiting_approval"));
  await approve(pendingPlan);
  const resultChat = await poll(async () => {
    const { messages } = await client.request("chat.history", { sessionId: chat.sessionId });
    return messages.find((m) => m.task?.id === directTask.taskId && m.task.status === "completed");
  }, 10_000);
  check("Bot 同一会话中显示执行结果", resultChat?.task.result?.includes("mock done"));

  const personalAuto = (await client.request("bot.automation.create", {
    botId: bot.id, name: "对话巡检", prompt: "生成检查结果", triggerType: "manual", projectPath: PROJECT
  })).automation;
  const personalRun = (await client.request("bot.automation.runNow", { automationId: personalAuto.id })).run;
  const runChat = (await client.request("chat.sessions", { botId: bot.id })).find((s) => s.title === personalAuto.name);
  const runHistory = runChat && await client.request("chat.history", { sessionId: runChat.id });
  check("单聊自动化建立关联任务的会话", runHistory?.messages.some((m) => m.task?.id === personalRun.taskId));
  await client.request("bot.run.cancel", { runId: personalRun.id });

  const groupAuto = (await client.request("bot.automation.create", {
    botId: bot.id, name: "群内巡检", prompt: "检查项目", triggerType: "manual", groupId: group.id
  })).automation;
  const groupRun = (await client.request("bot.automation.runNow", { automationId: groupAuto.id })).run;
  const { messages: roomHistory } = await client.request("group.messages", { groupId: group.id });
  check("群聊自动化使用群项目并写入群消息", groupAuto.groupId === group.id && groupRun.projectPath === group.projectPath &&
    roomHistory.some((m) => m.taskId === groupRun.taskId && m.meta?.runId === groupRun.id));
  const groupPlan = await pendingApproval(groupRun.taskId, "plan.review", payload => payload.round === 1);
  await approve(groupPlan);
  const groupResult = await poll(async () => (await client.request("group.messages", { groupId: group.id })).messages
    .find((message) => message.kind === "result" && message.taskId === groupRun.taskId), 10_000);
  check("群聊自动化交付任务结果", groupResult?.meta?.result?.includes("mock done"));
  const groupRoom = await client.request("group.create", { name: "路由检验", projectPath: PROJECT, memberIds: [bot.id] });
  const pausedBot = await client.request("bot.create", { name: "LoopBot QA", expertId, enabled: false });
  await client.request("group.addMember", { groupId: groupRoom.id, botId: pausedBot.id });
  try {
    await client.request("group.send", { groupId: groupRoom.id, content: "@LoopBot QA 请检查" });
    check("群聊 @ 暂停的 Bot 不会误派发给同名前缀 Bot", false);
  } catch (err) {
    check("群聊 @ 暂停的 Bot 不会误派发给同名前缀 Bot", err.message.includes("已暂停"));
  }

  // ---------------------------------------------------------------- 派发：每 bot 一个 worker + 独立 worktree
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delayMs: 3000 })
  });
  const sent = await client.request("group.send", { groupId: group.id, content: "第 1 轮：写一份说明" });
  const dispatch = sent.dispatches[0];
  check("group.send 为 bot 建立 worker", Boolean(dispatch?.workerId), JSON.stringify(dispatch));
  const workerId = dispatch.workerId;

  const workers = await client.request("worker.list", { groupId: group.id, includeReleased: true });
  const initial = workers.find(w => w.id === workerId);
  check("worker.list 返回该 worker", Boolean(initial), `state=${initial?.state} round=${initial?.round}`);
  const taskId = dispatch.taskId;
  const plan = round => pendingApproval(taskId, "plan.review", payload => payload.round === round);
  const firstPlan = await plan(1);
  const before = (await client.request("worker.show", { workerId })).worker;
  check("群任务审批前不创建工作树", before.state === "awaiting_approval" && !before.worktreePath && !before.branchName);
  await client.request("worker.keepOpen", { workerId, keepOpen: true });
  await approve(firstPlan);
  const worker = await poll(async () => {
    const { worker } = await client.request("worker.show", { workerId });
    return worker.worktreePath && worker.state === "running" ? worker : null;
  });
  check("worker 强制独立 worktree", Boolean(worker?.worktreePath) && fs.existsSync(worker.worktreePath), worker?.worktreePath);
  const branches = git(["branch", "--list", worker?.branchName ?? "___"]);
  check("worker 分支已创建", branches.includes(worker?.branchName ?? "___"), worker?.branchName);
  check(
    "worker.created 事件已广播",
    client.events.some((e) => e.type === "worker.created" && e.worker?.id === workerId)
  );

  // ---------------------------------------------------------------- 指令队列：追加 + requestId 幂等
  const first = await client.request("worker.instruct", { workerId, prompt: "第 2 轮：补充细节", requestId: "req-1" });
  const dup = await client.request("worker.instruct", { workerId, prompt: "第 2 轮：补充细节", requestId: "req-1" });
  check("追加指令入队", first.instruction?.state === "queued" && first.duplicated === false, `id=${first.instruction?.id}`);
  check("requestId 幂等（重复提交不产生新指令）", dup.duplicated === true && dup.instruction.id === first.instruction.id);

  // ---------------------------------------------------------------- 覆盖改写：作废排队 + 打断执行中 + 审计
  const override = await client.request("worker.override", {
    workerId,
    prompt: "第 2 轮：改成先写测试",
    reason: "联调覆盖"
  });
  check("覆盖改写作废排队与执行中指令", override.overriddenIds.length >= 2 && override.interrupted === true, JSON.stringify(override.overriddenIds));
  const showAfterOverride = await client.request("worker.show", { workerId });
  const overridden = showAfterOverride.instructions.filter((i) => i.state === "overridden");
  const overrideAudit = showAfterOverride.audit.filter((a) => a.action === "override");
  check("被覆盖指令状态为 overridden", overridden.length >= 2, `count=${overridden.length}`);
  check(
    "覆盖审计保留原文与新指令",
    overrideAudit.some((a) => a.originalPrompt && a.newPrompt === "第 2 轮：改成先写测试" && a.reason === "联调覆盖"),
    `audit=${overrideAudit.length}`
  );

  const round2 = await poll(async () => {
    const show = await client.request("worker.show", { workerId });
    return show.worker.round >= 2 ? show : null;
  });
  check("覆盖后自动接上新回合", Boolean(round2), `round=${round2?.worker?.round}`);
  await approve(await plan(2));
  // 后续回合用短延迟，避免联调等待
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delayMs: 200 })
  });

  const dumpTranscript = async (label) => {
    const read = await client.request("worker.read", { workerId, cursor: 0, limit: 500 });
    console.log(`---- 转录尾部（${label}）----`);
    for (const item of read.items.slice(-10)) {
      console.log(`#${item.cursor} ${item.type}: ${String(item.text).slice(0, 300).replace(/\n/g, " ⏎ ")}`);
    }
    console.log("----");
  };

  // ---------------------------------------------------------------- 读取：转录 + 游标
  const read1 = await client.request("worker.read", { workerId, cursor: 0, limit: 200 });
  check("worker.read 返回转录", read1.source === "transcript" && read1.items.length > 0, `items=${read1.items.length} next=${read1.nextCursor}`);
  const read2 = await client.request("worker.read", { workerId, cursor: read1.nextCursor, limit: 200 });
  check(
    "游标增量不重复",
    read2.items.every((i) => i.cursor > read1.nextCursor),
    `items=${read2.items.length}`
  );

  // ---------------------------------------------------------------- wait
  const waited = await client.request("worker.wait", { workerId, for: "turn_complete", timeoutMs: 20_000 });
  check("worker.wait 等待指定回合完成", waited.outcome === "turn_complete" && waited.round === 2, `outcome=${waited.outcome} state=${waited.state}`);
  if (waited.outcome === "timed_out") await dumpTranscript("wait 超时");

  // ---------------------------------------------------------------- 最小邮箱：worker_done / reply / requestShow
  const mailbox = await poll(async () => {
    const res = await client.request("mailbox.check", { to: "coordinator", workerId });
    return res.messages.some((m) => m.type === "worker_done") ? res : null;
  });
  const doneMsg = mailbox?.messages.find((m) => m.type === "worker_done");
  check("回合结束自动投递 worker_done", Boolean(doneMsg), doneMsg?.subject);
  if (!doneMsg) {
    await dumpTranscript("worker_done 缺失");
    throw new Error("worker_done 未投递，后续用例依赖它");
  }

  const requestState1 = await client.request("mailbox.requestShow", { requestId: doneMsg.requestId });
  check("requestShow 命中为 pending", requestState1.state === "pending", requestState1.state);
  const replied = await client.request("mailbox.reply", { id: doneMsg.id, body: "收到，继续" });
  check("mailbox.reply 标记已处理", replied.replied === true && replied.originalId === doneMsg.id);
  const requestState2 = await client.request("mailbox.requestShow", { requestId: doneMsg.requestId });
  check("requestShow 处理后为 completed", requestState2.state === "completed", requestState2.state);
  const requestState3 = await client.request("mailbox.requestShow", { requestId: "no-such-request" });
  check("requestShow 未命中为 absent", requestState3.state === "absent", requestState3.state);

  // ---------------------------------------------------------------- 打断与恢复
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delayMs: 3000 })
  });
  await client.request("worker.instruct", { workerId, prompt: "第 3 轮：会被打断" });
  await approve(await plan(3));
  const running = await poll(async () => {
    const show = await client.request("worker.show", { workerId });
    return show.worker.state === "running" ? show : null;
  }, 10_000);
  check("新回合已开跑", Boolean(running), `state=${running?.worker?.state}`);
  const interrupted = await client.request("worker.interrupt", { workerId, reason: "联调打断" });
  check("interrupt 打断当前回合并暂停队列", interrupted.interrupted === true && interrupted.paused === true);
  const afterInterrupt = await poll(async () => {
    const show = await client.request("worker.show", { workerId });
    return show.worker.state !== "running" && show.worker.state !== "queued" ? show : null;
  }, 15_000);
  check("打断后停在 interrupted 且不再自动续跑", afterInterrupt?.worker?.state === "interrupted", afterInterrupt?.worker?.state);
  await fetch(`http://127.0.0.1:${MOCK_PORT}/__control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ delayMs: 200 })
  });
  await client.request("worker.instruct", { workerId, prompt: "第 4 轮：恢复执行" });
  const resumed = await poll(async () => {
    const show = await client.request("worker.show", { workerId });
    return show.worker.round >= 4 ? show : null;
  }, 15_000);
  check("instruct 恢复队列并续跑", Boolean(resumed), `round=${resumed?.worker?.round}`);
  await approve(await plan(4));
  // ---------------------------------------------------------------- followUp 转发
  const forwarded = await client.request("task.followUp", { taskId: worker.taskId ?? dispatch.taskId, prompt: "第 5 轮：走 followUp" });
  check("task.followUp 转发到 worker 指令队列", forwarded.forwarded === true && forwarded.workerId === workerId, JSON.stringify(forwarded));
  await approve(await plan(5));

  // ---------------------------------------------------------------- 邮箱：类型与幂等（二期完整邮箱）
  const statusMsg = await client.request("mailbox.send", { workerId, to: "coordinator", type: "status", body: "进度同步" });
  check("status 类型可投递且不唤醒", statusMsg.messages?.[0]?.type === "status" && statusMsg.messages.length === 1);
  const question = await client.request("mailbox.send", { workerId, to: "coordinator", type: "question", body: "需要确认目录结构吗？", requestId: "q-1" });
  check("question 投递成功", question.messages?.[0]?.type === "question" && question.duplicated === false);
  const questionDup = await client.request("mailbox.send", { workerId, to: "coordinator", type: "question", body: "需要确认目录结构吗？", requestId: "q-1" });
  check("邮箱 requestId 幂等（按收件地址）", questionDup.duplicated === true && questionDup.messages[0].id === question.messages[0].id);

  // ---------------------------------------------------------------- 屏幕帧读取：仅 cli 运行时提供
  await expectError("内置运行时没有屏幕帧", "worker.read", { workerId, source: "screen" }, -32603);

  // ---------------------------------------------------------------- 生命周期：stop / abandon / release
  const sent2 = await client.request("group.send", { groupId: group.id, content: "第二个 worker：生命周期" });
  const worker2 = sent2.dispatches[0].workerId;
  await client.request("worker.keepOpen", { workerId: worker2, keepOpen: true });
  const stopped = await client.request("worker.stop", { workerId: worker2, reason: "联调停止" });
  check("worker.stop 取消排队并打断回合", stopped.stopped === true, JSON.stringify(stopped));

  const abandoned = await client.request("worker.abandon", { workerId: worker2, reason: "联调放弃" });
  check("worker.abandon 释放 worker", abandoned.abandoned === true);
  const workersAfter = await client.request("worker.list", { groupId: group.id, includeReleased: true });
  const w2 = workersAfter.find((w) => w.id === worker2);
  check("放弃后状态为 released", w2?.state === "released", w2?.state);

  // 关掉 keepOpen 且队列清空 → 默认语义自动释放
  await client.request("worker.keepOpen", { workerId, keepOpen: false });
  const autoReleased = await poll(async () => {
    const show = await client.request("worker.show", { workerId });
    return show.worker.state === "released" ? show : null;
  }, 15_000);
  check("队列清空且未 keepOpen 时自动释放", Boolean(autoReleased), autoReleased?.worker?.state);

  const released = await client.request("worker.release", { workerId: worker2 });
  check("已释放 worker 再次 release 幂等（返回 released）", released.workerId === worker2);

  // ---------------------------------------------------------------- 跨任务 Run / Task DAG（二期阶段 1）
  const run = await client.request("run.create", { objective: "联调 DAG：先 A 后 B", projectPath: PROJECT });
  check("run.create 返回 Run", Boolean(run.id) && run.status === "active", `run=${run.id}`);

  const taskA = await client.request("run.taskCreate", { runId: run.id, spec: "任务 A：写说明", preferredModelId: "mock-model" });
  const taskB = await client.request("run.taskCreate", { runId: run.id, spec: "任务 B：依赖 A", deps: [taskA.id], preferredModelId: "mock-model" });
  check("无依赖任务立即派发", taskA.status === "dispatched" && Boolean(taskA.workerId), `A=${taskA.status} worker=${taskA.workerId}`);
  check("有依赖任务保持 pending", taskB.status === "pending", `B=${taskB.status}`);

  const dagDone = await poll(async () => {
    const d = await client.request("run.taskList", { runId: run.id });
    return d.tasks.every((t) => t.status === "completed") ? d : null;
  }, 40_000);
  check(
    "依赖满足后自动派发并全部完成",
    Boolean(dagDone),
    dagDone ? dagDone.tasks.map((t) => `${t.id}:${t.status}`).join(",") : "timeout"
  );
  check("Run 终态为 completed", dagDone?.run?.status === "completed", dagDone?.run?.status);
  const bRow = dagDone?.tasks.find((t) => t.id === taskB.id);
  check("下游任务拿到自己的 worker", Boolean(bRow?.workerId), bRow?.workerId);

  // 执行失败可能已经产生外部副作用。失败后应保留单次尝试并阻止下游。
  const run2 = await client.request("run.create", { objective: "验证失败不重放", projectPath: PROJECT });
  const failTask = await client.request("run.taskCreate", { runId: run2.id, spec: "FORCE_FAIL 任务", preferredModelId: "mock-model" });
  const downTask = await client.request("run.taskCreate", { runId: run2.id, spec: "下游：依赖失败任务", deps: [failTask.id], preferredModelId: "mock-model" });
  const broken = await poll(async () => {
    const d = await client.request("run.taskList", { runId: run2.id });
    const f = d.tasks.find((t) => t.id === failTask.id);
    return f?.status === "failed" && d.tasks.find(t => t.id === downTask.id)?.status === "blocked" ? d : null;
  }, 40_000);
  const fRow = broken?.tasks.find((t) => t.id === failTask.id);
  check("失败后不会自动启动另一轮任务", fRow?.attempts === 1 && Boolean(fRow.workerId) && fRow.workerId === failTask.workerId, `attempts=${fRow?.attempts}`);
  const dRow = broken?.tasks.find((t) => t.id === downTask.id);
  check("上游失败后下游被阻止且未派发", dRow?.status === "blocked" && !dRow.workerId, dRow?.status);
  check("Run 终态为 failed", broken?.run?.status === "failed", broken?.run?.status);

  const manual = await client.request("run.taskUpdate", { id: downTask.id, status: "completed", note: "人工确认完成" });
  check("run.taskUpdate 人工结算生效", manual.status === "completed" && manual.note === "人工确认完成");

  const runs = await client.request("run.list", {});
  check("run.list 返回全部 Run", Array.isArray(runs) && runs.length >= 2, `count=${runs?.length}`);

  // 上一段故意令模拟模型失败，显式探活后再验证需要存活 worker 的邮箱流程。
  const reprobed = await client.request("models.probeEndpoint", { endpointId: "ep-mock-model" });
  check("失败链验证后恢复模拟通道", reprobed.ok, reprobed.message);

  // ---------------------------------------------------------------- 完整邮箱（二期阶段 2）：唤醒语义 / 群组地址 / 投递边界
  const sentA = await client.request("group.send", { groupId: group.id, content: "邮箱联调 A" });
  const sentB = await client.request("group.send", { groupId: group.id, content: "邮箱联调 B" });
  const wA = sentA.dispatches[0].workerId;
  const wB = sentB.dispatches[0].workerId;
  await client.request("worker.keepOpen", { workerId: wA, keepOpen: true });
  await client.request("worker.keepOpen", { workerId: wB, keepOpen: true });

  const dispatchMsg = await client.request("mailbox.send", {
    workerId: wA,
    to: `worker:${wB}`,
    type: "dispatch",
    subject: "交接",
    body: "请接手剩余工作"
  });
  check("worker → worker dispatch 投递成功", dispatchMsg.messages?.[0]?.to === `worker:${wB}`, JSON.stringify(dispatchMsg.messages?.[0]?.to));
  const bShow = await client.request("worker.show", { workerId: wB });
  check(
    "dispatch 唤醒对方（消息体入队为指令）",
    bShow.instructions.some((i) => i.prompt.includes("请接手剩余工作")),
    `instructions=${bShow.instructions.length}`
  );

  await client.request("mailbox.send", { workerId: wA, to: `worker:${wB}`, type: "status", body: "仅同步进度" });
  const bAfterStatus = await client.request("worker.show", { workerId: wB });
  check(
    "status 不唤醒对方",
    !bAfterStatus.instructions.some((i) => i.prompt.includes("仅同步进度")),
    `instructions=${bAfterStatus.instructions.length}`
  );

  const busyB = bAfterStatus.worker.state;
  check("手动审批组的收件人仍然忙碌", ["running", "queued", "awaiting_approval"].includes(busyB), busyB);
  await expectError(
    "immediate 对忙 worker 拒发",
    "mailbox.send",
    { workerId: wA, to: `worker:${wB}`, type: "question", body: "急问", delivery: "immediate" },
    -32603
  );

  const allMsg = await client.request("mailbox.send", { workerId: wA, to: "@all", type: "status", body: "全员同步" });
  check(
    "@all 群组地址投递到同群其他 worker",
    allMsg.messages.length >= 1 && allMsg.messages.every((m) => m.to.startsWith("worker:")),
    `count=${allMsg.messages.length}`
  );

  const mailboxPlan = await pendingApproval(sentA.dispatches[0].taskId, "plan.review", payload => payload.round === 1);

  // ---------------------------------------------------------------- cli 运行时（二期阶段 3）：PTY / 屏幕帧 / tui-idle / 注入 / 打断 / 退出
  const fakeCli = path.join(TMP, "fake-agent.mjs");
  fs.writeFileSync(
    fakeCli,
    String.raw`if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.on("SIGINT", () => { buf = ""; process.stdout.write("^C interrupted\n> "); });
process.stdout.write("FAKE-AGENT ready\n");
const i = process.argv.indexOf("--");
const spec = i >= 0 ? (process.argv[i + 1] ?? "") : "";
process.stdout.write("TURN-1: " + spec + "\n> ");
let buf = "";
process.stdin.setEncoding("utf8");
const handle = (text) => {
  if (text.includes("QUIT")) { process.stdout.write("bye\n"); process.exit(0); }
  process.stdout.write("ECHO: " + text + "\n> ");
};
process.stdin.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("\u0003")) { buf = buf.split("\u0003").join(""); process.stdout.write("^C interrupted\n> "); }
  const s = buf.indexOf("\u001b[200~");
  if (s >= 0) {
    const e = buf.indexOf("\u001b[201~", s);
    if (e > s) { const text = buf.slice(s + 6, e); buf = buf.slice(e + 6); if (text.trim()) handle(text); }
    return;
  }
  const nl = buf.search(/[\r\n]/);
  if (nl >= 0) { const text = buf.slice(0, nl); buf = buf.slice(nl + 1); if (text.trim()) handle(text); }
});
`
  );

  const cliStarted = await client.request("worker.start", {
    spec: "首条指令：argv 槽位",
    command: [process.execPath, fakeCli],
    projectPath: PROJECT,
    keepOpen: true
  });
  check("worker.start 拉起 cli 运行时", Boolean(cliStarted.workerId) && cliStarted.agent === "custom", JSON.stringify(cliStarted));
  const cliWorkerId = cliStarted.workerId;
  const cliWorkers = await client.request("worker.list", { includeReleased: true });
  const cliWorker = cliWorkers.find((w) => w.id === cliWorkerId);
  check("cli worker 标记 agentKind=cli 且有终端句柄", cliWorker?.agentKind === "cli" && Boolean(cliWorker.terminalId), `agent=${cliWorker?.agent}`);
  if (!cliWorker?.worktreePath) throw new Error("CLI worker 工作树未就绪");

  // PTY 启动需要一点时间：轮询到 agent 横幅出现
  const screen1 = await poll(async () => {
    const read = await client.request("worker.read", { workerId: cliWorkerId, source: "screen" });
    return String(read.screen ?? "").includes("FAKE-AGENT ready") ? read : null;
  }, 15_000);
  check(
    "屏幕帧读取到 agent 输出",
    screen1?.source === "screen" && String(screen1.screen ?? "").includes("FAKE-AGENT ready"),
    String(screen1?.screen ?? "").slice(0, 60)
  );

  const idle = await client.request("worker.wait", { workerId: cliWorkerId, for: "tui-idle", idleMs: 800, timeoutMs: 20_000 });
  check("wait --for tui-idle 判定回合空闲", idle.outcome === "tui_idle", `outcome=${idle.outcome}`);

  const approveInput = async command => approve(await pendingApproval(
    cliStarted.taskId, "terminal.input", payload => payload.command === command
  ));
  const completion = async round => {
    const { worker } = await client.request("worker.show", { workerId: cliWorkerId });
    const tree = git(["rev-parse", "HEAD^{tree}"], cliWorker.worktreePath);
    return pendingApproval(cliStarted.taskId, "terminal.complete", payload =>
      payload.workerId === cliWorkerId && payload.round === round &&
      payload.instructionId === worker.currentInstructionId &&
      payload.branch === cliWorker.branchName && payload.tree === tree &&
      payload.parent === cliWorker.baseRef
    );
  };
  const review = await completion(1);
  const beforeReview = await client.request("mailbox.check", { to: "coordinator", workerId: cliWorkerId });
  check("CLI 仅静默时不投递完成消息", !beforeReview.messages.some(message => message.type === "worker_done"));
  await approve(review);
  const cliDone = await poll(async () => {
    const res = await client.request("mailbox.check", { to: "coordinator", workerId: cliWorkerId });
    return res.messages.some((m) => m.type === "worker_done") ? res : null;
  }, 20_000);
  check("cli 回合结束投递 worker_done", Boolean(cliDone));

  await client.request("worker.instruct", { workerId: cliWorkerId, prompt: "第二条指令：注入测试" });
  await approveInput("第二条指令：注入测试");
  const injected = await poll(async () => {
    const read = await client.request("worker.read", { workerId: cliWorkerId, source: "screen" });
    return String(read.screen ?? "").includes("ECHO: 第二条指令：注入测试") ? read : null;
  }, 30_000);
  check("bracketed paste 注入生效（屏幕出现回显）", Boolean(injected));

  await client.request("worker.override", { workerId: cliWorkerId, prompt: "覆盖后的指令", reason: "联调覆盖" });
  await approveInput("覆盖后的指令");
  const cliOverridden = await poll(async () => {
    const read = await client.request("worker.read", { workerId: cliWorkerId, source: "screen" });
    return String(read.screen ?? "").includes("ECHO: 覆盖后的指令") ? read : null;
  }, 30_000);
  check("覆盖改写在 cli 运行时注入新指令", Boolean(cliOverridden));
  const cliAudit = await client.request("worker.audit", { workerId: cliWorkerId });
  check("cli 覆盖写入审计", cliAudit.some((a) => a.action === "override"), `audit=${cliAudit.length}`);

  await approve(await completion(3));
  await client.request("worker.instruct", { workerId: cliWorkerId, prompt: "QUIT" });
  await approveInput("QUIT");
  const exited = await poll(async () => {
    return client.events.some((e) => e.type === "worker.exit" && e.workerId === cliWorkerId) ? true : null;
  }, 30_000);
  check("cli 进程退出广播 worker.exit", Boolean(exited));
  const remaining = await client.request("approval.list");
  check("CLI 联调保留无关群任务的待审批计划", remaining.some(item => item.approvalId === mailboxPlan.approvalId));
} catch (err) {
  check("联调脚本执行", false, err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
} finally {
  await stopDaemon();
  mockServer.close();
  client.ws.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length > 0) {
  console.log(`失败项：${failed.map((f) => f.name).join("、")}`);
  console.log(`daemon 日志：${DAEMON_LOG}`);
  exitCode = 1;
} else {
  await fs.promises.rm(TMP, { recursive: true, force: true, maxRetries: 3 });
}
process.exit(exitCode);
