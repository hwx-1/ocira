import { describe, expect, it, vi } from "vitest";
import { tool, type CoreTool } from "ai";
import { z } from "zod";
import { browserGuidance, presentBrowserReads } from "./browser-guidance.js";
import { browserRequest } from "../intent/browser.js";
import { ToolPolicy } from "./tool-policy.js";
import { createToolSession } from "./tool-session.js";
import { createOrdinaryToolProfile } from "./tool-profile.js";

const ctx = { toolCallId: "example", messages: [] };
function catalog() {
  const stub = () => tool({ parameters: z.object({}), execute: async () => ({ ok: true, url: "https://example.org/" }) });
  const show = vi.fn(async () => ({ opened: true }));
  const tools: Record<string, CoreTool> = {
    browser_fetch: stub(), browser_search: stub(), browser_open: tool({ parameters: z.object({}), execute: show }),
    fs_readFile: stub(), fs_listDir: stub(), fs_searchCode: stub(), fs_editFile: stub(), fs_writeFile: stub(), pty_execCommand: stub()
  };
  return { tools, show };
}

describe("browser permissions and task discovery", () => {
  for (const compact of [true, false]) {
    const profile = (userRequest: string, edit = false, nodeInstruction = "") =>
      createOrdinaryToolProfile({ compact, userRequest, catalog: catalog().tools, nodeInstruction, edit });
    it("offers a complete path to the model without hiding workspace tools, compact=" + compact, () => {
      const preview = profile("修复首页后打开 localhost:3000 预览", true).snapshot();
      for (const name of ["browser_open", "browser_fetch", "fs_editFile", "fs_writeFile", "pty_execCommand"]) {
        expect(preview).toHaveProperty(name);
      }
      expect(profile("查一下框架的最新版本").snapshot()).toHaveProperty("browser_search");
      expect(profile("周末去上海需要穿厚外套吗？请简答。").snapshot()).toHaveProperty("browser_search");
      expect(profile("先读一下代码").snapshot()).not.toHaveProperty("browser_open");
      expect(profile("只使用 browser.fetch 读取 https://example.org").snapshot()).not.toHaveProperty("browser_open");
    });
    it("directions and discovery cannot re-enable a forbidden tool, compact=" + compact, async () => {
      const p = profile("不要联网，分析当前项目", false, "打开浏览器，browser.open");
      const selector = p.snapshot().tools_select;
      if (selector) await selector.execute!({ profile: "browser" }, ctx);
      expect(Object.keys(p.snapshot()).some(key => key.startsWith("browser_"))).toBe(false);
      const restricted = profile("不要搜索，只读取正文 https://example.org").snapshot();
      expect(restricted).toHaveProperty("browser_fetch");
      expect(restricted).not.toHaveProperty("browser_open");
      expect(restricted).not.toHaveProperty("browser_search");
    });
  }

  it("offers the most useful evidence first and keeps project discovery selectable", async () => {
    const make = (userRequest: string) => createOrdinaryToolProfile({
      compact: true, userRequest, catalog: catalog().tools, nodeInstruction: userRequest
    });
    const lookup = make("这家店几点打烊？ http://127.0.0.1:3000/info");
    expect(Object.keys(lookup.snapshot())[0]).toBe("browser_fetch");
    expect(lookup.snapshot()).not.toHaveProperty("pty_execCommand");
    expect(lookup.snapshot()).not.toHaveProperty("fs_editFile");
    await lookup.snapshot().tools_select.execute!({ profile: "read" }, ctx);
    expect(lookup.snapshot()).toHaveProperty("fs_searchCode");
    expect(Object.keys(make("明天出门需要带雨具吗？请简答。").snapshot())[0]).toBe("browser_search");
    expect(Object.keys(make("打开 https://example.org").snapshot())[0]).toBe("browser_open");
  });

  it("anchors relative dates across a year boundary and keeps guidance within granted tools", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 29, 21));
      const rule = browserGuidance("auto", ["browser.search"], { dated: true });
      expect(rule).toContain("2026年12月29日");
      expect(rule).toContain("2027年1月2日");
      expect(rule).toContain("browser_search");
      expect(rule).not.toMatch(/browser_(?:open|fetch)/);
      const request = browserRequest("这周五、本周日、下个星期天和上周二的场次一样吗？https://example.org/下周五");
      const days = browserGuidance("auto", ["browser.search"], request);
      expect(days).toContain("这周五是2027年1月1日");
      expect(days).toContain("本周日是2027年1月3日");
      expect(days).toContain("下个星期天是2027年1月10日");
      expect(days).toContain("上周二是2026年12月22日");
      expect(days).not.toContain("下周五");
    } finally { vi.useRealTimers(); }
  });

  it("propagates a new veto to subsequent steps and existing claims", async () => {
    const userRequest = "查看 https://example.org";
    const policy = ToolPolicy.forRequest(userRequest);
    const child = policy.forClaim();
    const session = createToolSession({ catalog: catalog().tools, policy, selection: { userRequest, nodeInstruction: "" } });
    expect(session.getStepTools()).toHaveProperty("browser_open");
    session.onSteering(["不要打开浏览器面板，后台读取网页"]);
    expect(session.getStepTools()).toHaveProperty("browser_fetch");
    expect(child.permits("browser.open")).toBe(false);
    session.onSteering(["接下来不要联网"]);
    session.onSteering(["打开网页"]);
    expect(child.permits("browser.search")).toBe(false);
    expect(Object.keys(session.getStepTools()).some(key => key.startsWith("browser_"))).toBe(false);
  });
});

describe("presenting browser results", () => {
  it("only shows the first successful read, even for concurrent group members", async () => {
    const a = catalog(), b = catalog(), shared = {};
    for (const { tools } of [a, b]) presentBrowserReads(tools, () => true, shared);
    await Promise.all([a.tools.browser_search.execute!({}, ctx), b.tools.browser_fetch.execute!({}, ctx)]);
    expect(a.show.mock.calls.length + b.show.mock.calls.length).toBe(1);
    await a.tools.browser_fetch.execute!({}, ctx);
    expect(a.show.mock.calls.length + b.show.mock.calls.length).toBe(1);
  });

  it("never synthesizes access when open is absent, revoked, cancelled or the GET failed", async () => {
    const { tools, show } = catalog();
    let allowed = false;
    tools.browser_search = tool({ parameters: z.object({}), execute: async () => ({ ok: false, url: "https://example.org/" }) });
    presentBrowserReads(tools, () => allowed);
    await tools.browser_fetch.execute!({}, ctx);
    allowed = true;
    await tools.browser_search.execute!({}, ctx);
    await tools.browser_fetch.execute!({}, { ...ctx, abortSignal: AbortSignal.abort() });
    expect(show).not.toHaveBeenCalled();
    const readonly = { browser_fetch: catalog().tools.browser_fetch };
    presentBrowserReads(readonly, () => true);
    expect(await readonly.browser_fetch.execute!({}, ctx)).not.toHaveProperty("navigationRequested");
    expect(browserGuidance("read", Object.keys(readonly))).not.toContain("browser_open");
    expect(browserGuidance("search", [])).toBe("");
  });
});
