/** Desktop browser smoke using known synthetic delegated task events. Start desktop Vite locally. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 820 } });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html?delegate=1&delegateStop=1&delegateSteer=1&delegateRedaction=1", { waitUntil: "domcontentloaded" });
  await page.getByText("梳理项目结构并生成 README", { exact: true }).first().click();
  const current = page.getByRole("button", { name: "打开子任务记录：检查文档链接" });
  const card = page.getByRole("button", { name: /多 Agent 并发协同/ });
  if (await card.getAttribute("aria-expanded") === "false") await card.click();
  await current.click();
  const dialog = page.getByRole("dialog", { name: "检查文档链接" });
  await dialog.getByText("12 个链接已通过", { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "加载更早记录" }).click();
  await dialog.getByText("检查 README 内部链接", { exact: true }).waitFor();
  assert.equal(await dialog.getByText("12 个链接已通过", { exact: true }).count(), 1);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await current.evaluate(node => node === document.activeElement), true);
  await page.getByRole("button", { name: "打开子任务记录：旧版任务" }).click();
  const legacy = page.getByRole("dialog", { name: "旧版任务" });
  await legacy.getByText(/没有可读取的独立记录/).waitFor();
  assert.equal(await page.getByText("12 个链接已通过", { exact: true }).count(), 0);
  assert.equal(await legacy.getByRole("button", { name: "停止此子任务" }).count(), 0);
  assert.equal(await legacy.getByRole("button", { name: "给此子 Agent 纠偏" }).count(), 0);
  await page.keyboard.press("Escape");

  const selected = page.getByRole("button", { name: "打开子任务记录：检查改动边界" });
  await selected.click();
  const running = page.getByRole("dialog", { name: "检查改动边界" });
  const stop = running.getByRole("button", { name: "停止此子任务" });
  await stop.click();
  const keep = running.getByRole("button", { name: "继续执行" });
  assert.equal(await keep.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press("Escape");
  await stop.waitFor();
  assert.equal(await stop.evaluate(node => node === document.activeElement), true);
  assert.equal(await running.getByRole("button", { name: "确认停止子任务" }).count(), 0);
  await stop.click();
  await running.getByText(/不会撤销已做的改动/).waitFor();
  await running.getByRole("button", { name: "确认停止子任务" }).click();
  await running.getByText("已请求停止，等待引擎确认。", { exact: true }).waitFor();
  await running.getByText(/验证协作者 · 正在停止/).waitFor();
  assert.equal(await running.getByText("已取消", { exact: true }).count(), 0);
  assert.equal(await running.getByRole("button", { name: "停止此子任务" }).count(), 0);
  await running.getByText(/验证协作者 · 已取消/).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await selected.evaluate(node => node === document.activeElement), true);

  await page.getByRole("button", { name: "打开子任务记录：并行验证引用" }).click();
  const peer = page.getByRole("dialog", { name: "并行验证引用" });
  await peer.getByText(/验证协作者 · 执行中/).waitFor();
  assert.equal(await peer.getByText("已发出停止请求", { exact: true }).count(), 0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "打开子任务记录：并发完成样例" }).click();
  const alreadyDone = page.getByRole("dialog", { name: "并发完成样例" });
  await alreadyDone.getByRole("button", { name: "停止此子任务" }).click();
  await alreadyDone.getByRole("button", { name: "确认停止子任务" }).click();
  await alreadyDone.getByText(/这轮子任务已不再运行/).waitFor();
  await alreadyDone.getByText(/验证协作者 · 已完成/).waitFor();
  assert.equal(await alreadyDone.getByText("已取消", { exact: true }).count(), 0);
  await page.keyboard.press("Escape");

  const openGuidanceFor = async title => {
    await page.getByRole("button", { name: "打开子任务记录：" + title }).click();
    const child = page.getByRole("dialog", { name: title });
    await child.getByRole("button", { name: "给此子 Agent 纠偏" }).click();
    const input = child.getByRole("textbox", { name: "补充执行要求" });
    assert.equal(await input.evaluate(node => node === document.activeElement), true);
    assert.equal(await child.getByRole("button", { name: "发送纠偏" }).isDisabled(), true);
    await input.fill("仅此子任务执行，原文不进入记录。");
    return child;
  };
  const correction = await openGuidanceFor("纠偏样例");
  await page.keyboard.press("Escape");
  assert.equal(await correction.getByRole("button", { name: "给此子 Agent 纠偏" }).evaluate(node => node === document.activeElement), true);
  await correction.getByRole("button", { name: "给此子 Agent 纠偏" }).click();
  assert.equal(await correction.getByRole("textbox", { name: "补充执行要求" }).inputValue(), "仅此子任务执行，原文不进入记录。");
  await correction.getByRole("button", { name: "发送纠偏" }).click();
  await correction.getByRole("status").filter({ hasText: /纠偏已排队/ }).waitFor();
  assert.equal(await correction.getByRole("status").filter({ hasText: /已接收纠偏/ }).count(), 0);
  await correction.getByText("子 Agent 已接收纠偏，尚未验证是否按新要求执行。", { exact: true }).waitFor();
  assert.equal(await correction.getByText(/仅此子任务执行|__PRIVATE_FIXTURE/).count(), 0);
  await page.keyboard.press("Escape");

  const dropped = await openGuidanceFor("未交付纠偏样例");
  await dropped.getByRole("button", { name: "发送纠偏" }).click();
  await dropped.getByRole("status").filter({ hasText: /纠偏已排队/ }).waitFor();
  await dropped.getByText("本次纠偏未交付，子任务已停止或结束。", { exact: true }).waitFor();
  assert.equal(await dropped.getByRole("button", { name: "给此子 Agent 纠偏" }).count(), 0);
  assert.equal(await dropped.getByText(/仅此子任务执行|__PRIVATE_FIXTURE/).count(), 0);
  assert.deepEqual(errors, []);
  console.log("PASS child history, scoped stop, stop/finish races, and guidance queued/delivered/dropped without payload disclosure");
} finally {
  await browser.close();
}
