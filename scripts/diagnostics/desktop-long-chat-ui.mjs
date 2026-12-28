/** Same synthetic long reply with and without a dropped terminal event. Start desktop Vite locally. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
assert(Number.isInteger(port) && port > 0 && port < 65536);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(30_000);
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html?perf=1", { waitUntil: "domcontentloaded" });
  const openChat = async () => {
    const button = page.getByRole("button", { name: "对话", exact: true }).first();
    if (!(await button.isVisible())) await page.getByRole("button", { name: "导航", exact: true }).click();
    await button.click();
  };
  await openChat();
  const composer = page.getByRole("textbox", { name: "输入消息或粘贴截图…" });
  const end = page.getByText("流式正文已经完整保存。", { exact: true });
  for (const [index, prompt] of ["模拟正常回放", "模拟断线回放"].entries()) {
    await composer.fill(prompt);
    await composer.press("Enter");
    if (index === 0) await end.first().waitFor();
    await page.waitForFunction(async count => {
      const { daemonRpc } = await import("/src/lib/daemon-rpc.ts");
      const sessions = await daemonRpc.request("chat.sessions");
      const session = sessions.find(item => item.title === "模拟正常回放");
      if (!session) return false;
      const result = await daemonRpc.request("chat.history", { sessionId: session.id });
      const body = "这是可回放的长回复。\n\n".repeat(320) + "流式正文已经完整保存。";
      return result.messages.filter(item => item.role === "assistant").filter(item => item.content === body).length === count;
    }, index + 1);
  }
  await end.nth(1).waitFor();
  assert.equal(await end.count(), 2);
  assert.equal(await page.getByText("这是可回放的长回复。", { exact: true }).count(), 640);
  assert.equal(await composer.isEnabled(), true);
  // Replace the signed-in mock identity without reloading the JS heap. An
  // authenticated topic from the old workspace must not stay selected.
  await page.evaluate(async () => {
    const { daemonRpc } = await import("/src/lib/daemon-rpc.ts");
    const current = await daemonRpc.request("cloud.status");
    if (localStorage.getItem("myagent.cloud.session") !== null) throw new Error("A credential was cached in the UI");
    const user = { ...current.user, id: "u_mock_2", email: "offline-second@example.invalid" };
    await daemonRpc.request("cloud.session", { session: { user }, cloudUrl: current.cloudUrl, expectedSessionId: current.sessionId });
  });
  await composer.waitFor({ state: "hidden" });
  assert.equal(await end.count(), 0);
  await page.getByRole("button", { name: "导航", exact: true }).waitFor();
  console.log("PASS exact long output after reconnect without carrying active workspace to a different account");
} finally {
  await browser.close();
}
