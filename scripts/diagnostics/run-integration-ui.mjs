/** Groups → Runs smoke test. Synthetic RPC only; see docs/run-integration.md. */
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = "http://127.0.0.1:" + port;
const screenshots = process.argv[3];
if (screenshots) await mkdir(screenshots, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, locale: "zh-CN" });
  const errors = [];
  page.setDefaultTimeout(30_000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const fill = (label, text) => page.getByLabel(label, { exact: true }).fill(text);
  const calls = () => page.evaluate(() => window.invocations);

  await page.goto(origin + "/scripts/diagnostics/run-integration.html");
  await click("运行");
  await page.getByPlaceholder(/Run 目标/).fill("Export flow");
  await click("新建 Run");
  await click("接口约定");
  await fill("负责人确认的接口约定", "API：输入为空返回空字符串。");
  await click("确认接口版本");
  await click("隔离候选");
  for (const [name, scope, command] of [["实现导出", "src/export.cjs", "npm test"], ["测试三种输入", "tests/export.cjs", "npm run lint"]]) {
    await fill("新任务指令", name);
    await fill("可写范围", scope);
    await fill("验收命令", command);
    await page.getByRole("radio").check();
    await click("添加任务");
    await page.getByText(name, { exact: true }).first().waitFor();
  }
  await click("组合验收");
  await fill("新任务指令", "确认三个测试用例");
  const choices = page.getByRole("checkbox");
  assert.equal(await choices.count(), 2);
  await choices.nth(0).check();
  assert(await button("创建组合验收").isDisabled());
  await choices.nth(1).check();
  await page.getByText("自动复验：npm test、npm run lint").waitFor();
  await fill("验收命令", "git diff --check");
  await click("创建组合验收");
  await page.getByText(/3\/3 项通过/).waitFor();
  await button("审阅工作树").first().click();
  await click("查看");
  await page.getByText(/单项候选仅供审阅/).waitFor();
  assert.equal(await button("应用回主工作区").count(), 0);
  await page.getByTitle("关闭抽屉").click();
  await button("审阅工作树").last().click();
  await click("查看");
  await page.getByText("查看变更内容", { exact: true }).click();
  await page.getByText(/module.exports/).waitFor();
  await click("应用回主工作区");
  await click("取消");
  assert.equal((await calls()).filter(x => x.method === "worktree.apply").length, 0);
  await click("应用回主工作区");
  if (screenshots) await page.screenshot({ path: join(screenshots, "Run-review.png") });
  await click("确认应用");
  await page.getByText(/已应用/).first().waitFor();
  const trace = await calls();
  const applied = trace.filter(x => x.method === "worktree.apply");
  assert.deepEqual(applied, [{ method: "worktree.apply", data: { taskId: "tD" } }]);
  const add = trace.filter(x => x.method === "run.taskCreate").map(x => x.data);
  assert.deepEqual(add.map(x => x.deps), [[], ["A"], ["A"], ["B", "C"]]);
  assert.deepEqual(add[3].contract, { kind: "integration", checks: ["git diff --check"] });
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: "PASS", trace: trace.map(x => x.method), add, applied, errors }, null, 2));
} finally {
  await browser.close();
}
