/** Verify permission controls against the synthetic desktop daemon; no real grants. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const port = Number(process.argv[2] || 1420);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  headless: true, executablePath: process.env.CHROMIUM_PATH,
  ...(process.env.CHROMIUM_SINGLE_PROCESS ? { args: ["--single-process", "--no-sandbox"] } : {})
});
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1180, height: 850 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(20_000);
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await page.goto(origin + "/mock.html");
  await page.getByText("梳理项目结构并生成 README", { exact: true }).first().click();
  await page.evaluate(async () => {
    const { daemonRpc } = await import("/src/lib/daemon-rpc.ts");
    window.permissionsFixture = { changes: [], get: () => daemonRpc.request("settings.get", {}) };
    const request = daemonRpc.request.bind(daemonRpc);
    daemonRpc.request = (method, params) => {
      if (method === "settings.update") window.permissionsFixture.changes.push(params.patch);
      return request(method, params);
    };
  });

  const trigger = page.locator("[data-execution-permissions]");
  const menu = page.getByRole("dialog", { name: "执行权限", exact: true });
  const dialog = page.getByRole("dialog", { name: /确认开启全局/ });
  const fullMode = menu.getByRole("button", { name: /^完全访问/ });
  const mode = async () => (await page.evaluate(() => window.permissionsFixture.get())).settings.sandbox.mode;
  const policy = async () => (await page.evaluate(() => window.permissionsFixture.get())).settings.approval.policy;
  const changes = () => page.evaluate(() => window.permissionsFixture.changes);
  const focused = locator => locator.evaluate(element => document.activeElement === element);

  await trigger.focus();
  await page.keyboard.press("Enter");
  await menu.getByText("任务可使用的项目目录", { exact: true }).waitFor();
  await menu.getByText("/Users/dev/projects/fitness-tracker", { exact: true }).waitFor();
  assert.match(await menu.textContent(), /批准操作也不能写到目录之外/);
  assert.match(await menu.textContent(), /Windows 和 Linux/);
  await fullMode.click();
  await dialog.waitFor();
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  assert(await focused(cancel));
  assert.match(await dialog.textContent(), /各任务/);
  assert.match(await dialog.textContent(), /审批仍为「按风险」/);
  assert.deepEqual(await changes(), []);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert(await focused(trigger));
  assert.deepEqual(await changes(), []);

  await trigger.click();
  await fullMode.click();
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await trigger.getByText("完全访问", { exact: true }).waitFor();
  assert.equal(await mode(), "full-access");
  assert.equal(await policy(), "by-risk");
  assert.deepEqual(await changes(), [{ sandbox: { mode: "full-access" } }]);

  await trigger.click();
  await menu.getByRole("button", { name: /^审批：按风险/ }).click();
  const settings = page.locator("[data-settings-shell]");
  await settings.locator('[data-settings-route="configuration"][aria-current="page"]').waitFor();
  await settings.getByText("高级审批例外", { exact: true }).click();
  assert(await settings.getByLabel("免审命令前缀", { exact: true }).isEnabled());
  await settings.getByRole("button", { name: "全部询问", exact: true }).click();
  await settings.getByRole("button", { name: "全部询问", exact: true }).and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await mode(), "full-access");
  assert.equal(await policy(), "always");
  assert.deepEqual(await changes(), [{ sandbox: { mode: "full-access" } }, { approval: { policy: "always" } }]);
  await settings.getByRole("button", { name: "管理沙箱" }).click();
  await settings.locator('[data-settings-route="general"][aria-current="page"]').waitFor();
  await settings.getByRole("button", { name: "工作区可写", exact: true }).click();
  await settings.getByRole("button", { name: "工作区可写", exact: true }).and(settings.locator('[aria-pressed="true"]')).waitFor();
  await settings.getByRole("button", { name: "完全访问", exact: true }).click();
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /审批仍为「全部询问」/);
  assert(await focused(cancel));
  await cancel.click();
  assert.equal(await mode(), "workspace-write");
  assert.equal(await policy(), "always");
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  await page.getByText("继续检查并修复发现的问题。", { exact: true }).first().click();
  await trigger.click();
  await menu.getByText("/tmp/task_demo_approval", { exact: true }).waitFor();
  assert.equal(await menu.getByText("/Users/dev/projects/fitness-tracker", { exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await page.getByText("Bot 自动任务等待人工确认：修改界面样式", { exact: true }).waitFor();
  await page.getByText("src/index.css", { exact: true }).first().waitFor();
  await page.getByText("只批准此处显示的操作，不更改沙箱设置，也不自动允许后续请求。", { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  const failedSettings = await browser.newPage({ locale: "zh-CN", viewport: { width: 1180, height: 850 } });
  await failedSettings.route("**/*", route => route.request().url().startsWith(origin + "/")
    ? route.request().url().includes("/src/lib/daemon-rpc.ts")
      ? route.fetch().then(async response => route.fulfill({
          response, body: (await response.text()) + `
const initialRequest = daemonRpc.request.bind(daemonRpc);
daemonRpc.request = (method, params) => method === "settings.get"
  ? Promise.reject(new Error("fixture: settings unavailable"))
  : initialRequest(method, params);
`
        }))
      : route.continue()
    : route.abort());
  await failedSettings.goto(origin + "/mock.html");
  const unavailable = failedSettings.getByRole("button", { name: "权限状态不可用", exact: true });
  await unavailable.waitFor();
  assert(await unavailable.isDisabled(), "No permission edits from unknown settings");
  process.stdout.write("Desktop execution permissions work; review does not mutate global policy.\n");
} finally {
  await browser.close();
}
