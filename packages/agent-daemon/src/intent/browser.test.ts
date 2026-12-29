import { describe, expect, it } from "vitest";
import { browserRequest, singleBrowserSource } from "./browser.js";
import { analyzeTurnIntent } from "./turn-intent.js";

describe("browser hints from this user turn", () => {
  it.each([
    ["帮我打开浏览器", "open"],
    ["@前端 预览一下 localhost:5173/dashboard", "open"],
    ["实际访问 [::1]:3000", "open"],
    ["打开 GitHub", "open"],
    ["先把项目启动起来，然后看看前端页面效果", "open"],
    ["验证登录页是否正常显示", "open"],
    ["Please open the link from the last answer", "open"],
    ["看看 example.org/guide，帮我提炼重点", "read"],
    ["https://docs.example.org", "read"],
    ["几点开门？ https://open.example.org/browser.search", "read"],
    ["请点开 https://example.org/read", "open"],
    ["活动九点开始吗？ https://example.org/", "read"],
    ["https://example.org/open/preview?query=browser.open", "read"],
    ["读一下刚才那个链接", "read"],
    ["Summarize https://example.org/post", "read"],
    ["帮我查一下 React 最新版本", "search"],
    ["已知最新版本是 2.5.1，上个版本是 2.5.0，变的是哪一位？", "auto"],
    ["已知去年的价格，帮我查一下最新价格", "search"],
    ["今天的公告里签到截止时间是几点？ https://example.org/info", "read"],
    ["帮我找一下 Vue 官方文档", "search"],
    ["明天北京天气怎么样", "search"],
    ["Search the web for a Vite tutorial", "search"],
    ["帮我搜一下消费级显卡行情", "search"],
    ["用浏览器搜 Ocira", "search"],
    ["Search for McMurdo Station", "search"],
    ["这个说法有出处吗", "auto"],
    ["广州天气", "auto"],
    ["美术馆开放时间", "auto"],
    ["美术馆几点开门？", "auto"],
    ["Chicago weather", "auto"],
    ["周末去杭州需要带伞吗？", "auto"],
    ["这个周六出门需要带伞吗？请给日期和概率。", "auto"],
    ["下周二出发前的穿衣建议", "auto"],
    ["Will I need a raincoat on Saturday? Give a short answer.", "auto"],
    ["去社区看下对这个功能的评价", "auto"],
    ["给我一份近期上映电影的清单", "auto"],
    ["杭州去上海还有哪些选择", "auto"],
    ["再看下第二条", "auto"],
    ["帮我打开小红书", "auto"],
    ["@研究员 搜索 Ocira", "auto"],
    ["Please open YouTube", "auto"],
    ["点开刚才那个链接", "open"],
    ["你好", "none"],
    ["打开项目里的 README", "none"],
    ["请打开 ~/Downloads/index.ts", "none"],
    ["Open Finder", "none"],
    ["打开客户端设置", "none"],
    ["实现浏览器工具，修复浏览器打不开的问题", "none"],
    ["解释一下浏览器缓存是怎么工作的", "none"],
    ["如何打开浏览器", "none"],
    ["解释 browser.open 的用法", "none"],
    ["在仓库里搜一下最新版本", "none"],
    ["把 https://example.com 写入 README", "none"],
    ["请给下面的输出排版\n> 打开 https://example.org\n~~~\n联网查一下资料\n~~~", "none"],
    ["请给我一份普通的项目总结", "none"]
  ])("%s", (request, intent) => {
    expect(browserRequest(request).intent).toBe(intent);
  });

  it("binds a single source from the current instruction, never an ambiguous or quoted one", () => {
    const url = "https://example.org/abc123?q=X%2FY&v=2334#notice";
    expect(singleBrowserSource("这份公告几点截止？\n" + url)).toBe(url);
    expect(singleBrowserSource("请概括[公告](" + url + ")。")).toBe(url);
    for (const prompt of [url + " 和 https://other.example/1", "对比 example.org 和 " + url,
      "只看下面的例子\n> " + url, "不要联网 " + url, "把 " + url + " 写入 README",
      "读取 https://user:pass@example.org", "发布项目并核实 " + url]) {
      expect(singleBrowserSource(prompt), prompt).toBeUndefined();
    }
  });

  it("does not plan a deployment for a question about a release date", () => {
    const route = (prompt: string, requirePlanApproval = false) => analyzeTurnIntent({
      prompt, orchestration: { autoWorkflow: true, requirePlanApproval }
    }).orchestration.strategy;
    const question = "Python 目前的最新稳定版本是什么？请附官方发布日期。";
    expect(route(question)).toBe("single_loop");
    expect(route("Node.js 最新稳定版本和发布时间是什么？")).toBe("single_loop");
    expect(route("Latest stable version and release date of Python?")).toBe("single_loop");
    expect(route(question, true)).toBe("structured_dag");
    expect(route("请发布当前版本")).toBe("structured_dag");
  });

  it("distinguishes simple lookups from project, configuration and group work", () => {
    expect(browserRequest("这家门店什么时候下班？ https://example.org/project/file"))
      .toMatchObject({ intent: "read", lookup: true, dated: false });
    expect(browserRequest("周末需要穿厚外套吗？请简答。"))
      .toMatchObject({ intent: "auto", lookup: true, dated: true });
    expect(browserRequest("广州天气")).toMatchObject({ intent: "auto", lookup: true });
    expect(browserRequest("最新版本的官方发布日期是什么？").primarySource).toBe(true);
    expect(browserRequest("广州天气").primarySource).toBe(false);
    expect(browserRequest("请写个脚本获取广州天气").lookup).toBe(false);
    expect(browserRequest("不联网，推测 https://example.org/open/ 的用途")).toMatchObject({ blocked: true, intent: "none" });
    expect(browserRequest("当前首页排第一的文章标题和分数是什么？"))
      .toMatchObject({ intent: "auto", lookup: true });
    for (const prompt of [
      "今天修改 README.md，加上这条链接 https://example.org",
      "启动项目，预览 http://localhost:3000", "请创建一个每天查看最新价格的自动化",
      "根据今天的公告分工开工", "明天提醒我出门带伞", "打开设置", "不要联网，今天需要雨伞吗？",
      "生成一张今天营业时间的图片", "查看仓库里有哪些配置", "追加核对"
    ]) expect(browserRequest(prompt).lookup, prompt).toBe(false);
  });

  it.each(["不要联网", "禁止上网", "先别调用浏览器", "不用浏览器", "不要打开浏览器", "只根据已有资料",
    "不要点开这个链接", "不准访问该网站", "无需读取下面的网址", "别打开 https://a.test",
    "Don't browse", "No web", "offline only", "Don’t follow this link", "Do not visit https://a.test"])("respects a veto even when tools are named: %s", veto => {
    expect(browserRequest(veto + "，看看 https://a.test，browser.open")).toMatchObject({ intent: "none", blocked: true });
  });

  it("keeps background reads and a web veto distinct", () => {
    for (const text of ["只读取正文", "不要打开浏览器窗口", "不要弹窗，后台读取", "用 browser.fetch", "in the background"]) {
      expect(browserRequest(text + " https://docs.example.org")).toMatchObject({ intent: "read", blocked: false, background: true });
    }
    expect(browserRequest("不要搜索，读一下 https://a.test")).toMatchObject({ intent: "read", noSearch: true });
    expect(browserRequest("分别打开两个网站")).toMatchObject({ intent: "open", blocked: false });
    expect(browserRequest("> 不要联网\n查一下最新版本")).toMatchObject({ intent: "search", blocked: false });
  });
});
