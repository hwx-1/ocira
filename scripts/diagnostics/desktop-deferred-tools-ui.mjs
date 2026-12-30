/**
 * Browser UI check using the synthetic daemon. Start desktop Vite locally first.
 * PLAYWRIGHT_MODULE and CHROMIUM_PATH optionally point at an isolated browser setup.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = `http://127.0.0.1:${port}`;
const executablePath = process.env.CHROMIUM_PATH;
const browser = await chromium.launch({ headless: true, executablePath, ...(process.env.CHROMIUM_SINGLE_PROCESS ? { args: ["--single-process", "--no-sandbox"] } : {}) });

async function connectFixture() {
  // Reuse Vite's versioned module URL after a hot update. A second copy of
  // the store would control a different shell from the one visible here.
  const loaded = performance.getEntriesByType("resource").map(entry => entry.name);
  const moduleUrl = path => loaded.find(url => new URL(url).pathname === path) ?? path;
  const { daemonRpc } = await import(moduleUrl("/src/lib/daemon-rpc.ts"));
  const { useShell } = await import(moduleUrl("/src/store/shell.ts"));
  window.deferredFixture = {
    writeFile: params => daemonRpc.request("fs.write", params),
    terminals: async () => (await daemonRpc.request("terminal.list", {})).terminals.map(t => t.terminalId),
    openDock: (tab) => useShell.getState().openDockTab(tab),
    showDock: (open) => useShell.getState().setDockOpen(open)
  };
}

async function openWorkspace(context) {
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.setDefaultTimeout(30_000);
  page.on("request", request => requests.push(request.url()));
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html", { waitUntil: "domcontentloaded" });
  await page.locator('header.oc-toolbar button[aria-controls="right-tools-dock"][aria-expanded]').first().waitFor();
  assert(!requests.some(url => /TerminalPane|monaco-setup|BotCreateFlow|BotsPanel|SettingsShell/.test(url)), "Unused tools loaded eagerly");
  await page.evaluate(connectFixture);
  return { page, requests, errors };
}

const contextOptions = { locale: "zh-CN", viewport: { width: 1440, height: 1000 } };
try {
  const context = await browser.newContext(contextOptions);
  const { page, requests, errors } = await openWorkspace(context);
  const terminals = () => page.evaluate(() => window.deferredFixture.terminals());
  const select = tab => page.evaluate(tab => window.deferredFixture.openDock(tab), tab);
  const show = visible => page.evaluate(visible => window.deferredFixture.showDock(visible), visible);

  assert.deepEqual(await terminals(), []);
  await page.getByTitle(/^为登录接口补充错误处理与单元测试/).click();
  const plan = page.locator(".oc-task-activity [data-plan-floating]");
  const composer = page.locator(".oc-task-footer .oc-composer");
  await plan.waitFor();
  const decision = page.locator(".oc-task-activity .oc-decision");
  await decision.waitFor();
  assert.equal(await plan.count(), 1);
  assert.equal(await page.locator("[data-live-activity]").count(), 0);
  const initialComposer = await composer.boundingBox();
  const decisionRect = await decision.boundingBox();
  const planRect = await plan.boundingBox();
  assert.ok(decisionRect.y + decisionRect.height <= planRect.y && planRect.y + planRect.height <= initialComposer.y,
    "the decision sits above a single plan row and both precede the composer");
  for (const rect of [decisionRect, planRect]) {
    assert.ok(Math.abs(rect.x - initialComposer.x) < 2 && Math.abs(rect.width - initialComposer.width) < 2,
      "composer, plan and approval share the same column");
  }
  const transcript = page.locator(".oc-thread-body");
  const initialTranscript = await transcript.boundingBox();
  await plan.getByRole("button", { name: /展开计划进度表/ }).click();
  const checklist = plan.getByRole("region", { name: "计划进度表" });
  await checklist.waitFor();
  assert.deepEqual(await composer.boundingBox(), initialComposer);
  assert.deepEqual(await transcript.boundingBox(), initialTranscript);
  await checklist.getByRole("button", { name: /编写 api.ts 单元测试/ }).click();
  await page.locator('[data-display="board"] [data-pane="step"]').waitFor();
  assert.equal(await plan.getAttribute("data-plan-floating"), "closed");
  await page.keyboard.press("Escape");
  await page.locator('[data-display="board"] [data-pane="step"]').waitFor({ state: "hidden" });
  await page.locator('[data-display="board"]').focus();
  await page.keyboard.press("Escape");
  await page.locator("[data-execution-overlay]").waitFor({ state: "hidden" });
  assert.deepEqual(await composer.boundingBox(), initialComposer);
  console.log("PASS one plan row, stable transcript and composer, plan opens the selected step");
  // Click the actual task thread, rather than driving the store to simulate its controls.
  await page.getByText("梳理项目结构并生成 README", { exact: true }).first().click();
  const header = page.locator("[data-thread-header]");
  const actions = header.getByRole("button", { name: /梳理项目结构并生成 README · 会话操作$/ });
  const opener = page.locator("header.oc-toolbar").getByRole("button", { name: "任务详情", exact: true });
  const dock = page.getByRole("complementary", { name: "右侧工作面板" });
  const closeDock = dock.getByRole("button", { name: "收起右侧工作面板" });
  const noOverlap = async () => {
    const geometry = await header.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const visible = [...el.querySelectorAll("button")].map(b => b.getBoundingClientRect())
        .filter(box => box.width && box.height).sort((a, b) => a.left - b.left);
      return rect.width >= 1 && el.scrollWidth <= el.clientWidth + 1
        && visible.every((box, i) => box.left >= rect.left - 1 && box.right <= rect.right + 1 &&
          (!i || box.left >= visible[i - 1].right - 1));
    });
    assert(geometry, "task header controls overlap or extend outside their pane");
  };
  for (const width of [1440, 1024, 820]) {
    await page.setViewportSize({ width, height: 900 });
    await noOverlap();
  }
  await page.setViewportSize(contextOptions.viewport);
  assert.equal(await header.getByRole("button", { name: /打开浏览器|打开代码审查|查看云端历史|刷新任务事件|打开 Web/ }).count(), 0);
  // A single title bar owns thread actions. The board must leave the split view and composer alone.
  assert.equal(await page.locator(".oc-task h1").count(), 1);
  await header.getByRole("heading").getByText("梳理项目结构并生成 README").waitFor();
  await dock.waitFor({ state: "hidden" });
  const board = page.locator('[data-execution-overlay][data-display="board"]');
  const mini = page.locator('[data-execution-overlay][data-display="activity"]');
  const trigger = header.getByRole("button", { name: "执行视图", exact: true });
  const footer = page.locator(".oc-task-footer");
  const settleLayout = () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(animation => animation instanceof CSSTransition)
      .map(animation => animation.finished));
  });
  await settleLayout();
  const footerBox = await footer.boundingBox();
  const headerBox = await header.boundingBox();
  await trigger.click();
  await board.locator(".oc-flow-titlebar").waitFor();
  const box = await board.boundingBox();
  assert(Math.abs(box.width / headerBox.width - .9) < .01 && Math.abs(box.height / contextOptions.viewport.height - .36) < .01);
  assert(Math.abs(box.x + box.width / 2 - headerBox.x - headerBox.width / 2) < 1);
  const topGap = box.y - (headerBox.y + headerBox.height);
  assert(topGap >= 0 && topGap <= 20 && box.y + box.height < footerBox.y);
  await board.getByRole("button", { name: "执行记录" }).click();
  const log = board.locator('[data-pane="log"]');
  await log.waitFor();
  await page.keyboard.press("Escape");
  await log.waitFor({ state: "hidden" });
  await board.getByRole("button", { name: "收起为小窗" }).click();
  await page.setViewportSize({ width: 900, height: 680 });
  await mini.and(page.locator('[data-layout="slim"]')).waitFor();
  await settleLayout();
  await page.locator(".oc-thread-scroll").evaluate(el => { el.scrollTop = 0; });
  const slimBox = await mini.boundingBox();
  const promptBox = await page.locator(".oc-thread-prompt").first().boundingBox();
  assert(slimBox.y + slimBox.height <= promptBox.y, "the narrow preview clears the first user message");
  await page.setViewportSize(contextOptions.viewport);
  await mini.and(page.locator('[data-layout="compact"]')).waitFor();
  await mini.getByRole("button", { name: "收起执行视图" }).click();
  await mini.waitFor({ state: "hidden" });
  await settleLayout();
  assert.deepEqual(await footer.boundingBox(), footerBox);
  assert.deepEqual(await header.boundingBox(), headerBox);
  assert.equal(await dock.isVisible(), false);
  console.log("PASS one thread title, non-modal execution view, local log and stable composer");
  await actions.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("dialog", { name: "会话操作" });
  await menu.getByRole("button", { name: "云端历史" }).click();
  await menu.getByText(/当前任务的云端同步|当前引擎不支持云端历史/).waitFor();
  await menu.getByRole("button", { name: "会话操作" }).click();
  await menu.getByRole("button", { name: "本会话记忆" }).click();
  await menu.locator("[data-thread-memory]").waitFor();
  await page.keyboard.press("Escape");
  await actions.waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label")?.endsWith(" · 会话操作"));
  await actions.click();
  await menu.getByRole("button", { name: "刷新任务事件" }).click();
  await menu.waitFor({ state: "hidden" });
  await dock.waitFor({ state: "hidden" });
  await opener.click();
  await dock.waitFor();
  assert.equal(await header.getByRole("button", { name: /工作面板/ }).count(), 0);
  await noOverlap();
  await page.setViewportSize({ width: 1040, height: 820 });
  await noOverlap();
  await page.setViewportSize(contextOptions.viewport);
  await closeDock.click();
  await dock.waitFor({ state: "hidden" });
  await opener.click();
  await dock.waitFor();
  await dock.getByRole("button", { name: "添加功能标签" }).click();
  await dock.getByRole("group", { name: "所有工具" }).getByRole("button", { name: "代码审查" }).click();
  await dock.getByRole("tab", { name: "代码审查" }).waitFor();
  await closeDock.click();
  await dock.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "任务详情");
  await opener.click();
  await dock.waitFor();
  await dock.getByRole("button", { name: "添加功能标签" }).click();
  await dock.getByRole("group", { name: "所有工具" }).getByRole("button", { name: "浏览器" }).click();
  await page.locator("#dock-pane-browser").waitFor();
  assert(!requests.some(url => /TerminalPane/.test(url)));
  assert.deepEqual(await terminals(), []);
  // Exercise the same one-shot navigation used by browser.open from the daemon.
  const preview = origin + "/browser-panel-fixture";
  await page.route(preview, route => route.fulfill({ contentType: "text/html", body: "<h1>Browser panel fixture</h1>" }));
  await show(false);
  await page.evaluate(url => window.dispatchEvent(new CustomEvent("myagent:open-browser", { detail: { url } })), preview);
  const iframe = page.locator('iframe[title="browser-preview"]');
  await iframe.contentFrame().getByText("Browser panel fixture").waitFor();
  await show(false);
  await show(true);
  assert.equal(await iframe.getAttribute("src"), preview);
  await page.getByRole("button", { name: "关闭 浏览器", exact: true }).click();
  await iframe.waitFor({ state: "detached" });
  await select("browser");
  await page.locator("#dock-pane-browser").getByPlaceholder("搜索或输入网址").waitFor();
  assert.equal(await iframe.count(), 0, "Closing the browser tab must discard a previous navigation");
  console.log("PASS browser request opens the dock and does not replay on a fresh tab");
  console.log("PASS task header, keyboard actions, split pane bounds, dock navigation, focus return");

  await select("terminal");
  await page.waitForFunction(async () => (await window.deferredFixture.terminals()).length === 1);
  await page.getByText("/bin/zsh", { exact: false }).first().waitFor();
  const first = await terminals();
  for (let round = 0; round < 20; round++) {
    await show(false);
    await page.locator("#dock-pane-terminal").waitFor({ state: "hidden" });
    await show(true);
    await page.locator("#dock-pane-terminal").waitFor();
    assert.deepEqual(await terminals(), first);
  }
  await page.getByRole("button", { name: "关闭 终端", exact: true }).click();
  await page.waitForFunction(async () => (await window.deferredFixture.terminals()).length === 0);
  await select("terminal");
  await page.waitForFunction(async () => (await window.deferredFixture.terminals()).length === 1);
  assert.notDeepEqual(await terminals(), first);
  assert.deepEqual(errors, []);

  // Two selected folders, same relative path. Opening the pair again must preserve a dirty model.
  const editorContext = await browser.newContext(contextOptions);
  await editorContext.addInitScript(() => {
    localStorage.setItem("myagent.desktop.workspace", "/Users/dev/projects/fitness-tracker");
    localStorage.setItem("myagent.desktop.isolation", "local");
  });
  const { page: editor, errors: editorErrors } = await openWorkspace(editorContext);
  await editor.getByRole("button", { name: "fitness-tracker", exact: true }).last().click();
  await editor.getByTitle("将 agent-platform 添加为附加目录").click();
  await editor.getByTitle("设为主目录", { exact: true }).click();
  await editor.getByTitle("设为主目录", { exact: true }).focus();
  await editor.keyboard.press("Escape");
  await editor.evaluate(async () => {
    await window.deferredFixture.writeFile({ path: "/Users/dev/projects/agent-platform/README.md", content: "Other project" });
    window.deferredFixture.openDock("files");
  });
  const quickOpen = editor.getByTitle("快速打开文件（⌘P）").first();
  const picker = editor.locator(".quick-open");
  const firstTab = editor.getByRole("tab", { name: /fitness-tracker\/README/ });
  const secondTab = editor.getByRole("tab", { name: /agent-platform\/README/ });
  const files = editor.locator("#dock-pane-files");
  const fileMenu = files.getByRole("button", { name: "文件树操作" });
  const pendingChanges = files.getByRole("button", { name: /待审阅 .*处 Agent 改动/ });
  await files.locator("[data-tree-only]").getByRole("tree").waitFor();
  assert.equal(await pendingChanges.count(), 0, "a new task must not surface another thread's approval");
  assert.equal(await files.locator(".oc-file-empty").count(), 0);
  await files.locator(".oc-choice").click();
  await editor.getByRole("menuitemradio", { name: "fitness-tracker", exact: true }).click();
  // A changed directory's accessible name may include its Git status.
  const folder = files.getByRole("treeitem", { name: /^src\b/ });
  const child = files.getByRole("treeitem", { name: /^lib\b/ });
  await folder.focus();
  await editor.keyboard.press("ArrowRight");
  await child.waitFor();
  await editor.keyboard.press("ArrowRight");
  assert(await child.evaluate(el => el === document.activeElement));
  await editor.keyboard.press("ArrowLeft");
  assert(await folder.evaluate(el => el === document.activeElement));
  await editor.keyboard.press("ArrowLeft");
  assert.equal(await folder.getAttribute("aria-expanded"), "false");
  for (const [action, input] of [
    ["新建文件", editor.getByPlaceholder("文件名，如 notes.md")],
    ["用路径引入…", editor.getByRole("textbox", { name: "文件夹绝对路径" })]
  ]) {
    await fileMenu.click();
    await editor.getByRole("menuitem", { name: action, exact: true }).click();
    await input.waitFor();
    assert(await input.evaluate(el => el === document.activeElement), "keyboard focus moves to the requested field");
    await editor.keyboard.press("Escape");
    await input.waitFor({ state: "hidden" });
  }
  await quickOpen.click();
  await picker.getByRole("checkbox", { name: "选择 fitness-tracker/README.md" }).check();
  await picker.getByRole("checkbox", { name: "选择 agent-platform/README.md" }).check();
  await picker.getByRole("button", { name: /打开所选/ }).click();
  await secondTab.waitFor();
  assert.equal(await secondTab.getAttribute("aria-selected"), "true");
  await firstTab.click();
  const lines = editor.locator(".monaco-editor .view-lines");
  await lines.getByText(/fitness-tracker/).first().click();
  await editor.keyboard.press("End");
  await editor.keyboard.insertText("draft-sentinel");
  await firstTab.locator("[aria-label=未保存]").waitFor();
  await quickOpen.click();
  await picker.getByRole("textbox").fill("README");
  for (const key of ["Shift+Enter", "ArrowDown", "Shift+Enter", "Enter"]) await editor.keyboard.press(key);
  await picker.waitFor({ state: "hidden" });
  await secondTab.click();
  await lines.getByText(/Other.project/).first().waitFor();
  await firstTab.click();
  await lines.getByText(/draft-sentinel/).first().waitFor();
  for (const [title, path] of [
    [/^为登录接口补充错误处理与单元测试/, "src/lib/api.test.ts"],
    [/^继续检查并修复发现的问题。/, "src/index.css"]
  ]) {
    await editor.getByTitle(title).first().click();
    await files.locator(".review-path").filter({ hasText: path }).waitFor();
    assert.equal(await pendingChanges.innerText(), "待审阅 1 处 Agent 改动");
    await files.locator(".review-pane .monaco-diff-editor").waitFor();
    assert(!/不是目录|文件不存在/.test(await files.innerText()));
  }
  await editor.getByTitle("梳理项目结构并生成 README", { exact: true }).click();
  await pendingChanges.waitFor({ state: "detached" });
  await lines.getByText(/draft-sentinel/).first().waitFor();
  assert.deepEqual(editorErrors, []);
  await editorContext.close();
  console.log("PASS file menu focus, conversation-specific reviews, multi-project quick open and unsaved tabs");

  // Reload JS after clearing dock preferences so the dynamic import is requested again.
  await page.evaluate(() => localStorage.clear());
  await page.route("**/src/components/shell/TerminalPane.tsx*", route => route.abort());
  await page.reload({ waitUntil: "domcontentloaded" });
  const toolbarToggle = page.locator('header.oc-toolbar button[aria-controls="right-tools-dock"][aria-expanded]').first();
  await toolbarToggle.waitFor();
  await page.evaluate(connectFixture);
  await select("terminal");
  await page.getByRole("alert").filter({ hasText: "无法加载此页面" }).waitFor();
  assert.deepEqual(await terminals(), []);
  await page.getByRole("button", { name: "收起右侧工作面板" }).first().click();
  await dock.waitFor({ state: "hidden" });
  assert.equal(await toolbarToggle.getAttribute("aria-expanded"), "false");
  console.log("PASS deferred loading, terminal restore/close, and chunk failure isolated from workspace");
} finally {
  await browser.close();
}
