import { sanitizeUserTurn } from "./sanitize.js";
import { resolveBrowserAddress } from "@myagent/protocol-sdk";

// Classify the current instruction only. A hint can offer tools to the model,
// but cannot authorize or initiate navigation on its own.
export type BrowserIntent = "open" | "read" | "search" | "auto" | "none";

const HIDE_PANE = /(?:不要|无需|不用|别|禁止)(?:自动)?(?:弹窗|(?:弹出|显示|打开)(?:浏览器)?(?:窗口|面板|侧栏))|\bwithout (?:showing|opening) (?:a |the )?(?:window|pane|tab)\b/giu;
const READ_ONLY = /(?:只|仅)(?:需|要)?(?:读取|抓取|获取)(?:网页|正文|页面)|(?:后台|静默)(?:读取|访问|搜索|抓取|查询)|\bin the background\b/iu;
const NO_WEB = /(?:不要|不用|不许|不准|不得|禁止|无需|不需要|不允许|先别|(?<!分)别|先不|暂不)(?:再|去|自动|使用|用|调用|通过|开|打开|点击|点开|启动|进行|在|查阅|搜索|浏览|任何|内置|访问|读取|抓取|这个|那个|这条|那条|该|此|以下|下面的|\s){0,7}(?:联网|上网|外网|网络|在线搜|网页|网站|网址|链接|浏览器|https?:\/\/|browser[._])|(?:仅限|只用|仅用|只看|只根据)(?:提供的)?(?:本地|离线|已有资料)|离线(?:回答|分析|处理|完成)/iu;
const NO_WEB_EN = /\b(?:offline only|no (?:web|internet|browsing|network)|(?:do not|don['’]t|never|without|avoid)\s+(?:use |using |open |opening |access |accessing |search |searching |follow |click |visit |fetch )?(?:the |a |this |that |any )?(?:internet|web|website|page|link|url|browser|network|browse|browsing|go online|https?:\/\/))\b/iu;
const NO_SEARCH = /(?:不要|禁止|无需|不用|别)(?:再|去|用|使用)?(?:搜索引擎|搜索|搜一下)|\b(?:do not|don't|never|without) search(?:ing)?\b/iu;

const ADDRESS = /https?:\/\/[^\s<>"']+|(?:^|[^\w.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+|\/|(?=$|[^\w.-]))|(?:^|[^\w./@-])(?:[\w-]+\.)+(?:com|net|org|cn|ai|io|dev|app|edu|gov|co|me|local|localhost|test|xyz|cloud|info|tech|site)(?=$|[^\w.-])/iu;
// “几点开门” and “九点开始” do not request navigation.
const OPEN = /打开|(?<![几零一二两三四五六七八九十\d])点开|访问|浏览一下|跳转|进入|预览|展示|启动.{0,6}浏览器|\b(?:open|visit|navigate to|preview|show me|launch|go to)\b/iu;
const PAGE = /浏览器|网址|网页|网站|官网|官方(?:网站|文档|资料|公告|博客)|链接|线上文档|在线文档|这篇文章|这个页面|该页面|首页|本地站点|百度|谷歌|必应|知乎|\b(?:web ?(?:page|site)|browser|url|site|link|github|google|bing|official (?:docs|documentation|site)|online docs)\b/iu;
const READ = /查看|看一?下|看看|读[一取]?|查阅|浏览|抓取|总结|概括|提取|核对|核实|验证|检查|分析|对比|翻译|参考|内容|讲了什么|写了什么|\b(?:read|check|browse|fetch|review|inspect|verify|summari[sz]e|translate|extract|compare|look at)\b/iu;
const SEARCH = /联网|上网|网上(?:查|搜|找|调研)|全网|(?:在线|网页|互联网)(?:搜索|查|找|检索)|(?:搜一?下|搜搜|帮我搜|搜索一下)|(?:搜|查|查询|查找|找|检索|调研|看看).{0,30}(?:资料|官方|官网|最新|发行|发布|新闻|天气|价格|股价|汇率|文档|教程|公开信息|文献|论文)|\b(?:web search|search (?:the )?(?:web|internet|online)|look up|google (?:for|the)|browse (?:the )?(?:web|internet)|(?:find|search for) .{1,48}(?:website|docs|sources))\b/iu;
const CURRENT = /(?:最新|最近|今天|今日|实时|当前|现在|明天).{0,24}(?:新闻|资讯|动态|行情|天气|气温|预报|股价|价格|汇率|比分|发布|版本|公告|政策|进展)|(?:天气|汇率|股价|新闻|行情|油价|气温).{0,12}(?:多少|怎么样|如何|今天|最新|现在)|\b(?:(?:latest|current|today.s?) .{0,28}(?:version|release|news|price|rate|weather)|weather (?:in|for))\b/iu;
const PREVIEW = /(?:预览|打开|实测|验收|验证|跑起来.{0,6}看看).{0,16}(?:前端|本地(?:开发)?(?:站点|网页|页面|服务)|页面|网页|网站|站点|首页|登录页|页面效果|界面效果)|(?:前端|本地(?:网页|页面|服务)|网页|页面|网站|站点|登录页|首页|开发服务器).{0,14}(?:预览|实际效果|渲染效果|能否打开|能不能打开|是否能打开|显示是否正常|是否正常显示|是否正常运行)|(?:启动|运行|跑起).{0,18}(?:项目|前端|服务).{0,16}(?:看.{0,6}效果|看看|预览|打开页面)|\b(?:preview (?:the )?(?:app|page|site|frontend)|check (?:the )?rendered page)\b/iu;
const META = /(?:如何|怎么|怎样|为什么).{0,10}(?:打开|启动|使用|设置|实现|调用)(?:内置)?浏览器|(?:实现|开发|修复|编写|设计|添加|修改|配置|解释|介绍|什么是).{0,12}(?:浏览器|网页|网站|链接|搜索功能)|浏览器(?:工具|功能|兼容|缓存|设置|原理|插件|扩展|权限|实现)|\b(?:implement|explain|fix|configure|how (?:do I|to)) .{0,20}(?:browser|web ?page|link)\b/iu;
const LOCAL_LOOKUP = /(?:在|查找|搜索|查一下|搜一下|看看).{0,10}(?:仓库|代码库|本项目|项目里|项目中|本地文件|源码|日志|历史记录|记忆)|(?:项目|代码|仓库|本地|文件)(?:里|中|内|的).{0,12}(?:查找|搜索|查一下|搜一下|版本|进展)|\b(?:search|find|grep) (?:in |the )?(?:files?|repository|repo|codebase|logs?)\b/iu;
const LITERAL_URL = /(?:写入|写到|添加到|改为|改成|替换|正则|提取(?:所有)?(?:网址|链接)|示例(?:网址|地址)|(?:代码|文件)中|(?:README|配置文件).{0,10}(?:写|改|加))|\b(?:replace|regex|insert|append|paste|example url)\b/iu;
// Some questions need current information without saying "search" or specifying a
// site. Let the model decide for these instead of inferring a URL from keywords.
const INFORMATION = /查(?:一下|下|查|看|询)|找(?:一下|下|找)|(?:帮我|给我|去|在).{0,18}(?:找|搜|看看|看一下|看下)|搜集|检索|调研|核实|核对|来源|出处|参考资料|有哪些|有没有|哪里|哪家|多少钱|能否提供|最新|最近|近期|附近|榜单|今天|明天|实时|第.{1,3}(?:条|篇|个结果)|\b(?:research|find|where|when|who|how much|sources?|today|recent|current|latest|search for)\b/iu;
// A service name by itself can be ambiguous (site vs. app). Give the model a
// choice, without maintaining a site list or guessing a URL from that name.
const NAMED_TARGET = /(?:打开|(?<![几零一二两三四五六七八九十\d])点开|访问|跳转到?|搜(?:索)?|(?:帮我|请)查|\b(?:open|visit|go to)\s+)\s*\S/iu;
const LOCAL_TARGET = /(?:本地|项目|文件|目录|路径|代码|仓库|日志|设置|插件|应用|软件|终端|桌面|客户端|备忘录|计算器|访达|快捷键|剪贴板|开关)|\b(?:app|file|folder|project|repository|repo|terminal|settings|finder|chrome|safari|vscode|readme|package\.json)\b|(?:^|\s)[.~]?\/|[\w-]+\.(?:md|txt|json|tsx?|jsx?|py|vue|rs|go|pdf|docx?)\b/iu;
// A question can precede a format requirement, a second sentence or an address.
const QUESTION = /[?？]|(?:吗|呢|如何|怎么样|多少|哪些|什么|是谁|哪款|哪种|哪儿|哪天)(?=$|[。!！\n])/u;
// A noun phrase may be the entire request. Offer tools without treating it
// as an explicit search or a reason to start a web request.
const LIVE_TOPIC = /(?:天气(?:预报)?|气温|开放时间|营业时间|几点(?:开门|开放|关门|打烊|闭馆)|时刻表|票价|汇率|股价|比分|油价|路况|\b(?:weather|forecast|opening hours|exchange rate|score|stock price))[。！？?.!]*$/iu;
const HTTP_ADDRESS = /https?:\/\/[^\s<>"'`，。！？；、]+/giu;
// A current value can be a premise of a computation rather than a missing
// fact. Preserve the model's choice without assuming it needs fresh data.
const PREMISE = /^(?:已知|假设|假如|给定|题设|设想|根据(?:以下|上述|上面|下列|给出|题目)|(?:given|suppose|assume|based on (?:this|these|the following))\b)/iu;
const DATED = /今[天早晚夜日]|明[天早晚日]|后天|(?:上|下|这|本)?(?:星期|周|礼拜)(?:[一二三四五六日天末]|以内)|(?:这|本|下)(?:周|月|季度)|\d{1,2}月\d{1,2}日|\b(?:today|tonight|tomorrow|this (?:week|month)|next (?:week|month)|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/iu;
// Keep the normal workbench and role instructions on mixed requests. This
// controls relevance only. Policy and the model still decide what can run.
const OTHER_WORK = /项目|仓库|代码|工作区|本地文件|文件夹|目录|日志|终端|脚本|命令|修改|开发|实现|修复|提交|编译|部署|启动.{0,12}(?:服务|前端)|写入|保存|导出|素材|图标|图片|生成.{0,12}(?:文件|文档|报告)|派发|派活|开工|分工|方案|配置|设置|提醒|自动化|定时|记忆|[点双]击|截图|登录|(?:SOUL|MEMORY|README)\.md|\b(?:project|repo|file|code|implement|edit|build|terminal|run|write|save|deploy|remind|schedule|configure|click|login)\b/iu;
const BROWSER_SEARCH = /(?:浏览器|百度|谷歌|必应|google|bing).{0,12}(?:搜|查|找)|\b(?:search|google) (?:for |on )?\S+/iu;
const TOOL_EXPLANATION = /(?:介绍|解释|实现|修复|开发|如何|怎么|什么是).{0,20}browser[._]|browser[._]\w+.{0,8}(?:原理|是什么|有什么用|怎么用)|\b(?:explain|implement|fix) (?:the )?browser[._]/iu;

export function browserRequest(raw: string) {
  const instruction = sanitizeUserTurn(raw).text;
  const withAddress = instruction.replace(HIDE_PANE, "");
  // Words like "open", "search" or "browser.fetch" in a URL are data.
  const text = withAddress.replace(HTTP_ADDRESS, " ");
  const explicit = /\bbrowser[._](open|fetch|search)\b/iu.exec(text)?.[1]?.toLowerCase();
  const background = withAddress !== instruction || READ_ONLY.test(text) || explicit === "fetch" && !OPEN.test(text);
  const blocked = NO_WEB.test(withAddress) || NO_WEB_EN.test(withAddress) || /不联网|不上网/u.test(text);
  const noSearch = blocked || NO_SEARCH.test(text);
  const address = ADDRESS.test(withAddress);
  const dated = DATED.test(text);
  // Only carry explicit calendar references, never arbitrary user text or URL paths.
  const weekdays = dated ? [...new Set(text.match(/[上本这下]个?(?:周|星期|礼拜)[一二三四五六日天]/gu))].slice(0, 7) : [];
  const topic = LIVE_TOPIC.test(text.trim());
  let intent: BrowserIntent = "none";
  if (text && !blocked && !TOOL_EXPLANATION.test(text)) {
    if (explicit) intent = explicit === "fetch" ? "read" : explicit === "open" ? "open" : "search";
    else if (address && !LITERAL_URL.test(text) && OPEN.test(text)) intent = "open";
    else if (address && !LITERAL_URL.test(text) && READ.test(text)) intent = "read";
    else if (!META.test(text) && !LOCAL_LOOKUP.test(text) && !(address && LITERAL_URL.test(text))) {
      if (SEARCH.test(text) || BROWSER_SEARCH.test(text)) intent = "search";
      else if (address) intent = "read";
      else if (CURRENT.test(text)) intent = PREMISE.test(text) ? "auto" : "search";
      else if (PREVIEW.test(text) || /(?:看看|看下|看一下).{0,8}(?:前端|页面|界面|首页)效果/u.test(text) ||
          PAGE.test(text) && OPEN.test(text)) intent = "open";
      else if (PAGE.test(text) && READ.test(text)) intent = "read";
      else if (topic || INFORMATION.test(text) || dated || text.length > 6 && QUESTION.test(text) ||
          NAMED_TARGET.test(text) && !LOCAL_TARGET.test(text)) intent = "auto";
    }
  }
  if (noSearch && intent === "search") intent = address ? "read" : "none";
  const lookup = intent !== "none" && !OTHER_WORK.test(text) &&
    (intent !== "auto" || topic || dated || PAGE.test(text) || OPEN.test(text)
      || /近期|附近|榜单|最新|最近|实时|\b(?:current|recent|latest)\b/iu.test(text));
  const primarySource = lookup && /官方|官网|原文|一手资料|\b(?:official|primary source|original document)\b/iu.test(text);
  return { intent, blocked, background, noSearch, address, lookup, dated, weekdays, primarySource };
}

/** Only a single unambiguous source in the current instruction can be bound.
 * Keep the raw address out of the shared intent snapshot and tool catalog. */
export function singleBrowserSource(raw: string, request = browserRequest(raw)): string | undefined {
  if (!request.lookup || request.intent !== "read" || !request.address) return;
  const text = sanitizeUserTurn(raw).text;
  const match = text.matchAll(HTTP_ADDRESS).next().value;
  if (!match || match[0].length > 8192) return;
  const prefix = text.slice(0, match.index);
  const rest = text.slice(match.index + match[0].length);
  if (ADDRESS.test(prefix + " " + rest)) return;
  let url = match[0].replace(/[.,;]+$/u, "");
  if (prefix.endsWith("(") && url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
  return resolveBrowserAddress(url) ?? undefined;
}
