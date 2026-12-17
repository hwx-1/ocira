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

async function openWorkspace(context) {
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.setDefaultTimeout(30_000);
  page.on("request", request => requests.push(request.url()));
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "打开右侧工作面板" }).first().waitFor();
  assert(!requests.some(url => /TerminalPane|monaco-setup|BotCreateFlow|BotsPanel|SettingsShell/.test(url)), "Unused tools loaded eagerly");
  await page.evaluate(async () => {
    const { daemonRpc } = await import("/src/lib/daemon-rpc.ts");
    const { useShell } = await import("/src/store/shell.ts");
    window.deferredFixture = {
      terminals: async () => (await daemonRpc.request("terminal.list", {})).terminals.map(t => t.terminalId),
      openDock: (tab) => useShell.getState().openDockTab(tab),
      showDock: (open) => useShell.getState().setDockOpen(open)
    };
  });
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
  await select("browser");
  await page.locator("#dock-pane-browser").waitFor();
  assert(!requests.some(url => /TerminalPane/.test(url)));
  assert.deepEqual(await terminals(), []);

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

  // Reload JS after clearing dock preferences so the dynamic import is requested again.
  await page.evaluate(() => localStorage.clear());
  await page.route("**/src/components/shell/TerminalPane.tsx*", route => route.abort());
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "打开右侧工作面板" }).first().waitFor();
  await page.evaluate(async () => {
    const { useShell } = await import("/src/store/shell.ts");
    useShell.getState().openDockTab("terminal");
  });
  await page.getByRole("alert").filter({ hasText: "无法加载此页面" }).waitFor();
  assert.deepEqual(await page.evaluate(async () => {
    const { daemonRpc } = await import("/src/lib/daemon-rpc.ts");
    return (await daemonRpc.request("terminal.list", {})).terminals;
  }), []);
  await page.getByRole("button", { name: "收起右侧工作面板" }).first().click();
  await page.getByRole("button", { name: "打开右侧工作面板" }).first().waitFor();
  console.log("PASS deferred loading, terminal restore/close, and chunk failure isolated from workspace");
} finally {
  await browser.close();
}
