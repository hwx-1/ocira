import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { chromium } from "playwright-core";
import { fixture } from "./fixture.mjs";

const bundle = new URL("../../entry/src/main/resources/rawfile/web/", import.meta.url);
const origin = "https://ocira.invalid/web/";
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
});
after(async () => { await browser?.close(); });

async function launch(t, init, options = {}, script) {
  const page = await browser.newPage({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true,
    offline: true, ...options
  });
  // Match the Stage synthetic origin. Only the assets packaged in rawfile
  // can resolve, including in airplane mode. The fixtures inject no CDN code.
  const assets = new Map(["index.html", "app.js", "app.css"].map(file => [
    origin + file, fileURLToPath(new URL(file, bundle))
  ]));
  await page.route(origin + "**", route => {
    const path = assets.get(route.request().url());
    return path ? route.fulfill({ path }) : route.abort();
  });
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("request", request => {
    if (/^https?:/.test(request.url()) && !assets.has(request.url())) errors.push("Unexpected remote resource");
  });
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, []);
  });
  if (script) await page.addInitScript({ content: script });
  if (init) await page.addInitScript(fixture, init);
  page.setDefaultTimeout(7000);
  await page.goto(origin + "index.html");
  return page;
}

const route = (page, path) => page.locator('[data-route="' + path + '"]:visible').waitFor();
const back = page => page.evaluate(() => window.__ociraEvent("back", {}));
const text = (page, copy) => page.getByText(copy, { exact: true });
const tab = (page, name) => page.getByRole("tab", { name }).tap();

test("standalone browser never silently substitutes a non-native session", async t => {
  const page = await launch(t);
  await page.getByText("未连接鸿蒙系统服务").waitFor();
  assert.equal(await page.locator("input").count(), 0);
});

test("native IME hides tabs without double lift; back preserves the composer and active task", async t => {
  const page = await launch(t, { loggedIn: true }, { colorScheme: "dark" });
  await page.getByLabel("跳过欢迎动画").tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "app.theme" && c.params.value === "dark"));
  await page.locator("textarea").fill("保留中文草稿");
  await page.evaluate(() => window.__ociraEvent("keyboard.visible", true));
  await page.getByRole("tablist").waitFor({ state: "hidden" });
  await back(page);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "app.minimize")), false);
  await page.evaluate(() => window.__ociraEvent("keyboard.visible", false));
  await page.getByRole("tablist").waitFor();
  const navigate = path => page.evaluate(value => window.__ociraEvent("deeplink", value), path);
  await navigate("/task/test-task");
  await route(page, "/task/[id]");
  await navigate("/task/test-task");
  await navigate("/terminals");
  await route(page, "/(tabs)/terminals");
  await back(page);
  await route(page, "/task/[id]");
  await back(page);
  await route(page, "/(tabs)/index");
  assert.equal(await page.locator("textarea:visible").inputValue(), "保留中文草稿");
});

test("permission completion in background cannot start dictation, and denial explains Harmony speech", async t => {
  const page = await launch(t, { loggedIn: true });
  await page.getByLabel("跳过欢迎动画").tap();
  await page.evaluate(() => {
    const invoke = window.ociraNative.invoke;
    window.ociraNative.invoke = raw => {
      const call = JSON.parse(raw);
      if (call.method === "permissions.request" && call.params.name === "microphone") {
        window.pendingMicrophone = call.id;
      } else invoke(raw);
    };
  });
  await page.getByLabel("语音转文字").tap();
  await page.waitForFunction(() => !!window.pendingMicrophone);
  await page.evaluate(() => {
    window.__ociraEvent("app.state", "background");
    window.__ociraResolve(window.pendingMicrophone, true, { granted: true, canAskAgain: true });
    window.pendingMicrophone = null;
  });
  await page.evaluate(() => window.__ociraEvent("app.state", "active"));
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "speech.start")), false);
  await page.getByLabel("语音转文字").tap();
  await page.waitForFunction(() => !!window.pendingMicrophone);
  await page.evaluate(() => window.__ociraResolve(window.pendingMicrophone, true, { granted: false, canAskAgain: false }));
  await page.getByText(/确认已安装中文离线语音包/).waitFor();
});

test("cancelled secure paste preserves manual pairing text without a false clipboard warning", async t => {
  const page = await launch(t, { loggedIn: true, actions: { "clipboard.get": null } });
  await page.getByLabel("跳过欢迎动画").tap();
  await text(page, "连接电脑").tap();
  await text(page, "使用配对链接").tap();
  const field = page.getByPlaceholder("在此粘贴完整链接");
  await field.fill("manual-value");
  await text(page, "从剪贴板粘贴").tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "clipboard.get"));
  assert.equal(await field.inputValue(), "manual-value");
  assert.equal(await page.getByText(/剪贴板中没有文字|无法读取剪贴板/).count(), 0);
});

test("email login stores a protected session; animated brush, UTF-8 SSE cloud reply and native share", async t => {
  const page = await launch(t, { streamChat: true });
  await text(page, "使用邮箱继续").tap();
  await page.getByLabel("邮箱地址").fill("test@example.com");
  await text(page, "发送验证码").tap();
  await page.getByLabel("邮箱验证码").fill("123456");
  await text(page, "登录").tap();
  await page.locator('path[stroke-dashoffset]').first().waitFor({ state: "attached" });
  await page.getByLabel("跳过欢迎动画").waitFor({ state: "hidden" });
  await route(page, "/(tabs)/index");
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === "secure.set" && c.params.key === "myagent.cloud-session")), true);
  await page.locator("textarea").fill("测试云端回复");
  await page.getByLabel("发送", { exact: true }).tap();
  await text(page, "离线测试回复").waitFor();
  await page.getByLabel("分享回答").tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "share" && c.params.message === "离线测试回复"));
});

test("settings switches the native theme inline and keeps account actions behind confirmation", async t => {
  const page = await launch(t, { loggedIn: true }, {
    colorScheme: "light", reducedMotion: "reduce", viewport: { width: 320, height: 568 }
  });
  await page.getByLabel("跳过欢迎动画").tap();
  await tab(page, "设置");
  const choice = name => page.getByRole("radio", { name, exact: true });
  assert.equal(await choice("跟随系统").isChecked(), true);
  for (const [label, value] of [["深色", "dark"], ["浅色", "light"], ["跟随系统", "system"]]) {
    await choice(label).tap();
    assert.equal(await choice(label).isChecked(), true);
    await page.waitForFunction(pref => window.calls.filter(c =>
      c.method === "prefs.set" && c.params.key === "myagent.pref.theme-mode"
    ).at(-1)?.params.value === JSON.stringify(pref), value);
    const mode = value === "system" ? "light" : value;
    await page.waitForFunction(expected => window.calls.filter(c => c.method === "app.theme").at(-1)?.params.value === expected, mode);
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => window.calls.filter(c => c.method === "app.theme").at(-1)?.params.value === "dark");
  assert.equal(await page.getByRole("dialog").count(), 0);
  assert.equal(await text(page, "清空云端对话数据").count(), 0);
  await text(page, "账号与数据").tap();
  await text(page, "清空云端对话数据").tap();
  await text(page, "永久清空").waitFor();
  await text(page, "取消").tap();
  await text(page, "退出登录").tap();
  await text(page, "退出登录？").waitFor();
  await text(page, "取消").tap();
  await text(page, "清空云端对话数据").waitFor();
  await back(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await page.evaluate(() => window.calls.some(c =>
    (c.method === "http.start" && ["/v1/chat/data", "/v1/auth/logout"].includes(new URL(c.params.url).pathname))
    || (c.method === "secure.remove" && c.params.key === "myagent.cloud-session")
  )), false);
  await text(page, "桌面连接").tap();
  await route(page, "/pair");
});

test("tab drafts, usage sheet, memories, project groups, cloud detail, history and pairing", async t => {
  const task = {
    id: "t", deviceId: "d", prompt: "任务内容", title: "测试任务", workspacePath: "/demo",
    deviceName: "测试电脑", status: "completed", createdAt: 1000, updatedAt: 2000
  };
  const page = await launch(t, {
    loggedIn: true,
    api: {
      "/v1/chat/memories": { memories: [], memoryEnabled: false, memoryAutoGenerate: false, memoryRevision: "0" },
      "/v1/history/tasks": { tasks: [task] },
      "/v1/history/tasks/d/t": { task, rounds: [], followUps: [], approvals: [] }
    }
  }, { colorScheme: "dark", reducedMotion: "reduce", viewport: { width: 360, height: 720 } });
  await page.getByLabel("跳过欢迎动画").waitFor();
  await back(page);
  await page.locator("textarea").fill("保留这段草稿");
  await tab(page, "设置");
  await text(page, "用量与套餐").tap();
  await text(page, "当前套餐").waitFor();
  await back(page);
  await text(page, "记忆管理").tap();
  await route(page, "/memories");
  await text(page, "还没有记忆").waitFor();
  await back(page);
  await tab(page, "任务");
  await text(page, "测试任务").waitFor();
  await page.getByLabel(/^项目：/).tap();
  await text(page, "测试任务").waitFor({ state: "hidden" });
  await page.getByLabel(/^项目：/).tap();
  await text(page, "测试任务").tap();
  await route(page, "/cloud-task/[deviceId]/[taskId]");
  await text(page, "云端只读").waitFor();
  await back(page);
  await tab(page, "对话");
  assert.equal(await page.locator("textarea:visible").inputValue(), "保留这段草稿");
  await page.getByLabel("更多", { exact: true }).tap();
  await text(page, "对话历史").tap();
  await route(page, "/chats");
  await back(page);
  await text(page, "连接电脑").tap();
  await route(page, "/pair");
  await text(page, "使用配对链接").tap();
  await page.getByPlaceholder("在此粘贴完整链接").fill("invalid");
  await text(page, "确认配对").tap();
  await page.getByText("无法识别配对链接").waitFor();
  await back(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await back(page);
  await route(page, "/(tabs)/index");
});

test("notification events route task / terminal; hardware back minimizes at root", async t => {
  const page = await launch(t, { loggedIn: true });
  await page.getByLabel("跳过欢迎动画").tap();
  await page.evaluate(() => window.__ociraEvent("notification", { taskId: "test-task" }));
  await route(page, "/task/[id]");
  await back(page);
  await page.evaluate(() => window.__ociraEvent("notification", { terminalId: "test-terminal" }));
  await route(page, "/terminal/[id]");
  await back(page);
  await route(page, "/(tabs)/index");
  await back(page);
  await page.waitForFunction(() => window.calls.some(c => c.method === "app.minimize"));
});

test("deep links wait for login; only allowlisted screens can navigate", async t => {
  const page = await launch(t, {});
  const link = value => page.evaluate(path => window.__ociraEvent("deeplink", path), value);
  await route(page, "/login");
  await link("/terminals");
  await route(page, "/login");
  await page.getByLabel("使用 GitHub 登录").tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "browser.open" && c.params.url === "https://example.com/oauth"));
  await page.getByLabel("跳过欢迎动画").tap();
  await route(page, "/(tabs)/terminals");
  await link("/task/..");
  await link("/pair?code=untrusted");
  await route(page, "/(tabs)/terminals");
  await link("/computer");
  await route(page, "/computer");
  await text(page, "还没有选择桌面端").waitFor();
  await back(page);
  await route(page, "/(tabs)/terminals");
  await link("/task/task_42");
  await route(page, "/task/[id]");
  await link("/settings");
  await route(page, "/(tabs)/settings");
});

test("speech events and document picker reach the shared composer and upload", async t => {
  const content = Buffer.from("文档测试内容");
  const page = await launch(t, {
    loggedIn: true, actions: {
      "pick.files": [{ name: "test.txt", mimeType: "text/plain", size: content.length, base64: content.toString("base64") }]
    }
  });
  await page.getByLabel("跳过欢迎动画").tap();
  await page.getByLabel("语音转文字").tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "speech.start"));
  await page.evaluate(() => {
    window.__ociraEvent("speech.start", {});
    window.__ociraEvent("speech.result", { results: [{ transcript: "读一下" }], isFinal: true });
    window.__ociraEvent("speech.end", {});
  });
  await page.waitForFunction(() => document.querySelector("textarea")?.value === "读一下");
  await page.getByLabel("添加拍照、相册或文件").tap();
  await page.getByLabel("文件", { exact: true }).tap();
  await text(page, "test.txt").waitFor();
  await page.getByLabel("发送", { exact: true }).tap();
  await page.waitForFunction(() => window.calls.some(c => c.method === "http.start" && c.params.body?.includes("文档测试内容")));
});

async function pairedPage(t, reviewMode = null, options = {}) {
  const peer = buildSync({
    absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
    entryPoints: ["test/desktop.ts"], bundle: true, write: false,
    alias: Object.fromEntries(["curves", "hashes", "ciphers"].map(name => ["@noble/" + name, "./node_modules/@noble/" + name]))
  }).outputFiles[0].text;
  const page = await launch(t, { loggedIn: true, actions: { "ws.validate": true } }, options,
    `window.reviewMode = ${JSON.stringify(reviewMode)};\n${peer}`);
  await page.getByLabel("跳过欢迎动画").tap();
  await text(page, "连接电脑").tap();
  await text(page, "扫码配对").tap();
  await text(page, "已连接 · 端到端加密 v2").waitFor();
  return page;
}

test("settings shows the connected desktop and returns to device controls after cancelling removal", async t => {
  const page = await pairedPage(t, "allowed", { reducedMotion: "reduce" });
  await tab(page, "设置");
  await page.getByLabel("桌面连接，测试电脑，已连接").tap();
  await text(page, "已配对设备").waitFor();
  await page.getByLabel("移除 测试电脑").tap();
  await text(page, "移除设备？").waitFor();
  await text(page, "取消").tap();
  await page.getByLabel("断开 测试电脑").waitFor();
  await text(page, "配对新的桌面端").waitFor();
});

async function openReview(t, mode, width) {
  const page = await pairedPage(t, mode, { reducedMotion: "reduce", viewport: { width, height: 780 } });
  await tab(page, "任务");
  await page.getByRole("radio", { name: "待验收" }).tap();
  await text(page, "核对接口变更").tap();
  await route(page, "/task/[id]");
  await page.getByText("任务分支 · 命令检查通过 2/2").waitFor();
  return page;
}

const reviewOperations = page => page.evaluate(() => window.mockRpc
  .filter(r => /^(task\.reviewBotResult|task\.followUp|approval\.resolve|worktree\.(apply|discard)|bot\.)/.test(r.method))
  .map(({ method, params }) => ({ method, params })));

test("mobile receipt accepts only after confirmation and exposes the reviewed version on small screens", async t => {
  const page = await openReview(t, "allowed", 320);
  await page.getByText(/e912dc3fa60c/).first().waitFor();
  await page.getByText(/example\/demo #16/).first().waitFor();
  for (const width of [320, 768, 1024, 1440, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const action = page.getByLabel("接受结果", { exact: true });
    await action.waitFor();
    const rect = await action.boundingBox();
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width + 1 && rect.height >= 44);
  }
  await page.getByLabel("接受结果", { exact: true }).tap();
  const version = page.getByText(/^e912dc3fa60c[0-9a-f]{28}$/);
  await version.waitFor();
  const bounds = await version.boundingBox();
  assert.ok(bounds && bounds.height <= 22 && bounds.x >= 0 && bounds.x + bounds.width <= 320);
  await page.getByLabel("取消", { exact: true }).last().tap();
  assert.deepEqual(await reviewOperations(page), []);
  await page.getByLabel("接受结果", { exact: true }).tap();
  await page.getByLabel("确认接受", { exact: true }).tap();
  await text(page, "已接受").waitFor();
  assert.deepEqual(await reviewOperations(page), [{ method: "task.reviewBotResult",
    params: { taskId: "bot-task", attemptId: "attempt-one", decision: "accepted" } }]);
});

test("mobile receipt return waits for explicit instructions and read-only mode never submits", async t => {
  const page = await openReview(t, "allowed", 390);
  await page.getByLabel("退回补充", { exact: true }).tap();
  await page.getByLabel("确认退回", { exact: true }).tap();
  await text(page, "已退回").waitFor();
  assert.deepEqual(await reviewOperations(page), [{ method: "task.reviewBotResult",
    params: { taskId: "bot-task", attemptId: "attempt-one", decision: "returned" } }]);
  await page.locator("textarea:visible").fill("请补充边界测试");
  await page.getByLabel("发送", { exact: true }).tap();
  await page.waitForFunction(() => window.mockRpc.some(r => r.method === "task.followUp"));
  const operations = await reviewOperations(page);
  assert.equal(operations.length, 2);
  assert.equal(operations[1].params.taskId, "bot-task");
  assert.equal(operations[1].params.prompt, "请补充边界测试");
  assert.equal(operations[1].params.returnAttemptId, "attempt-one");

  const view = await openReview(t, "readonly", 375);
  await view.getByText(/允许手机验收 Bot 结果/).waitFor();
  assert.equal(await view.getByLabel("接受结果", { exact: true }).count(), 0);
  assert.deepEqual(await reviewOperations(view), []);
});

test("changing the reviewed round preserves the draft but requires another edit", async t => {
  const page = await openReview(t, "stale", 390);
  await page.evaluate(() => window.updateMockReview("returned"));
  await page.getByText(/待补充 · project/).waitFor();
  const editor = page.locator("textarea:visible");
  await editor.fill("上一轮草稿");
  await page.evaluate(() => window.updateMockReview("new-return"));
  await page.getByText(/任务轮次已变化/).waitFor();
  assert.equal(await editor.inputValue(), "上一轮草稿");
  assert.equal(await page.getByLabel("发送", { exact: true }).isDisabled(), true);
  assert.deepEqual(await reviewOperations(page), []);
  await editor.fill("按新结果补充用例");
  await page.getByLabel("发送", { exact: true }).tap();
  await page.waitForFunction(() => window.mockRpc.some(r => r.method === "task.followUp"));
  const operations = await reviewOperations(page);
  const requestId = operations[0]?.params.requestId;
  assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(operations, [{ method: "task.followUp",
    params: { taskId: "bot-task", prompt: "按新结果补充用例", returnAttemptId: "attempt-two", requestId } }]);
  await back(page);
  await route(page, "/(tabs)/tasks");
  await page.getByRole("radio", { name: "进行中" }).tap();
  await page.getByText(/待补充 · task/).waitFor();
  await page.getByRole("radio", { name: "已结束" }).tap();
  await page.getByText("没有符合筛选条件的会话").waitFor();
});

test("desktop decisions, permission changes and lost connectivity close a pending mobile confirmation", async t => {
  for (const update of ["accepted", "revoked", "offline"]) {
    const page = await openReview(t, "stale", 390);
    await page.getByLabel("接受结果", { exact: true }).tap();
    await page.getByLabel("确认接受", { exact: true }).waitFor();
    await page.evaluate(value => window.updateMockReview(value), update);
    await page.getByLabel("确认接受", { exact: true }).waitFor({ state: "hidden" });
    if (update !== "offline") {
      await page.waitForFunction(() => window.mockRpc.some(r => r.method === "task.list" &&
        r.params.includeBotReview && r.params.acceptRowDelta && r.params.afterSnapshotId === "active-pending-true-attempt-one"));
    }
    if (update === "accepted") await text(page, "已接受").waitFor();
    else if (update === "revoked") await page.getByText(/允许手机验收 Bot 结果/).waitFor();
    else {
      // Disconnection clears the remote snapshot, including the pending receipt.
      await text(page, "任务不存在或尚未同步").waitFor();
      assert.equal(await page.getByLabel("接受结果", { exact: true }).count(), 0);
    }
    assert.deepEqual(await reviewOperations(page), []);
  }
});

test("quick dispatch and the new task sheet default to worktree and local is a one-time choice", async t => {
  const page = await pairedPage(t);
  await page.getByLabel(/^发送到：/).tap();
  await text(page, "执行电脑任务").tap();
  await text(page, "fixture-project").tap();
  await page.locator("textarea:visible").fill("quick");
  await page.getByLabel("发送", { exact: true }).tap();
  await route(page, "/task/[id]");
  const dispatched = () => page.evaluate(() => window.mockRpc.filter(r => r.method === "task.start")
    .map(r => [r.params.workspace, r.params.isolation]));
  assert.deepEqual(await dispatched(), [["/demo/project", "worktree"]]);
  await back(page);
  await route(page, "/(tabs)/index");
  await text(page, "新建电脑任务").tap();
  await page.getByText(/在独立分支执行/).waitFor();
  await text(page, "项目目录").tap();
  await back(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await text(page, "新建电脑任务").tap();
  await page.getByText(/在独立分支执行/).waitFor();
  await text(page, "项目目录").tap();
  await page.getByLabel("选择工作区，/demo/project").tap();
  await text(page, "fixture-other").tap();
  await page.getByText(/在独立分支执行/).waitFor();
  await text(page, "项目目录").tap();
  await page.getByLabel("任务指令", { exact: true }).fill("local");
  await text(page, "派发任务").tap();
  await route(page, "/task/[id]");
  assert.deepEqual(await dispatched(), [["/demo/project", "worktree"], ["/demo/other", "local"]]);
});

test("simulated QR to encrypted terminal and screen: touch coordinates, no real peer", async t => {
  const page = await pairedPage(t);
  await page.getByLabel("更多", { exact: true }).tap();
  await text(page, "终端").tap();
  await route(page, "/(tabs)/terminals");
  await text(page, "terminal-test").tap();
  await text(page, "只读镜像测试成功").waitFor();
  await back(page);
  await text(page, "查看电脑屏幕").tap();
  await text(page, "请求单次截图").tap();
  const shot = page.getByLabel(/^桌面画面，轻点/);
  await shot.tap();
  await page.waitForFunction(() => window.mockRpc.some(r => r.method === "computer.remoteClick"));
  const clicks = await page.evaluate(() => window.mockRpc.filter(r => r.method === "computer.remoteClick"));
  assert.equal(clicks.length, 1);
  const { x, y } = clicks[0].params;
  assert.ok(Math.abs(x - 200) <= 2 && Math.abs(y - 150) <= 2, "unexpected center " + x + "," + y);
  assert.ok(await page.evaluate(() => window.mockRpc.some(r => r.method === "terminal.detach")));
});

test("task history: failed requests retry in place; archive switch cancels the older page", async t => {
  const task = { id: "a", deviceId: "d", title: "当前任务", workspacePath: "/demo", prompt: "只展示一次",
    status: "completed", createdAt: 10, updatedAt: 20 };
  const page = await launch(t, { loggedIn: true }, {
    viewport: { width: 320, height: 640 }, reducedMotion: "reduce"
  });
  await page.getByLabel("跳过欢迎动画").tap();
  await page.evaluate(task => {
    const previous = window.ociraNative.invoke;
    let listError = true, detailError = true, eventsError = true;
    window.ociraNative.invoke = raw => {
      const { method, id, params } = JSON.parse(raw);
      if (method === "http.cancel" && params.requestId === window.olderRequestId) window.cancelledTaskPage = true;
      if (method !== "http.start" || !params.url.includes("/history/tasks")) return previous(raw);
      const { pathname, searchParams } = new URL(params.url);
      const { requestId } = params;
      const fail = () => window.__ociraResolve(id, false, "测试断网");
      const reply = body => {
        window.__ociraResolve(id, true, { status: 200, headers: { "content-type": "application/json" } });
        const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(body))));
        window.__ociraEvent("http.data", { requestId, base64 });
        window.__ociraEvent("http.end", { requestId });
      };
      if (pathname.endsWith("/events")) {
        if (eventsError) { eventsError = false; return fail(); }
        return reply({ events: [{ seq: 1, taskId: "a", event: { type: "task.started" } }] });
      }
      if (pathname.endsWith("/d/a")) {
        if (detailError) { detailError = false; return fail(); }
        return reply({ task, rounds: [], followUps: [], approvals: [] });
      }
      if (listError) { listError = false; return fail(); }
      if (searchParams.get("archived") === "true") return reply({ tasks: [{ ...task, id: "b", title: "归档任务" }] });
      if (searchParams.has("cursor")) {
        window.olderRequestId = requestId;
        window.releaseOldPage = () => reply({ tasks: [{ ...task, id: "c", title: "迟到的任务" }] });
        return;
      }
      reply({ tasks: [task], hasMore: true, nextCursor: "older" });
    };
  }, task);
  await tab(page, "任务");
  await text(page, "重试读取云端任务").waitFor();
  assert.equal(await page.getByText(/^暂无已同步的云端任务/).count(), 0);
  await text(page, "重试读取云端任务").tap();
  await text(page, "当前任务").tap();
  await text(page, "无法读取云端任务").waitFor();
  assert.equal(await text(page, "云端任务不存在").count(), 0);
  await text(page, "重新加载任务").tap();
  await text(page, "只展示一次").waitFor();
  await text(page, "重新加载事件").tap();
  await text(page, "原始事件（1）").waitFor();
  assert.equal(await text(page, "只展示一次").count(), 1);
  await back(page);
  await text(page, "加载更早云端任务").tap();
  await page.waitForFunction(() => typeof window.releaseOldPage === "function");
  await text(page, "已归档").tap();
  await text(page, "归档任务").waitFor();
  await page.evaluate(() => window.releaseOldPage());
  await page.waitForFunction(() => window.cancelledTaskPage);
  assert.equal(await text(page, "当前任务").count(), 0);
  assert.equal(await text(page, "迟到的任务").count(), 0);
  assert.equal(await page.getByRole("alert").count(), 0);
});

test("pairing migration displays only verified devices and retries without revealing another host", async t => {
  const record = {
    hostId: "local", relay: "https://relay.hwxzi.top", platform: "macos",
    clientToken: "test-only", pairedAt: 123
  };
  const page = await launch(t, {
    loggedIn: true,
    secure: {
      "myagent.pairing-index": JSON.stringify(["first", "second"]),
      "myagent.pairing.first": JSON.stringify({ ...record, pairingId: "first", hostName: "已验证设备" }),
      "myagent.pairing.second": JSON.stringify({ ...record, pairingId: "second", hostName: "未知设备名称" })
    },
    api: {
      "/v1/remote/pairings": { pairings: [{ id: "first", hostId: "local", pairedAt: 123, revoked: false }] },
      "/v1/history/tasks": { tasks: [] }
    }
  });
  await page.getByLabel("跳过欢迎动画").waitFor();
  await back(page);
  await tab(page, "任务");
  await text(page, "已验证设备").waitFor();
  assert.equal(await text(page, "未知设备名称").count(), 0);
  await text(page, "重新验证配对").tap();
  await page.waitForFunction(() => window.calls.filter(call =>
    call.method === "http.start" && call.params.url.endsWith("/v1/remote/pairings")).length === 2);
  await text(page, "重新验证配对").waitFor();
  assert.equal(await text(page, "未知设备名称").count(), 0);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.method === "secure.set" &&
    call.params.key.startsWith("myagent.pairing.")).map(call => call.params.key)), ["myagent.pairing.first"]);
});

test("login intro on a compact display leaves sign-in actionable and honors reduced motion", async t => {
  const page = await launch(t, {}, { viewport: { width: 320, height: 568 }, reducedMotion: "reduce" });
  await page.getByLabel("使用 GitHub 登录").waitFor();
  const intro = page.locator('[data-route="/login"] svg[viewBox="0 0 340 234"]').last();
  await intro.waitFor();
  const planePosition = await intro.boundingBox();
  const last = await text(page, "隐私政策").boundingBox();
  assert.ok(last && last.y + last.height <= 568);
  await text(page, "使用手机号继续").tap();
  await page.getByLabel("手机号", { exact: true }).fill("138");
  await text(page, "发送短信验证码").tap();
  await page.getByText(/请输入有效的 11 位手机号/).waitFor();
  await back(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(await intro.boundingBox(), planePosition);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.waitForFunction(x => document.querySelectorAll('svg[viewBox="0 0 340 234"]')[3]
    .getBoundingClientRect().x < x - 10, planePosition.x);
  await text(page, "使用邮箱继续").tap();
  await page.getByLabel("邮箱地址").waitFor();
});

test("suggestions only edit a draft and switching models keeps it intact", async t => {
  const page = await launch(t, { loggedIn: true, api: { "/v1/ai/models": { data: [
    { id: "one", display_name: "模型一" }, { id: "two", display_name: "模型二" }
  ] } } }, { viewport: { width: 320, height: 640 } });
  await page.getByLabel("跳过欢迎动画").tap();
  await text(page, "分析代码").tap();
  const field = page.locator("textarea:visible");
  const draft = await field.inputValue();
  assert.match(draft, /解释这段代码/);
  assert.equal(await text(page, "总结文档").count(), 0);
  await page.getByLabel(/^切换云端模型/).tap();
  await page.getByRole("dialog").getByText("模型二", { exact: true }).tap();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByLabel("切换云端模型，模型二").waitFor();
  assert.equal(await field.inputValue(), draft);
  assert.ok(!await page.evaluate(() => window.calls.some(c => c.params?.url?.includes("/chat/completions"))));
});

test("groups tab, member search, mentions and returning to a filtered list work in ArkWeb", async t => {
  const page = await pairedPage(t, null, { viewport: { width: 320, height: 668 } });
  await tab(page, "群聊");
  await route(page, "/(tabs)/groups");
  await text(page, "文档协作").waitFor();
  // Local artwork must decode offline, including migrated animal and emoji IDs.
  await page.waitForFunction(() => {
    const portraits = Array.from(document.images).filter(img =>
      img.src.startsWith("data:image/jpeg") && img.naturalWidth === 160 && img.naturalHeight === 160);
    return new Set(portraits.map(img => img.src)).size === 4;
  }, null, { timeout: 5000 });
  const search = page.getByLabel("搜索群聊、项目或成员");
  await search.fill("工程师");
  await text(page, "文档协作").waitFor({ state: "hidden" });
  await text(page, "移动端体验").tap();
  await route(page, "/group/[id]");
  await text(page, "登录页在小屏上表现怎么样？").waitFor();
  await page.getByLabel("复制消息", { exact: true }).first().tap();
  await page.waitForFunction(() => {
    const copy = window.calls.findIndex(c => c.method === "clipboard.set" && c.params.value === "登录页在小屏上表现怎么样？");
    return copy >= 0 && window.calls.slice(copy + 1).some(c => c.method === "haptic");
  });
  assert.equal(await text(page, "复制失败，请长按选择文字").count(), 0);
  await page.getByLabel("查看群资料").tap();
  const members = page.getByRole("dialog");
  await text(members, "群成员（3）").waitFor();
  await text(members, "工程师").waitFor();
  await text(members, "总控").waitFor();
  await back(page);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByLabel("提及成员").tap();
  await text(page, "@工程师").tap();
  const message = page.getByLabel("群消息", { exact: true });
  assert.equal(await message.inputValue(), "@工程师 ");
  await message.fill("@工程师 复查布局");
  await page.getByLabel("切换为立即开工").tap();
  assert.equal(await message.inputValue(), "@工程师 复查布局");
  await page.getByLabel("派发任务", { exact: true }).tap();
  await page.waitForFunction(() => window.mockRpc.some(r => r.method === "group.send" &&
    r.params.groupId === "mobile" && r.params.content === "@工程师 复查布局" && r.params.mode === "task"));
  await back(page);
  await route(page, "/(tabs)/groups");
  assert.equal(await search.inputValue(), "工程师");
  await page.getByLabel("清空搜索").tap();
  await text(page, "文档协作").waitFor();
});

test("dragging the login sheet by its handle closes it without losing the address", async t => {
  const page = await launch(t, {}, { reducedMotion: "reduce" });
  await text(page, "使用邮箱继续").tap();
  await page.getByLabel("邮箱地址").fill("draft@example.com");
  const title = await page.getByText("邮箱登录 / 注册").boundingBox();
  const client = await page.context().newCDPSession(page);
  const touch = (type, distance) => client.send("Input.dispatchTouchEvent", {
    type, touchPoints: type === "touchEnd" ? [] : [{ x: 150, y: title.y - 20 + distance }]
  });
  await touch("touchStart", 0);
  for (let distance = 10; distance < 140; distance += 10) await touch("touchMove", distance);
  await touch("touchEnd");
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await text(page, "使用邮箱继续").tap();
  assert.equal(await page.getByLabel("邮箱地址").inputValue(), "draft@example.com");
});

test("nested model search, hardware back and drawer navigation keep the chat draft", async t => {
  const models = Array.from({ length: 9 }, (_, index) => ({ id: "id-" + index, display_name: "候选模型 " + index }));
  const page = await launch(t, { loggedIn: true, api: { "/v1/ai/models": { data: models } } },
    { viewport: { width: 320, height: 568 }, reducedMotion: "no-preference" });
  await page.getByLabel("跳过欢迎动画").tap();
  const draft = page.locator("textarea:visible");
  await draft.fill("保留草稿");
  await page.getByLabel(/^发送到：/).tap();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("云端模型", { exact: true }).tap();
  await page.getByLabel("搜索云端模型").fill("不匹配");
  await text(page, "没有匹配的模型").waitFor();
  await back(page);
  await dialog.getByText("发送到", { exact: true }).waitFor();
  await dialog.getByText("云端模型", { exact: true }).tap();
  await page.getByLabel("搜索云端模型").fill("模型 8");
  await dialog.getByText("候选模型 8", { exact: true }).tap();
  await dialog.waitFor({ state: "hidden" });
  await page.getByLabel("切换云端模型，候选模型 8").waitFor();
  await page.getByLabel("打开历史与菜单").tap();
  await text(page, "全部对话与归档").tap();
  await route(page, "/chats");
  await page.getByRole("tab", { name: "已归档" }).tap();
  await text(page, "还没有归档对话").waitFor();
  await back(page);
  assert.equal(await draft.inputValue(), "保留草稿");
});

test("member sheet appends a mention without sending the draft", async t => {
  const page = await pairedPage(t, "allowed", { viewport: { width: 320, height: 568 } });
  await tab(page, "群聊");
  await text(page, "移动端体验").tap();
  const field = page.getByLabel("群消息", { exact: true });
  await field.fill("一起确认");
  await page.getByLabel("查看群资料").tap();
  await page.getByLabel("在群消息中提及工程师").tap();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await field.inputValue(), "一起确认 @工程师 ");
  assert.equal(await page.evaluate(() => window.mockRpc.some(r => r.method === "group.send")), false);
});
