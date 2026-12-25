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
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1120, height: 800 } });
  page.setDefaultTimeout(12_000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html?documents=1", { waitUntil: "domcontentloaded" });
  await page.getByText("梳理项目结构并生成 README", { exact: true }).first().click();
  const reply = page.locator('[data-assistant-reply="final"]').last();
  const button = name => reply.getByRole("button", { name, exact: true });
  const dialog = page.getByRole("dialog", { name: "新人指南.md" });
  await button("阅读完整指南").click();
  await dialog.getByRole("cell", { name: "客户端" }).waitFor();
  assert.equal(await reply.getByText("历史版本", { exact: true }).count(), 1);
  assert.equal(await button("历史版本").count(), 0);
  assert.equal(await page.locator('a[href^="artifact:"]').count(), 0);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await button("阅读完整指南").evaluate(node => document.activeElement === node), true);
  await button("项目指南").click();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await button("查看 新人指南.md").click();
  const download = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "保存" }).click();
  const file = await download;
  assert.equal(file.suggestedFilename(), "新人指南.md");
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  assert(text.startsWith("# 新人指南"));
  assert(text.includes("pnpm dev"));
  assert.deepEqual(errors, []);
  console.log("Verified Markdown links, table cells, missing files, keyboard focus, preview and UTF-8 download");
} finally {
  await browser.close();
}
