/**
 * Optional manual smoke check for the synthetic desktop fixture. Start Vite in apps/desktop,
 * install Playwright + Chromium in your test environment (not a runtime dependency), then run
 * node scripts/diagnostics/editor-migration-ui.mjs 1420 [optional-screenshot-directory]
 * PLAYWRIGHT_MODULE may point to an external Playwright installation's absolute module path.
 */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = "http://127.0.0.1:" + port;
const screenshots = process.argv[3];
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "zh-CN" });
  const capture = async name => { if (screenshots) await page.screenshot({ path: join(screenshots, name + ".png") }); };
  page.setDefaultTimeout(90_000);
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html?migration=1", { waitUntil: "domcontentloaded", timeout: 180_000 });

  const modal = page.locator("[data-editor-migration]");
  const button = name => modal.getByRole("button", { name, exact: true });
  const checkbox = name => modal.getByRole("checkbox", { name, exact: typeof name === "string" });
  await button("直接开始").waitFor();
  await capture("Ocira-Welcome");
  assert(await button("扫描所选来源").isDisabled());
  await button("直接开始").click();
  assert.equal(await page.evaluate(() => localStorage.getItem("ocira.desktop.editorMigration.v1")), "skipped");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.getByText("新建任务", { exact: true }).first().waitFor();
  assert.equal(await modal.count(), 0);

  await page.evaluate(() => window.dispatchEvent(new CustomEvent("myagent:open-settings", { detail: { section: "import" } })));
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.locator("[data-settings-section=import]").waitFor();
  await settings.getByRole("button", { name: "从其他编辑器迁移" }).click();
  for (const source of ["VS Code", "Cursor", "Codex"]) await checkbox(source).check();
  for (const category of ["Codex · 规则与技能", "Codex · 历史对话"]) {
    assert(!await checkbox(category).isChecked());
    await checkbox(category).check();
  }
  await capture("Ocira-Sources");
  await button("扫描所选来源").click();
  await button("确认导入 2 项").waitFor();
  for (const row of [/代码字号.*VS Code/, /代码字号.*Cursor/, /优化编辑器启动速度/, /本地项目约定/]) assert(!await checkbox(row).isChecked());
  await checkbox(/代码字号.*Cursor/).check();
  await checkbox(/代码字号.*VS Code/).check();
  assert(!await checkbox(/代码字号.*Cursor/).isChecked());
  await checkbox(/优化编辑器启动速度/).check();
  await checkbox(/本地项目约定/).check();
  await capture("Ocira-Preview");
  await page.setViewportSize({ width: 420, height: 720 });
  assert(await modal.evaluate(node => node.scrollWidth <= node.clientWidth));
  await capture("Ocira-Narrow");
  await page.setViewportSize({ width: 1280, height: 900 });
  await button("确认导入 5 项").click();
  await button("撤销本次导入").waitFor();
  const fontSize = () => page.evaluate(() => JSON.parse(localStorage.getItem("myagent.desktop.prefs")).codeFontSize);
  assert.equal(await fontSize(), 15);
  await capture("Ocira-Receipt");
  await button("完成").click();
  await settings.getByRole("button", { name: "待审阅" }).click();
  await modal.getByText(/Codex · 规则 · 本地项目约定/).click();
  await modal.getByText(/演示项目使用 <Example/).waitFor();
  assert.equal(await modal.locator("pre > *").count(), 0);
  await button("移除副本").click();
  await button("确认移除").click();
  await modal.getByText("暂无待审阅内容。").waitFor();
  await page.keyboard.press("Escape");
  await settings.getByRole("button", { name: "导入记录" }).click();
  await modal.getByRole("button", { name: /新增 5 项/ }).click();
  await button("撤销本次导入").click();
  await button("确认撤销").click();
  await modal.getByText(/已撤销 5 项/).waitFor();
  assert.equal(await fontSize(), null);
  await button("完成").click();
  console.log("PASS editor migration: skip, import, AI consent, conflicts, device settings, review queue, undo.");
} finally {
  await browser.close();
}
