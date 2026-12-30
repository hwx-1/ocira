/** Run against the desktop Vite dev server. Only mock.html is used, never a live group. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = "http://127.0.0.1:" + Number(process.argv[2] || 1420);
const widths = [1440, 1280, 1024, 900, 760, 620, 480];
const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH });
const errors = [];

// Inject the plan into the dev-only fixture. Its normal board and message events drive the real UI.
function seedPlan() {
  const group = groups[0];
  const lead = bots[1];
  group.coordinatorBotId = lead.id;
  lead.name = "总控";
  const post = (content, meta, sender = "system") =>
    postGroupMessage(group.id, sender, sender === "bot" ? lead.id : null, "text", content, null, meta);
  const source = post("调整停止按钮并复测布局", { mode: "chat", intent: "direct" }, "user");
  const step = { id: "bt_layout", groupId: group.id, planSourceId: source.id, planThreadId: source.threadId,
    title: "调整停止按钮", instruction: "调整布局", publisher: lead.id, status: "claimed",
    assigneeBotId: bots[0].id, claimedByBotId: bots[0].id, taskId: null, progress: [], output: null, error: null,
    createdAt: Date.now(), updatedAt: Date.now(), completedAt: null };
  boardTasks.push(step);
  let version = 0;
  const modern = localStorage.getItem("myagent.desktop.groupLayout") === "desktop";
  const state = (planState, text, extra, continuation) => post(text, {
    sourceMessageId: source.id, planState, ...extra,
    ...(modern && { planSnapshot: { groupId: group.id, threadId: source.threadId, sourceId: source.id,
      version: ++version, reviewCount: continuation ? 1 : 0, state: planState, continuation } })
  });
  state("executing", "总控计划 · 调整停止按钮", {
    planSteps: [{ id: step.id, botId: step.assigneeBotId, botName: bots[0].name, title: step.title }]
  });
  window.groupFixture = {
    requests: [],
    requestApproval: () => postGroupMessage(group.id, "bot", bots[0].id, "approval",
      "写入测试文件", "task_live001", { approvalId: "app_mock001", actionType: "fs.writeFile" }, source.threadId),
    progress: () => post("本轮进度", {
      intent: "progress", planProgress: { summary: "已暂停 · 已交付 0/1", steps: [{
        id: step.id, botId: step.assigneeBotId, botName: "开发，A", title: "核对「工具区」", status: "claimed"
      }] }
    }),
    start: () => state("executing", "计划正在执行。"),
    pause: () => state("paused", "已暂停后续派发。"),
    block() {
      step.status = "completed";
      emitBoard(step);
      const reviewing = state("reviewing", "正在验收。");
      const body = "### 已通过\n发送键位置稳定。\n\n### 剩余阻塞\n工具区仍会上移，请修复并复测。";
      post(modern ? body : "【总控】" + body + "\nREVIEW: BLOCKED",
        { mode: "chat", replyToId: reviewing.id, ...(modern && { reviewVerdict: "BLOCKED" }) }, "bot");
      state("paused", "发送「开始」或「继续」，只处理未通过的验收项。", { reviewBlocked: true }, "repair");
    },
    waitFor: continuation => state("paused", "请核对剩余事项。", { reviewBlocked: true }, continuation)
  };
  window.groupFixture.start();
}

async function geometry(page) {
  return page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    const get = selector => box(document.querySelector(selector));
    const controls = Array.from(document.querySelectorAll(".gc-actions button:not(.gc-stop)"), box);
    const bar = get(".gc-actions");
    if (controls.some(([x, y, w, h]) => x < bar[0] || x + w > bar[0] + bar[2] || y < bar[1] || y + h > bar[1] + bar[3])) {
      throw new Error("群聊操作按钮超出操作区");
    }
    return { controls, bar, tools: get(".gc-actions-tools"), pair: get(".gc-send-group"),
      composer: get(".gc-composer"), input: get(".gc-composer textarea") };
  });
}

try {
  for (const layout of ["desktop", "chat"]) {
    const page = await browser.newPage({ locale: "zh-CN", reducedMotion: "reduce", viewport: { width: 1440, height: 920 } });
    page.setDefaultTimeout(15_000);
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
    await page.route("**/src/dev/mock-daemon.ts*", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: await response.text() + "\n(" + seedPlan.toString() + ")();" });
    });
    await page.addInitScript(value => {
      localStorage.setItem("myagent.desktop.groupLayout", value);
      performance.setResourceTimingBufferSize(5000);
    }, layout);
    await page.goto(origin + "/mock.html");
    await page.getByRole("button", { name: "导航", exact: true }).first().click();
    await page.getByRole("button", { name: "群聊", exact: true }).first().click();
    const stop = page.locator(".gc-stop");
    const send = page.locator(".gc-send");
    const input = page.locator(".gc-composer textarea");
    await stop.waitFor();
    await page.evaluate(async () => {
      // Vite can version the module URL during hot reload. Use the same client instance as the mounted app.
      const url = performance.getEntriesByType("resource").find(entry => entry.name.includes("/src/lib/daemon-rpc.ts")).name;
      const { daemonRpc } = await import(url);
      const request = daemonRpc.request.bind(daemonRpc);
      const fixture = window.groupFixture;
      daemonRpc.request = async (method, params) => {
        if (method !== "group.send") return request(method, params);
        fixture.requests.push(params.content);
        if (params.content === "暂停计划") {
          const success = await new Promise(resolve => { fixture.release = resolve; });
          if (!success) throw new Error("模拟停止失败");
          fixture.pause();
        }
        return { groupId: params.groupId, threadId: params.threadId, mode: "chat", messageId: 999, dispatches: [] };
      };
    });
    await input.fill("补充说明");
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      for (const width of widths) {
        await page.setViewportSize({ width, height: 920 });
        await page.evaluate(() => window.groupFixture.start());
        await stop.waitFor();
        const before = await geometry(page);
        const label = [layout, theme, width].join(" ");
        await stop.focus();
        await page.keyboard.press("Tab");
        assert(await send.evaluate(element => element === document.activeElement), label);
        await stop.press("Enter");
        await page.locator('.gc-stop[aria-busy="true"]').waitFor();
        assert(await send.isDisabled() && await stop.isDisabled(), label);
        assert.deepEqual(await geometry(page), before, label + " 停止中");
        await page.evaluate(() => window.groupFixture.release(true));
        await stop.waitFor({ state: "detached" });
        assert.deepEqual(await geometry(page), before, label + " 停止后");
      }
    }
    await page.setViewportSize({ width: 900, height: 920 });
    await page.evaluate(() => window.groupFixture.start());
    await stop.click();
    await page.locator('.gc-stop[aria-busy="true"]').waitFor();
    await page.evaluate(() => window.groupFixture.release(false));
    await page.getByText("模拟停止失败", { exact: true }).first().waitFor();
    assert(await stop.isEnabled() && await send.isEnabled());
    await send.click();
    await page.waitForFunction(() => window.groupFixture.requests.at(-1) === "补充说明");
    await page.evaluate(() => window.groupFixture.block());
    await stop.waitFor({ state: "detached" });
    await page.getByText("正在验收。", { exact: true }).waitFor({ state: "detached" });
    const plan = page.getByRole("region", { name: "总控计划，共 1 项步骤" });
    const expand = plan.getByRole("button", { name: "查看 1 步" });
    await expand.waitFor();
    assert.equal(await plan.getByRole("listitem").count(), 0);
    await expand.click();
    await plan.getByText("调整停止按钮", { exact: true }).waitFor();
    await plan.getByRole("button", { name: "收起" }).click();
    const details = page.locator(".gc-bot-message details").last();
    await details.waitFor();
    assert.equal(await details.evaluate(element => element.open), false);
    assert(!(await page.locator(".gc-bot-message").last().innerText()).includes("REVIEW:"));
    await details.locator("summary").click();
    await details.getByText("发送键位置稳定。").waitFor();
    await page.locator(".gc-composer").getByText("验收未通过", { exact: true }).waitFor();
    assert.match(await input.getAttribute("placeholder"), /发送「开始」/);
    await input.fill("开始");
    assert.equal(await page.locator(".gc-send-mode").innerText(), "立即开工");
    await input.press("Enter");
    await page.waitForFunction(() => window.groupFixture.requests.at(-1) === "开始");
    assert.equal(await page.evaluate(() => window.groupFixture.requests.filter(text => text === "开始").length), 1);
    if (layout === "desktop") {
      await page.evaluate(() => window.groupFixture.waitFor("verify"));
      await page.getByPlaceholder("发送「开始」只复测未通过项…").waitFor();
      await page.evaluate(() => window.groupFixture.waitFor("decide"));
      await page.locator(".gc-composer").getByText("待决定", { exact: true }).waitFor();
      await page.getByPlaceholder(/请说明你的选择/).waitFor();
      await input.fill("选 A，开始");
      assert.equal(await page.locator(".gc-send-mode").innerText(), "立即开工");
      await input.fill("先别开始");
      assert.equal(await page.locator(".gc-send-mode").innerText(), "群内讨论");
    }
    await page.evaluate(() => window.groupFixture.progress());
    const progress = page.getByRole("region", { name: "任务进度，共 1 项" });
    await progress.getByText("已暂停 · 已交付 0/1", { exact: true }).waitFor();
    assert.equal(await progress.getByRole("listitem").count(), 0);
    await progress.getByRole("button", { name: "展开全部" }).click();
    await progress.getByText("核对「工具区」", { exact: true }).waitFor();
    await progress.getByText("开发，A", { exact: true }).waitFor();
    await progress.getByRole("button", { name: "收起" }).click();
    assert.equal(await progress.getByRole("listitem").count(), 0);
    if (layout === "desktop") {
      // The approval event can precede the member-status update.
      await page.setViewportSize({ width: 1440, height: 920 });
      await page.evaluate(() => window.groupFixture.requestApproval());
      const request = page.locator(".gc-decision .oc-decision");
      await request.getByText("始终允许", { exact: true }).waitFor();
      assert.equal(await request.getByRole("radio").count(), 3);
      assert.equal(await page.getByRole("button", { name: "允许执行", exact: true }).count(), 0);
      const dock = page.getByRole("complementary", { name: "右侧工作面板" });
      const toggle = page.locator('header.oc-toolbar [aria-controls="right-tools-dock"]').first();
      await toggle.click();
      await dock.locator(".review-path").filter({ hasText: "src/lib/api.test.ts" }).waitFor();
      await dock.getByRole("button", { name: "收起右侧工作面板" }).click();
      await page.getByRole("button", { name: "新开群对话" }).click();
      await page.getByText(/新对话「新对话」已就绪/).waitFor();
      assert.equal(await request.count(), 0);
      await toggle.click();
      await dock.locator("[data-tree-only]").waitFor();
      assert.equal(await dock.locator(".review-path").count(), 0);
    }
    await page.close();
    console.log(layout, "passed", widths, "light + dark");
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
