// Start desktop Vite locally. Uses the desktop UI, a temporary stdio daemon,
// SQLite and a local streaming model fixture. Never connect to a running daemon.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = "http://127.0.0.1:" + port;
const bridge = "ws://127.0.0.1:17499/conversation-test";
const model = "conversation-test";
let answer = "ANSWER_ONE";
let holdReply;
const relay = createServer(async (req, res) => {
  for await (const _ of req) { /* drain the synthetic request */ }
  if (req.url !== "/v1/chat/completions") return res.end('{"data":[]}');
  await holdReply;
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [delta, reason] of [[{ role: "assistant" }, null], [{ content: answer }, null], [{}, "stop"]]) {
    res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: reason }] }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
const home = await mkdtemp(path.join(os.tmpdir(), "ocira-conversation-ui-"));
const workspace = path.join(home, "probe");
const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
  cwd: new URL("../../packages/agent-daemon/", import.meta.url),
  env: {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
    MYAGENT_TRANSPORT: "stdio", TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0", MYAGENT_ORCHESTRATOR_MODE: "single",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {})
  }
});
const closed = once(engine, "close");
engine.stderr.pipe(process.stderr);
let browser;
try {
  await mkdir(workspace);
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1310, height: 880 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.addInitScript(p => {
    localStorage.setItem("myagent.desktop.workspace", p);
    // Exercise both clipboard paths without touching the developer's clipboard.
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async text => {
      if (window.rejectCopy) throw new Error("denied");
      window.lastCopy = text;
    } } });
    document.execCommand = () => false;
  }, workspace);
  let socket;
  const mutations = [];
  // Read back through the engine, independently of Vite's versioned UI modules.
  let sequence = 9_000_000;
  const waiting = new Map();
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { waiting.delete(id); reject(new Error("timeout " + method)); }, 30000);
    waiting.set(id, response => {
      clearTimeout(timeout);
      if (response.error) reject(new Error(method + " " + response.error.message));
      else resolve(response.result);
    });
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  createInterface({ input: engine.stdout }).on("line", line => {
    if (!line.startsWith("{")) return;
    const message = JSON.parse(line);
    const callback = waiting.get(message.id);
    if (callback) {
      waiting.delete(message.id);
      callback(message);
    } else socket?.send(line);
  });
  await page.routeWebSocket(bridge, ws => {
    socket = ws;
    ws.onClose(() => { if (socket === ws) socket = undefined; });
    ws.onMessage(data => {
      const msg = JSON.parse(String(data));
      // Keep the preview's synthetic account outside the engine.
      if (/^(cloud\.|account\.|platform\.|history.syncNow)/.test(msg.method)) {
        ws.send(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { linked: true, userId: "u_mock" } }));
        return;
      }
      if (["task.editTurn", "task.recallTurn", "group.changeMessage", "chat.editMessage", "chat.recallMessage",
        "group.share", "group.send"].includes(msg.method)) mutations.push(msg.method);
      engine.stdin.write(data + "\n");
    });
  });
  await page.goto(origin + "/mock.html?daemon=" + encodeURIComponent(bridge));
  // 侧栏底部已去掉「本机引擎已连接」状态行，改为等待账号栏出现（与具体账号文案无关）
  await page.locator(".oc-sidebar .oc-profile-account").first().waitFor({ state: "attached" });
  const baseUrl = "http://127.0.0.1:" + relay.address().port + "/v1";
  await request("models.createLogicalModel", { id: model, displayName: model, capabilities: ["tool_use", "coding"] });
  const snapshot = await request("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
    baseUrl, actualModelName: model, apiKey: "fixture" });
  const modelId = snapshot.taskModels.find(m => m.logicalModelId === model).id;
  const { id: botId } = await request("bot.create", { name: "测试助理", projectPath: workspace, preferredModelId: model });
  const { id: peer } = await request("bot.create", { name: "复核助理", projectPath: workspace, preferredModelId: model });
  const { id: groupId } = await request("group.create", { name: "组内讨论", projectPath: workspace, memberIds: [botId, peer] });
  const { sessionId } = await request("chat.send", { botId, projectPath: workspace,
    messages: [{ role: "user", content: "E2E 私聊问题" }] });
  const { taskId } = await request("task.start", { workspace, prompt: "E2E 项目问题", isolation: "local",
    modelChoice: { mode: "manual", modelId } });
  const visible = text => page.getByText(text, { exact: true }).last().waitFor();
  const press = name => page.getByRole("button", { name, exact: true }).last().click();
  const copyFrom = async (row, expected) => {
    await page.evaluate(() => { window.lastCopy = null; });
    await row.getByRole("button", { name: "复制", exact: true }).click();
    assert.equal(await page.evaluate(() => window.lastCopy), expected);
  };
  const editor = page.getByLabel("编辑消息", { exact: true });
  await page.getByTitle("E2E 项目问题", { exact: true }).first().click();
  const projectEdit = page.getByTitle("编辑此消息并覆盖本轮");
  const projectCopy = projectEdit.locator("..").getByRole("button", { name: "复制", exact: true });
  await page.evaluate(() => { window.rejectCopy = true; });
  await projectCopy.click();
  await visible("复制失败，请选中文字手动复制");
  await page.evaluate(() => { window.rejectCopy = false; });
  await projectCopy.click();
  assert.equal(await page.evaluate(() => window.lastCopy), "E2E 项目问题");
  await projectEdit.click();
  await editor.fill("请回答问题 SECOND_INPUT");
  answer = "SECOND_ANSWER";
  await press("保存并重发");
  await visible(answer);
  await copyFrom(page.locator('article[data-assistant-reply="final"]:visible').last(), answer);
  await press("带到群聊");
  const preview = page.getByLabel("将发送的文字");
  assert.equal(await preview.inputValue(), answer);
  await page.getByRole("dialog", { name: "带到群聊" }).getByText("取消", { exact: true }).click();
  assert.deepEqual(mutations, ["task.editTurn"]);
  await press("带到群聊");
  await preview.fill("立即开工");
  const source = page.locator(".gc-user-message").last();
  let release;
  holdReply = new Promise(resolve => { release = resolve; });
  try {
    await press("发送讨论");
    await visible("立即开工");
    await source.getByText("等待回复结束").waitFor();
    assert.equal(await source.getByTitle("编辑消息").count(), 0);
    assert.equal(await source.getByTitle("撤回此消息").count(), 0);
  } finally {
    release();
    holdReply = undefined;
  }
  await visible(answer);
  await copyFrom(page.locator(".gc-bot-message").last(), answer);
  await source.getByRole("button", { name: "复制", exact: true }).click();
  assert.equal(await page.evaluate(() => window.lastCopy), "立即开工");
  await source.getByTitle("编辑消息").click();
  await editor.fill("修改群消息");
  await press("保存修改");
  await visible("修改群消息");
  await visible("我：修改群消息");
  await source.getByTitle("撤回此消息").click();
  await visible("你撤回了一条消息");
  await visible("我：已撤回一条消息");
  const composer = page.locator("textarea:visible");
  answer = "完整答复 " + "分屏复制应包含全部正文".repeat(28);
  await composer.fill("@所有人 仅讨论这个问题");
  await composer.press("Enter");
  await visible("2 已回复");
  const tiles = page.getByRole("button", { name: /展开查看 .* 的讨论回复/ });
  assert.equal(await tiles.count(), 2);
  for (const tile of await tiles.all()) await copyFrom(tile.locator(".."), answer);
  await tiles.first().click();
  for (const pane of await page.getByRole("article", { name: /的讨论回复/ }).all()) await copyFrom(pane, answer);
  await source.getByTitle("撤回此消息").click();
  await page.getByText("你撤回了一条消息", { exact: true }).nth(1).waitFor();
  await press("项目会话");
  await page.getByRole("dialog", { name: "项目会话" }).getByText("E2E 私聊问题", { exact: true }).click();
  await visible("E2E 私聊问题");
  await copyFrom(page.getByTitle("编辑并覆盖后续对话").locator(".."), "E2E 私聊问题");
  await page.getByTitle("编辑并覆盖后续对话").click();
  await editor.fill("请回答私聊草稿");
  answer = "";
  await press("保存并重发");
  await press("继续编辑");
  assert.equal(await editor.inputValue(), "请回答私聊草稿");
  answer = "THIRD_ANSWER";
  await press("保存并重发");
  await visible(answer);
  await copyFrom(page.locator('article[data-assistant-reply="final"]:visible').last(), answer);
  await page.getByTitle("撤回此条消息及后续回复").click();
  await page.getByText("请回答私聊草稿", { exact: true }).waitFor({ state: "hidden" });
  await page.getByTitle("请回答问题 SECOND_INPUT", { exact: true }).first().click();
  await page.getByTitle("撤回此消息", { exact: true }).click();
  await page.getByText("SECOND_ANSWER", { exact: true }).waitFor({ state: "hidden" });
  const after = {
    chat: (await request("chat.history", { sessionId })).messages,
    group: (await request("group.messages", { groupId })).messages.map(m => m.content),
    tasks: (await request("task.list", { includeGroupTasks: true })).map(t => [t.id, t.prompt])
  };
  assert.deepEqual(after.chat, []);
  assert.ok(after.group.length >= 2 && after.group.every(text => !text));
  assert.deepEqual(after.tasks, [[taskId, ""]]);
  assert.deepEqual(mutations, ["task.editTurn", "group.share", "group.changeMessage", "group.changeMessage",
    "group.send", "group.changeMessage",
    "chat.editMessage", "chat.editMessage", "chat.recallMessage", "task.recallTurn"]);
  assert.deepEqual(errors, []);
  console.log("PASS desktop + stdio: project, discussion, private Bot, failed edit retry, recall, no duplicate dispatch");
} finally {
  await browser?.close();
  engine.kill("SIGKILL");
  await closed;
  relay.close();
  await rm(home, { recursive: true, force: true });
}
