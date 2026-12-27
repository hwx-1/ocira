// Run against the Vite mock desktop, e.g. node scripts/diagnostics/desktop-bot-avatars-ui.mjs 1420
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = "http://127.0.0.1:" + Number(process.argv[2] || 1420);
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1240, height: 850 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.routeWebSocket?.(url => url.host === new URL(origin).host && url.pathname === "/", () => {});
  await page.goto(origin + "/mock.html");
  const button = name => page.getByRole("button", { name, exact: true });
  await page.getByTitle("新建 Bot", { exact: true }).first().click();
  await page.getByText("从空白开始", { exact: true }).first().click();
  const trigger = page.getByTitle("更换头像与主题色");
  await trigger.click();
  const picker = page.getByRole("group", { name: "Ocira 笑扣小队" });
  await picker.waitFor();
  const options = picker.locator("button[aria-pressed]");
  const option = id => options.filter({ has: page.locator('[data-avatar="' + id + '"]') });
  assert.equal(await options.count(), 12);
  const sources = new Set();
  for (const item of await options.all()) {
    const id = await item.locator(".bot-avatar").getAttribute("data-avatar");
    await item.hover();
    const preview = picker.locator('[data-preview-avatar="' + id + '"] img');
    const info = await preview.evaluate(async img => {
      await img.decode();
      return [img.src, img.naturalWidth, img.naturalHeight];
    });
    sources.add(info[0]);
    assert.deepEqual(info.slice(1), [256, 256]);
  }
  assert.equal(sources.size, 12);
  await option("search").focus();
  await page.keyboard.press("Enter");
  assert.equal(await option("search").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "hidden" });
  await trigger.locator('[data-avatar="search"]').waitFor();
  const dialog = page.getByRole("dialog", { name: "创建 Bot" });
  await dialog.locator('input:not([type]),input[type="text"]').first().fill("头像测试员");
  await dialog.getByRole("button", { name: "创建 Bot", exact: true }).click();
  await dialog.waitFor({ state: "detached" });
  const member = page.locator(".oc-bot-shortcuts button").filter({ hasText: "头像测试员" });
  await member.locator('[data-avatar="search"]').waitFor();
  await page.getByTitle("Bot 设置", { exact: true }).click();
  const edit = button("Bot 头像");
  await edit.click();
  assert.equal(await option("search").getAttribute("aria-pressed"), "true");
  await option("sun").click();
  await edit.locator('[data-avatar="sun"]').waitFor();
  await button("取消").click();
  await edit.locator('[data-avatar="search"]').waitFor();
  await edit.click();
  await option("wrench").click();
  await button("保存设置").click();
  await member.locator('[data-avatar="wrench"]').waitFor({ state: "attached" });
  await edit.click();
  assert.equal(await option("wrench").getAttribute("aria-pressed"), "true");
  assert.deepEqual(errors, []);
  console.log("Passed portrait decoding, previews, keyboard selection, creation, cancel, save and reopen.");
} finally {
  await browser.close();
}
