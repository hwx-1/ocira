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
  await page.goto(origin + "/mock.html?legacyPermissions=by-risk");
  // Sidebar labels are abbreviated. Their titles retain the prompt and optional branch.
  const openApprovalTask = target => target.getByTitle(/^继续检查并修复发现的问题。/).click();
  await page.getByTitle("梳理项目结构并生成 README", { exact: true }).click();
  const trigger = page.locator("[data-execution-permissions]:visible");
  const menu = page.getByRole("dialog", { name: "执行权限", exact: true });
  const settings = page.locator("[data-settings-shell]");
  const fullMode = menu.getByRole("button", { name: /^完全访问/ });
  // The effective policy for a legacy Full access preset is also selected in settings.
  const localAuto = settings.getByRole("button", { name: "本地操作免逐项确认", exact: true });
  const always = settings.getByRole("button", { name: "全部询问", exact: true });
  const byRisk = settings.getByRole("button", { name: "按风险", exact: true });
  await trigger.getByText("完全访问", { exact: true }).waitFor();
  const model = page.locator('button[data-picker="model"]:visible');
  await model.hover();
  assert.equal(await model.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
  assert(await trigger.evaluate(el => {
    const style = getComputedStyle(el);
    const token = style.getPropertyValue("--oc-full-access").trim();
    const rgb = token.match(/[a-f0-9]{2}/gi)?.map(hex => parseInt(hex, 16));
    return rgb && style.color === "rgb(" + rgb.join(", ") + ")" && getComputedStyle(el.querySelector("svg")).color === style.color;
  }), "full access and its icon share the warning color");
  await trigger.click();
  assert.equal(await fullMode.getAttribute("aria-pressed"), "true");
  await menu.getByRole("button", { name: /^审批：本地操作免逐项确认/ }).click();
  await localAuto.and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await byRisk.count(), 0);
  await always.click();
  await settings.getByText(/当前使用自定义权限/).waitFor();
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  await page.evaluate(async () => {
    const rpcUrl = performance.getEntriesByType("resource").find(entry =>
      new URL(entry.name).pathname === "/src/lib/daemon-rpc.ts")?.name;
    const { daemonRpc } = await import(rpcUrl ?? "/src/lib/daemon-rpc.ts");
    const request = daemonRpc.request.bind(daemonRpc);
    const fixture = window.permissionsFixture = { changes: [], resumes: [], submissions: [], get: () => daemonRpc.request("settings.get", {}) };
    daemonRpc.request = async (method, params) => {
      if (method === "settings.update") {
        fixture.changes.push(params.patch);
        if (params.resumeTaskId) fixture.resumes.push(params.resumeTaskId);
        if (params.resumeTaskIds) fixture.resumes.push(...params.resumeTaskIds);
        if (fixture.changes.length === 1) await new Promise(resolve => { fixture.release = resolve; });
      }
      if (method === "task.start" || method === "task.followUp") fixture.submissions.push(method);
      return request(method, params);
    };
  });

  const dialog = page.getByRole("dialog", { name: /确认开启全局/ });
  const resumeNotice = /本对话中[^。]*继续/;
  const resumeHint = /重新选择并确认后/;
  const mode = async () => (await page.evaluate(() => window.permissionsFixture.get())).settings.sandbox.mode;
  const policy = async () => (await page.evaluate(() => window.permissionsFixture.get())).settings.approval.policy;
  const changes = () => page.evaluate(() => window.permissionsFixture.changes);
  const focused = locator => locator.evaluate(element => document.activeElement === element);

  await trigger.getByText("自定义（无终端沙箱） · 全部询问", { exact: true }).waitFor();
  await trigger.focus();
  await page.keyboard.press("Enter");
  await menu.getByText("/Users/dev/projects/fitness-tracker", { exact: true }).waitFor();
  assert.match(await menu.textContent(), /工作区内自动写入/);
  assert.equal(await fullMode.getAttribute("aria-pressed"), "false");
  await fullMode.click();
  await dialog.waitFor();
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  assert(await focused(cancel));
  assert.match(await dialog.textContent(), /各项任务/);
  assert.match(await dialog.textContent(), /将当前「全部询问」切换为「本地操作免逐项确认」/);
  assert.match(await dialog.textContent(), /有外部副作用的 MCP/);
  assert.doesNotMatch(await dialog.textContent(), resumeNotice);
  assert.match(await dialog.textContent(), /settings\.json/);
  assert.deepEqual(await changes(), []);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert(await focused(trigger));
  assert.deepEqual(await changes(), []);

  await trigger.click();
  await fullMode.click();
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.permissionsFixture.release));
  const prompt = page.getByRole("textbox", { name: /^继续任务/ });
  const send = page.getByRole("button", { name: "续跑任务", exact: true });
  await prompt.fill("测试权限写入期间的追问");
  assert(await send.isDisabled());
  await prompt.press("Enter");
  assert.deepEqual(await page.evaluate(() => window.permissionsFixture.submissions), []);
  await page.evaluate(() => window.permissionsFixture.release());
  await trigger.getByText("完全访问", { exact: true }).waitFor();
  await send.and(page.locator(":enabled")).waitFor();
  assert.equal(await prompt.inputValue(), "测试权限写入期间的追问");
  await prompt.fill("");
  assert.equal(await mode(), "full-access");
  assert.equal(await policy(), "local-auto");
  const fullPatch = { sandbox: { mode: "full-access" }, approval: { policy: "local-auto" } };
  assert.deepEqual(await changes(), [fullPatch]);

  await trigger.click();
  await menu.getByRole("button", { name: /^审批：本地操作免逐项确认/ }).click();
  await settings.locator('[data-settings-route="configuration"][aria-current="page"]').waitFor();
  await settings.getByText("高级审批例外", { exact: true }).click();
  assert(await settings.getByLabel("免审命令前缀", { exact: true }).isEnabled());
  const reviewer = settings.getByRole("switch", { name: "Codex Guardian 审阅", exact: true });
  assert(await reviewer.isDisabled(), "This preset cannot enable local review");

  await always.click();
  await always.and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await mode(), "full-access");
  assert.equal(await policy(), "always");
  assert.deepEqual(await changes(), [fullPatch, { approval: { policy: "always" } }]);
  await localAuto.click();
  await dialog.waitFor();
  assert.doesNotMatch(await dialog.textContent(), resumeNotice);
  await cancel.click();
  assert.equal(await policy(), "always");
  await localAuto.click();
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await localAuto.and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await policy(), "local-auto");
  assert.deepEqual(await changes(), [fullPatch, { approval: { policy: "always" } }, fullPatch]);
  await always.click();
  await always.and(settings.locator('[aria-pressed="true"]')).waitFor();
  await settings.getByRole("button", { name: "管理权限预设" }).click();
  await settings.locator('[data-settings-route="general"][aria-current="page"]').waitFor();
  await settings.getByText(/当前使用自定义权限/).waitFor();
  await settings.getByRole("button", { name: "工作区可写", exact: true }).click();
  await settings.getByRole("button", { name: "工作区可写", exact: true }).and(settings.locator('[aria-pressed="true"]')).waitFor();
  await settings.getByRole("button", { name: "完全访问", exact: true }).click();
  await dialog.waitFor();
  assert.match(await dialog.textContent(), /将当前「工作区内自动」切换为「本地操作免逐项确认」/);
  assert.doesNotMatch(await dialog.textContent(), resumeNotice);
  assert(await focused(cancel));
  await cancel.click();
  assert.equal(await mode(), "workspace-write");
  assert.equal(await policy(), "workspace-auto");
  await settings.getByRole("button", { name: "完全访问", exact: true }).click();
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await settings.getByRole("button", { name: "完全访问", exact: true }).and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await policy(), "local-auto");
  await settings.getByRole("button", { name: "工作区可写", exact: true }).click();
  await settings.getByRole("button", { name: "工作区可写", exact: true }).and(settings.locator('[aria-pressed="true"]')).waitFor();
  assert.equal(await policy(), "workspace-auto");
  assert.deepEqual((await changes()).slice(-2), [fullPatch, { sandbox: { mode: "workspace-write" }, approval: { policy: "workspace-auto" } }]);
  assert.deepEqual(await page.evaluate(() => window.permissionsFixture.resumes), []);
  await settings.getByRole("button", { name: "工作区内自动", exact: true }).click();
  await settings.locator('[data-settings-route="configuration"][aria-current="page"]').waitFor();
  assert.equal(await localAuto.count(), 0);
  await byRisk.click();
  await reviewer.click();
  await settings.getByRole("switch", { name: "Codex Guardian 审阅", exact: true, checked: true }).waitFor();
  assert.equal((await page.evaluate(() => window.permissionsFixture.get())).settings.approval.reviewer, "codex-guardian");
  await page.keyboard.press("Escape");
  await settings.waitFor({ state: "detached" });
  await openApprovalTask(page);
  await trigger.click();
  await menu.getByText("/tmp/task_demo_approval", { exact: true }).waitFor();
  assert.equal(await menu.getByText("/Users/dev/projects/fitness-tracker", { exact: true }).count(), 0);
  await page.keyboard.press("Escape");
  await page.getByRole("heading", { name: "Bot 自动任务等待人工确认：修改界面样式", exact: true }).waitFor();
  await page.getByText("src/index.css", { exact: true }).first().waitFor();
  await page.locator(".oc-decision").getByText("仅本次有效，不更改沙箱设置。", { exact: true }).waitFor();
  await page.locator("[data-thread-header]").getByRole("button", { name: "执行视图", exact: true }).click();
  const board = page.locator('[data-execution-overlay][data-display="board"]');
  const review = board.getByRole("button", { name: "查看 1 项待审批", exact: true });
  await review.click();
  await board.getByText("只批准此处显示的操作，不更改沙箱设置，也不自动允许后续请求。", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await review.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("Escape");
  await board.waitFor({ state: "hidden" });
  // A global change leaves old requests pending. Only a live desktop request offers to resume.
  await trigger.click();
  await fullMode.click();
  await dialog.waitFor();
  assert.doesNotMatch(await dialog.textContent(), resumeNotice);
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await trigger.getByText("完全访问", { exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.permissionsFixture.resumes), []);
  // The project task is still paused. Other conversations must neither offer nor request its resume.
  const botConversations = page.getByTitle("Bot 会话", { exact: true });
  if (await botConversations.isVisible() && await botConversations.getAttribute("aria-expanded") === "false") {
    await botConversations.click();
  }
  for (const view of [/^群聊$/, /^对话$/, /^前端审查官/]) {
    const target = page.getByRole("button", { name: view }).first();
    if (!(await target.isVisible())) {
      const nav = page.getByRole("button", { name: "导航", exact: true });
      if (await nav.isVisible()) await nav.click();
    }
    await target.click();
    await trigger.click();
    await fullMode.waitFor();
    assert.doesNotMatch(await fullMode.textContent(), resumeHint, String(view));
    await menu.getByRole("button", { name: /^工作区可写/ }).click();
    await trigger.getByText("工作区可写", { exact: true }).waitFor();
    await trigger.click();
    await fullMode.click();
    await dialog.waitFor();
    assert.doesNotMatch(await dialog.textContent(), resumeNotice, String(view));
    await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
    await trigger.getByText("完全访问", { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.permissionsFixture.resumes), [], String(view));
  }
  await page.getByTitle(/^为登录接口补充错误处理与单元测试，并修复 CI 中的类型报错/).click();
  await trigger.click();
  await fullMode.getByText(resumeHint).waitFor();
  assert.equal(await fullMode.getAttribute("aria-pressed"), "true");
  await fullMode.click();
  await dialog.waitFor();
  assert.match(await dialog.textContent(), resumeNotice);
  await dialog.getByRole("button", { name: "开启完全访问", exact: true }).click();
  await page.waitForFunction(() => window.permissionsFixture.resumes.length > 0);
  assert.deepEqual(await page.evaluate(() => window.permissionsFixture.resumes), ["task_live001"]);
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
  const exportPage = await browser.newPage({ locale: "zh-CN", viewport: { width: 1180, height: 850 } });
  await exportPage.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await exportPage.goto(origin + "/mock.html?externalOutput=1");
  await openApprovalTask(exportPage);
  await exportPage.getByText("工作区外：仅在本机新建这一个文件，不授权其文件夹，也不覆盖已有文件。").first().waitFor();
  await exportPage.getByText("/tmp/r4-verify/replay-check.mts", { exact: true }).first().waitFor();
  await exportPage.getByText("140 B", { exact: true }).first().waitFor();
  assert.equal(await exportPage.getByRole("radio", { name: "始终允许" }).count(), 0);

  const threadPage = await browser.newPage({ locale: "zh-CN", viewport: { width: 900, height: 600 } });
  threadPage.on("pageerror", error => errors.push(error.message));
  await threadPage.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await threadPage.goto(origin + "/mock.html");
  const live = threadPage.getByTitle(/^为登录接口补充错误处理与单元测试，并修复 CI 中的类型报错/);
  const card = threadPage.locator(".oc-task-activity > .oc-decision");
  const scoped = threadPage.locator("[data-execution-permissions]").filter({ hasText: "始终允许" });
  await live.click();
  await card.getByRole("button", { name: "确认选择" }).waitFor();
  assert.equal(await card.getByRole("radio").count(), 3);
  assert.equal(await card.getByRole("radio", { checked: true }).count(), 0);
  assert(await card.getByRole("button", { name: "确认选择" }).isDisabled());
  await card.getByText("拒绝", { exact: true }).click();
  await card.getByRole("textbox").fill("保留原实现");
  await threadPage.keyboard.press("Escape");
  assert.equal(await card.getByRole("radio", { checked: true }).count(), 0);
  assert(await card.getByRole("button", { name: "确认选择" }).isDisabled());
  await card.getByText("拒绝", { exact: true }).click();
  assert.equal(await card.getByRole("textbox").inputValue(), "保留原实现");
  await card.getByText("仅允许一次", { exact: true }).click();
  await card.getByText("仅本次有效，不更改沙箱设置。", { exact: true }).waitFor();
  await card.getByText("始终允许", { exact: true }).click();
  await card.getByText(/此对话后续的工作区写入和终端命令/).waitFor();
  await card.getByRole("button", { name: "稍后处理" }).click();
  await threadPage.locator("[data-thread-header]").getByRole("button", { name: "执行视图", exact: true }).click();
  await threadPage.getByRole("button", { name: "查看 1 项待审批", exact: true }).click();
  await card.getByRole("radio", { name: "始终允许", checked: true }).waitFor();
  assert.equal(await threadPage.getByRole("radio", { name: "始终允许" }).count(), 1);
  await card.getByRole("button", { name: "确认始终允许" }).click();
  await card.waitFor({ state: "hidden" });
  await scoped.waitFor();
  await threadPage.getByTitle("梳理项目结构并生成 README", { exact: true }).click();
  await threadPage.locator("[data-thread-header] .oc-thread-title").filter({ hasText: "梳理项目结构" }).waitFor();
  assert.equal(await scoped.count(), 0);
  await live.click();
  await scoped.waitFor();
  await threadPage.locator("[data-thread-header] .oc-thread-title").click();
  await threadPage.getByRole("button", { name: /恢复逐次审批/ }).click();
  await scoped.waitFor({ state: "hidden" });
  await threadPage.goto(origin + "/mock.html?parallelApprovals=1");
  await live.click();
  await card.getByText("拒绝", { exact: true }).click();
  await card.getByRole("textbox").fill("请保留原测试");
  await threadPage.locator("[data-thread-header] .oc-execution-trigger").click();
  await threadPage.getByRole("button", { name: "查看 2 项待审批" }).click();
  assert.equal(await threadPage.locator(".oc-decision").count(), 1);
  await card.getByRole("button", { name: "下一项审批" }).click();
  await card.getByText("pnpm test api --run", { exact: true }).waitFor();
  await card.getByText("工作目录", { exact: true }).waitFor({ state: "attached" });
  assert.match(await card.locator("bdi").innerText(), /myagent-worktrees\/task_live001$/);
  assert.equal(await card.getByRole("radio").count(), 3);
  assert.equal(await card.getByRole("button", { name: "确认选择" }).isDisabled(), true);
  assert.equal(await card.getByRole("radio", { checked: true }).count(), 0);
  await card.getByRole("button", { name: "上一项审批" }).click();
  assert.equal(await card.getByRole("textbox").inputValue(), "请保留原测试");
  await card.getByText("始终允许", { exact: true }).click();
  await card.getByText(/同时允许这 2 项申请/).waitFor();
  await card.getByRole("button", { name: "确认始终允许" }).click();
  await scoped.waitFor();
  await card.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  process.stdout.write("Desktop execution permissions work; review does not mutate global policy.\n");
} finally {
  await browser.close();
}
