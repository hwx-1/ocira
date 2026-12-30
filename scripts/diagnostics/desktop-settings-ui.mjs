/**
 * Run against the desktop Vite dev server: node scripts/diagnostics/desktop-settings-ui.mjs 1420
 * Uses the synthetic daemon and a temporary browser profile. No system grants, installs or cloud requests.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = `http://127.0.0.1:${Number(process.argv[2] || 1420)}`;
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1180, height: 850 } });
  page.setDefaultTimeout(15000);
  const failures = [];
  page.on("pageerror", error => failures.push(error.message));
  page.on("console", msg => { if (msg.type() === "error") failures.push(msg.text()); });
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  // Do not let a Vite hot reload reset the mock session during the navigation checks.
  await page.routeWebSocket?.(url => url.host === new URL(origin).host && url.pathname === "/", () => {});
  await page.goto(origin + "/mock.html");
  await page.getByTitle("梳理项目结构并生成 README", { exact: true }).first().waitFor();
  const dialog = page.locator("[data-settings-shell]");
  const search = dialog.locator("[data-settings-search]");
  const route = id => dialog.locator(`[data-settings-route="${id}"]`);
  const content = id => dialog.locator(`[data-settings-section="${id}"] ${id === "plugins" ? "[data-plugin-add]" : ".settings-description"}`);
  const button = name => dialog.getByRole("button", { name, exact: true });
  const tab = name => dialog.getByRole("tab", { name, exact: true });
  const open = async section => {
    await page.evaluate(section => window.dispatchEvent(new CustomEvent("myagent:open-settings", { detail: { section } })), section);
    await content(section).waitFor();
  };
  await open("appearance");
  const resize = button("全屏设置");
  const initialLayout = await resize.getAttribute("aria-pressed");
  await resize.click();
  assert.notEqual(await resize.getAttribute("aria-pressed"), initialLayout);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await open("appearance");
  assert.notEqual(await resize.getAttribute("aria-pressed"), initialLayout);
  await resize.click();
  assert.equal(await resize.getAttribute("aria-pressed"), initialLayout);
  const ids = await dialog.locator("[data-settings-route]").evaluateAll(items => items.map(el => el.dataset.settingsRoute));
  assert.equal(ids.length, 22);
  assert.equal(new Set(ids).size, 22);
  assert.equal(await dialog.locator(".settings-group-toggle[aria-expanded=true]").count(), 2);
  assert.equal(await route("git").isVisible(), false);
  await button("开发设置").click();
  await route("git").click();
  await content("git").waitFor();
  await page.keyboard.press("Control+f");
  assert(await search.evaluate(el => el === document.activeElement));
  await search.fill("番茄钟");
  await dialog.getByText("没有匹配的设置").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert(await content("git").isVisible());

  await search.fill("终端");
  await search.press("ArrowDown");
  await page.keyboard.press("Enter");
  await content("general").waitFor();
  const shell = dialog.getByLabel("集成终端 Shell", { exact: true });
  await shell.fill("/test/draft");
  await tab("执行权限").click();
  assert.equal(await shell.isVisible(), false);
  await search.fill("终端");
  await search.press("Enter");
  await shell.waitFor();
  assert.equal(await shell.inputValue(), "/test/draft");
  await shell.press("Escape");
  assert.notEqual(await shell.inputValue(), "/test/draft");

  await route("appearance").click();
  await button("深色").click();
  await page.locator("html[data-theme=dark]").waitFor();
  await button("松绿").click();
  await button("自定义配色").click();
  const bg = dialog.getByRole("textbox", { name: "背景色", exact: true });
  await bg.fill("#212331");
  await bg.press("Enter");
  await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-settings-shell]")).backgroundColor === "rgb(33, 35, 49)");
  await resize.click();
  assert.equal(await dialog.evaluate(node => getComputedStyle(node).backgroundColor), "rgb(33, 35, 49)");
  await button("返回主题").click();
  const file = page.waitForEvent("download");
  await button("导出主题").click();
  const theme = JSON.parse(await readFile(await (await file).path(), "utf8"));
  assert.equal(theme.darkPalette.background, "#212331");
  assert.equal(theme.darkPalette.accent, "green");
  await button("重置外观").click();
  await dialog.locator("input[type=file]").setInputFiles({
    name: "theme.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(theme))
  });
  await page.locator("html[data-theme=dark][data-accent=green]").waitFor();
  await route("shortcuts").click();
  await dialog.locator("button.settings-key").first().click();
  await dialog.locator("[data-shortcut-recorder]").press("Escape");
  assert(await content("shortcuts").isVisible());
  await route("account").click();
  await button("编辑昵称").click();
  await dialog.getByRole("textbox", { name: "显示昵称" }).fill("设置回归");
  await button("保存").click();
  await route("account").getByText("设置回归").waitFor();
  await open("plugins");
  const install = button("安装插件");
  await install.click();
  const installer = page.getByRole("dialog", { name: "安装插件", exact: true });
  const local = installer.getByRole("button", { name: "本地文件", exact: true });
  const pluginPath = installer.getByPlaceholder("本地插件目录或绝对路径");
  const importFolder = installer.getByRole("button", { name: "导入文件夹", exact: true });
  await local.click();
  await pluginPath.fill("/tmp/fixture");
  assert(await importFolder.isDisabled());
  await installer.getByRole("checkbox").click();
  assert(await importFolder.isEnabled());
  await page.keyboard.press("Escape");
  await installer.waitFor({ state: "hidden" });
  await install.click();
  await local.click();
  assert.equal(await pluginPath.inputValue(), "/tmp/fixture");
  assert(await importFolder.isDisabled());
  await page.keyboard.press("Escape");
  await installer.waitFor({ state: "hidden" });

  const checkFit = async id => {
    assert(await dialog.locator(".settings-main").evaluate(el => el.scrollWidth <= el.clientWidth + 1), id);
    assert.equal(await dialog.locator(".settings-tab-panel:visible").count(), 1, id);
  };
  for (const width of [1180, 672, 398]) {
    await page.setViewportSize({ width, height: 850 });
    for (const id of ids) {
      await open(id);
      const tabs = dialog.getByRole("tab");
      assert.equal(await dialog.locator("[data-settings-route][aria-current]").count(), 1);
      assert(await dialog.locator(".settings-main").evaluate(el => el.scrollWidth <= el.clientWidth + 1), id);
      for (const trigger of await tabs.all()) {
        await trigger.click();
        await checkFit(id);
      }
    }
  }
  await button("打开设置导航").click();
  await search.waitFor();
  assert(await dialog.locator(".settings-pane").evaluate(node => node.inert));
  await search.press("Escape");
  await search.waitFor({ state: "hidden" });
  await button("打开设置导航").click();
  await route("general").click();
  await content("general").waitFor();
  assert.equal(await search.isVisible(), false);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await open("appearance");
  await page.keyboard.press("Control+f");
  await search.waitFor();
  assert(await search.evaluate(el => el === document.activeElement));
  assert.deepEqual(failures, []);
  console.log("PASS desktop settings: 22 destinations, tabs, keyboard, drafts, themes, nickname and narrow navigation.");
} finally {
  await browser.close();
}
