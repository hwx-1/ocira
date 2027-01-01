// Keep the original user message intact, including the exact text used for request replay.
const groupAddress = /(^|[^a-zA-Z0-9_.+@-])[@＠][ \t]*(?:all|所有人|全体成员|全体)(?=[^\p{L}\p{N}_]|开始|开工|请|先讨论|讨论|先分析|查看进度|继续|$)/iu;
export function mentionsAll(content: string): boolean {
  return groupAddress.test(content);
}

export function withoutGroupAddress(content: string): string {
  return content.replace(groupAddress, "$1 ").trim();
}

/** 明确的暂缓、拒绝或未定案语气（无论出现在哪里都禁止自动派活）。 */
const explicitDeferral = /(?:暂不|先不|先别|不再|不要|别|无需|不用|禁止|取消|暂停)(?:自动)?(?:开始|建单|创建任务|执行|下发|派发|派活|开工|做|改|开发|实现|动手|落实)|尚未确定|没有结论|未达成|还没定|待讨论|待确认|仅讨论|只[是做]?讨论|建议先讨论|纯属举例|\b(?:do not execute|don't implement|discussion only)\b/i;

/** 真正要求用户做决定或暂停确认的疑问句（不再因技术说明里的“如果/例如”误杀）。 */
const blockingQuestion = /(?:要不要|是否(?:需要|现在|直接|立刻|先)?(?:动手|开工|执行|改|实现|派发|派活|继续)|行吗|可以吗|同意吗|确认一下|你觉得呢|你怎么看|请确认|需要先讨论吗)[？?]?|(?:^|\n)[^\n]*[？?]\s*$/i;

/** 用户在对话中明确发出“开工/按方案落地”指令。 */
const userExecutionGoAhead = /(?:^|[\s，,。!！：:])(?:(?:那|就|好|好的|可以|没问题|行|嗯|请|麻烦|现在|立即|立刻|马上|直接|赶紧|你|你们|大家|一起|来|去)[，,\s]*)*(?:开始(?:进行)?(?:执行实现|执行落地|实现开发|干活|你的工作|工作|做|改|干|执行|实现|开发|动手|落实|落地|重构|修复|改造|优化|编写|测试|验证|调试|部署|运行|启动|开工|推进|吧)|直接(?:进行)?(?:开工|执行|实现|开发|修改|改|修|修复|派活|动手|落地|做|重构|验证|测试|运行|启动|推进)|按(?:照)?(?:(?:这个|上面|刚才|刚刚|讨论|上述|此|最终|该)的?)?(?:方案|结论|计划|思路|设计|分工|要求|说的)?(?:直接|开始|立即|立刻|马上|来|去)?(?:做|改|执行|实现|开工|落地|开发|修复|办|来)|就这么(?:定|做|改|办)|可以(?:开工|开始|执行|实现|动手)了?|开工吧?|执行吧|实现吧|落实吧|落地吧|动手吧|推进吧|去(?:做|改|实现|执行|开发|修复|验证|测试|运行|启动)吧?|开始派活|自动派活|帮我(?:直接)?(?:改|修复|实现|重构|开发|优化|补齐)(?:$|[\s，,。!！～~吧了呀啊]))(?:$|[\s，,。!！～~吧了呀啊]|(?:实现|开发|落地|改造|修复|优化|测试|验证|运行|启动|执行|工作|推进|吧|了))/i;

/** Strip fenced code blocks and quoted lines before analyzing group message intent. */
function stripQuotedAndCode(raw: string): string {
  return raw
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, " ")
    .replace(/^[ \t]*>.*$/gm, " ")
    .trim();
}

/** 只把查询进度的短句当作查询，避免把“实现进度查询功能”误判为查询。 */
export function isGroupProgressQuery(content: string): boolean {
  const text = stripQuotedAndCode(content).replace(/[@＠][^\s，,。:：]+[，,。:：]*/g, "").trim().replace(/[？?！!。]+$/, "");
  if (/^(?:(?:这个|这些|刚才的|上次的|这次|本轮|任务|计划|步骤|你们|又|还|都|怎么回事|，|\s)*)(?:为什么|为啥|怎么|为何)(?:又|还|总是|一直|直接|就|都|会|自动|突然|被|\s)*(?:(?:没能|没有|未能|没法|没办法|未|没|无法|不能)(?:全部)?(?:完成|执行|继续|跑完|做完|通过验收)|(?:暂停|失败|停下|停住|中断|卡住|被跳过))(?:了|的|呢|啊|呀|吗|\s)*$/u.test(text)) return true;
  return /^(?:(?:请|帮我|麻烦|看下|看看|查一下|查看|查询|汇报|同步|说下|告诉我|现在|目前|当前|一下|这个|那个|刚才的|群里|所有|各个|你们|的|任务板|任务|项目|工作|执行|开发|整体|最新|\s)*)(?:进度|进展|状态|完成情况|执行情况|做到哪|到哪一步|怎么样了|完成了吗|做好了吗|做完了吗|还有哪些任务)(?:如何|怎么样|怎样|到哪|到哪一步|多少|是什么|呢|了|吗|啊|呀|一下|最新情况|\s)*$/u.test(text)
    || /^(?:.{1,64}(?:进度如何|进展如何|进度怎么样了?|处理得怎么样了|做到哪一步了|做完了吗|完成了吗|有进展吗)|(?:status|progress)(?: update)?)$/i.test(text);
}

/** Strip leading @mentions (preserving emails like a@b.com). */
function stripLeadingGroupMentions(raw: string): string {
  return raw.replace(/^(?:[@＠][ \t]*[^\s，,。:：]+[\s，,。:：]*)+/u, "").trim();
}

// Explicit holds always win, even if the same message describes the eventual change.
// Distinguish the analysis phase of an authorized task from an analysis-only request.
const waitForApproval = /(?:等|等到|等待|待|须经|需经|先让|需要|请|由)(?:我|用户|群主|我方|本人|我们|人工|你)?(?:的|先|来|再次|最终|明确)?(?:确认|同意|批准|拍板|授权|审批)|(?:等待?|待)(?:我|群主|用户)(?:的指令|说开始|通知)|(?:确认|同意|批准|拍板|授权)(?:(?:了|之后|后)?再|之后|后)(?:开始|动手|开工|执行|修改|改|写|开发|实现|派)|\b(?:wait for (?:my )?(?:approval|confirmation)|after my approval)\b/i;
const holdWork = /(?:不需要|不允许|不能|不得|暂缓|不要|禁止|先别|先不|暂不|不用|无需|别|不)(?:你们|你|大家)?(?:现在|自动|直接|实际|马上|立即|再|进行|开始)*(?:动手|写代码|干活|开工|执行|运行|派活|派发|开发|实现|改代码|修改|动代码|动文件)|(?:只|仅)(?:是|需|需要)?(?:做|进行|来|给|提供|输出)?(?:分析|讨论|探讨|评审|聊聊|建议|方案|计划)|只读(?:分析|排查|检查)|\b(?:discuss only|do not start|don't start|analysis only)\b/i;
const analysisFirst = /(?:先|大家|一起|都)(?:做|进行|来)?(?:分析|讨论|探讨|评审|聊聊)|集思广益|头脑风暴|讨论一下|先(?:给我|给出|给|出|提供)(?:一份|个)?(?:方案|计划)|^(?:请|帮我|麻烦)?(?:分析|评估|解释|说明)一下/;
const stagedWork = /(?:然后|之后|随后|再|接着)(?:直接|自动|开始)?(?:派活|派发|开工|执行|实现|开发|改造|修复|落地)/;
const startWork = /(?:^|[\s，,。!！：:])(?:那|就|好|好的|现在|请|帮我|你|你们|大家|一起|立即|立刻|马上|直接|去|来)*(?:开始(?:进行)?(?:消除|解决|处理|复测|排除|补齐|实现|开发|修复|优化|执行|改造|干活|工作|动手|编写|做|改|推进|按(?:照)?.{0,24}(?:干活|执行|开发|实施|实现))|直接(?:进行)?(?:实现|开发|修复|执行|开工|推进)|进行(?:开发|实现|实施|改造|修复|重构|测试|验证|落地)|按.{0,20}(?:落地|执行|实现|开发))|(?:根据|按照?).{1,32}(?:分工|任务|方案|计划)(?:来|开始|进行|继续)?(?:开发|执行|落实|实现|干活)/;
const asksForAdvice = /(?:要不要|能不能|可不可以|是否(?:需要|现在|可以)?|如何|怎么)(?:开始|开工|执行|开发|实现|改造|修复|优化|派活|派发)|你怎么看|你觉得(?:怎么样|如何|行不行|合适吗|呢)|(?:有哪些|怎么样|是否可行|可以吗|能做吗|可行吗|要多久|行不行|有什么(?:建议|风险|方案|区别|思路)|该怎么做|如何做|怎么做|如何实现|怎么实现|了吗|吗|呢)[。！!]*$|[?？]$/u;
const explicitActionVerb = /(?:^|[\s，,。!！：:])(?:(?:那|就|好|好的|请|麻烦|帮我|帮忙|需要|给我|立刻|马上|现在|直接|先|开始|继续|进行|你|你们|大家|去|来)[，,\s]*)*(?:实现|改造|开发|修复|优化|添加|新增|完成|编写|重构|落地|创建|生成|执行|制作|构建|写一个|干活|开工|改一下|修一下|解决|修改|做一个|启动|运行|操作|调试|部署|跑一下|测试一下|验证一下|打开(?:应用|页面|浏览器|服务|本地))|\b(?:implement|fix|build|create|start work|run|deploy|verify|test)\b/i;

export function isGroupDiscussionOnly(content: string): boolean {
  // Strip quoted text / code blocks first so pasted logs or examples never forge a hold or override.
  // A file-scope constraint is not a veto on the requested change. Keep the
  // original text for execution, and preserve any other hold in the same message.
  let text = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content))).replace(
    /(?:不要|不得|禁止|别|不能|不允许)(?:修改|改动?|动)(?:任何)?(?:无关|不相关|其他|其它)的?(?:文件|代码|模块|功能|目录)/g, " "
  );
  // A requested environment check can explicitly forbid source edits. Retain
  // the restriction in the original task and strip only that clause for routing.
  if (explicitSetup.test(text)) {
    text = text.replace(/([，,。；;\n])\s*(?:不要|不|不得|禁止|无需)(?:修改|改动)(?:项目源码|源代码|源码|项目代码|业务代码)(?=[。；;，,\s]|$)/gu, "$1");
  }
  if (!text) return false;
  if (explicitDeferral.test(text) || holdWork.test(text) || waitForApproval.test(text) || asksForAdvice.test(text)) return true;
  return analysisFirst.test(text) && !stagedWork.test(text) && !startWork.test(text) && !userExecutionGoAhead.test(text);
}

const explicitSetup = /^(?:请|现在|直接)*(?:开始|继续)(?:按照?(?:原|当前|现有)?(?:计划|方案|分工))?(?:解除|核验|验证|检查|排查|准备|修复|解决).{0,30}(?:运行环境|原生环境|环境阻塞|开发环境|工具链|环境依赖|编译环境|构建环境)(?!的|了)/u;

/** A short go-ahead authorizes the current scope. A new objective must reach the planner intact. */
export function isGroupStartCommand(content: string): boolean {
  const raw = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content)));
  if (!raw || raw.length > 48 || /[?？]/.test(raw)) return false;
  const text = raw.replace(/[，,。!！～~\s]/g, "");
  if (!text || text.length > 24) return false;
  return /^(?:(?:那|就|好|好的|可以|没问题|请|麻烦|现在|立即|立刻|马上|直接|赶紧|你们?|大家|一起|去|来)*(?:开始(?:进行)?(?:执行|实现|开发|干活|工作|动手|落实|落地|开工|推进|修复)?|直接(?:进行)?(?:开工|执行|实现|开发|动手|落地|推进)|(?:按(?:照)?(?:(?:这个|上面|刚才|刚刚|原|当前|现有)的?)?(?:方案|计划|结论|分工)?)?(?:继续|接着|恢复)?(?:推进|执行|实现|开发|开工|干活|落地|实施)|开工|执行|实现|落实|落地|动手|推进))(?:吧|了|呀|啊)*$/u.test(text);
}

export function isGroupResume(content: string): boolean {
  return /^(?:请|现在)?(?:继续|继续执行|继续开工|恢复执行|重试|重试失败任务|接着做)[！!。吧]*$/.test(content.replace(/^(?:[@＠][^\s，,。:：]+[\s，,。:：]+)+/, "").trim());
}

export function allowsGroupConclusion(content: string): boolean {
  if (isGroupProgressQuery(content)) return false;
  if (explicitDeferral.test(content)) return false;
  if (blockingQuestion.test(content.trim())) return false;
  return true;
}

/** Parse once at the input boundary. Recognition alone never confers permission. */
export type GroupCommandKind = "progress" | "pause" | "cancel" | "hold" | "chat" | "start" | "resume" | "work";
export interface GroupCommand {
  kind: GroupCommandKind;
  /** Instruction without a recipient, quotes, or example code. */
  text: string;
  actionable: boolean;
  goAhead: boolean;
  decision?: string;
  correction?: { kind: "verify" | "repair"; subject: string };
}

function correctionSubject(value?: string) {
  return (value ?? "").trim().split(/[，,。!！\s]/u)[0] ?? "";
}

// Reading or showing a page is available in discussion. Starting a server,
// editing a project or operating its UI still requires the normal worker route.
function browserNavigationOnly(text: string) {
  const command = text.replace(/^(?:(?:请|麻烦|帮我|先|现在|直接|给我|你们?|大家|去|来)[，,\s]*)+/u, "");
  if (!/^(?:打开|启动(?:内置)?浏览器|验证一下|测试一下|(?:verify|test)\b)/iu.test(command)) return false;
  if (!/(?:浏览器|网页|页面|站点|首页|网站|官网|链接|https?:\/\/|localhost[:/]|127\.0\.0\.1|\b(?:website|webpage|browser)\b)/iu.test(command)) return false;
  const rest = command.replace(/https?:\/\/[^\s，。；、]+/giu, " ").replace(/启动(?:内置)?浏览器/u, "");
  return !/改|修|实现|开发(?!站点|环境|服务器)|写|生成|创建|添加|部署|执行|派活|编译|打包|重构|开工|启动|运行|跑|提交|操作|点击|截图|登录(?!页)|\b(?:implement|fix|build|create|run|edit|write|test suite|deploy|click|submit|login)\b/iu.test(rest);
}

export function parseGroupCommand(content: string): GroupCommand {
  const text = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content)));
  const command = (kind: GroupCommandKind, goAhead = false): GroupCommand => ({
    kind, text, goAhead, actionable: kind === "start" || kind === "resume" || kind === "work"
  });
  if (!text) return command(content.trim() ? "hold" : "chat");
  const control = /^(暂停|停止|取消)(?:当前|总控)?计划[！!。]*$/.exec(text);
  if (control) return command(control[1] === "暂停" ? "pause" : "cancel");
  if (isGroupProgressQuery(text)) return command("progress");
  if (isGroupDiscussionOnly(text)) return command("hold");
  if (isGroupResume(text)) return command("resume");
  if (isGroupStartCommand(text)) return command("start", true);
  // A decision and permission to act are separate facts. The desktop option card
  // and a typed choice convey the same key, but only "开始" (or task mode) starts work.
  const choice = /^(?:我)?(?:选(?:择|定)?|采用|按)\s*(?:方案\s*)?([A-D一二三四1-4])(?:\s*方案)?(?:[，,\s]*(?:请|直接|立即)?(开始|继续|执行|开工)(?:执行|吧)?)?[！!。]*$/iu.exec(text);
  const card = /^(?:【已选定方案\s*([A-D])\s*并立即派活】|我选择方案\s*([A-D])[：:])/iu.exec(text);
  const decision = choice?.[1] ?? card?.[1] ?? card?.[2];
  if (decision) {
    const execute = !!choice?.[2] || !!card?.[1];
    return { ...command(execute ? "work" : "chat", execute), decision: decision.toUpperCase() };
  }
  // Scope a request to verify an existing issue before falling back to general work.
  const check = /^(?:(?:那|就|好|好的|你们?|请|麻烦|现在|直接|马上|先|帮我|给我)[，,\s]*)*(?:开始|继续|只|仅)(?:进行)?(?:验证|检查|测试)(?:一下)?(.*)$/u.exec(text);
  if (check) return { ...command("work", true), correction: { kind: "verify", subject: correctionSubject(check[1]) } };
  const target = /^(?:(?:那|就|好|好的|你们?|请|麻烦|现在|直接|马上|只|仅|先|帮我|给我|开始|继续|进行)[，,\s]*)*(复测|回归验证|修复|修正|修好|解决|消除|排除|处理|补齐|整改)(.*)$/u.exec(text);
  const goAhead = userExecutionGoAhead.test(text) || startWork.test(text) ||
    (analysisFirst.test(text) && stagedWork.test(text));
  const verify = target?.[1] === "复测" || target?.[1] === "回归验证";
  // Keep the plan qualifier and the new deliverable together. A bare plan
  // reference, an example or a question does not start a worker.
  const plannedWork = /^(?:(?:请|麻烦|帮我|现在|直接|开始|继续|接着)[，,\s]*)*(?:按照?|根据)(?:原|这个|现有|当前|上述|之前的|刚才的)?(?:计划|方案|分工)(?:继续|开始|直接|进行)?(?:新增|添加|创建|生成|编写|补齐|完成|重构|优化|修改|修复|验证|测试)(?!的|了)(?=[^\s，,。！？]|\s+\S)/u.test(text)
    && !/(?:在哪|是什么|为什么|怎么|如何|能否|是否|举例|示例|以后再|等会再)/u.test(text);
  const setup = explicitSetup.test(text) && !/(?:在哪|是什么|为什么|怎么|如何|能否|是否|举例|示例|以后再|等会再|要多久|[？?])/u.test(text);
  if (!goAhead && !verify && !plannedWork && !setup && (!explicitActionVerb.test(text) || browserNavigationOnly(text))) return command("chat");
  if (!target) return command("work", goAhead);
  const subject = correctionSubject(target[2]);
  return { ...command("work", goAhead), correction: { kind: verify ? "verify" : "repair", subject } };
}

/** A constraint on a running job can narrow its scope without authorizing a new job. */
export function isGroupSteering(command: GroupCommand): boolean {
  if (!command.text || asksForAdvice.test(command.text) || command.decision) return false;
  if (command.kind === "hold") {
    // A trailing scope limit ("补齐报告，不修改业务代码") belongs to
    // an existing job only. Never reinterpret a pause or a request for advice.
    const rest = command.text
      .replace(/^(?:请|先)?(?:不要|别|不许|禁止)(?:修改|改动?|动|碰|调整|删除)[^，,。\n]+[，,。]\s*(?=本次|这次|一期|只|仅|改为|保持|保留|优先)/u, " ")
      .replace(/(?:请|先)?(?:不要|别|不许|禁止|不得|不)(?:修改|改动?|动|碰|调整|删除)(?:任何)?(?:业务代码|项目源码|源码|代码|前端|后端|协议|数据库|配置文件|依赖|其他文件)(?:协议|代码|文件)?(?=[，,。；;\s]|$)/gu, " ");
    if (rest === command.text || isGroupDiscussionOnly(rest)) return false;
    return /(?:本次|这次|一期|只|仅|改为|保持|保留|优先|沿用|复用|补齐|补上|补充方向|核对|完善|修订|交付|更新文档)/u.test(rest);
  }
  return command.kind === "work" || command.kind === "chat";
}

export function isUserExecutionGoAhead(content: string): boolean {
  return parseGroupCommand(content).goAhead;
}

export function isGroupActionableInstruction(content: string): boolean {
  return parseGroupCommand(content).actionable;
}

/**
 * 根据用户当前选择的发送模式与输入内容，推导本轮实际应采用的模式（chat / task）：
 * - 处于「立即开工(task)」但内容属于纯讨论/提问/查进度 → 自动降级为「群内讨论(chat)」；
 * - 处于「群内讨论(chat)」且允许自动派活，内容表达明确开工/执行/操作意图 → 自动升级为「立即开工(task)」。
 */
export function resolveAutoGroupMode(
  requestedMode: "chat" | "task",
  content: string,
  options: { autoDispatch?: boolean } = {}
): { mode: "chat" | "task"; autoSwitched: boolean; reason?: "discussion" | "progress" | "execution" } {
  const trimmed = content.trim();
  if (!trimmed) return { mode: requestedMode, autoSwitched: false };
  const command = parseGroupCommand(trimmed);
  if (command.kind === "progress") {
    return { mode: "chat", autoSwitched: requestedMode !== "chat", reason: "progress" };
  }
  if (command.kind === "hold" || command.kind === "cancel" || command.kind === "pause") {
    return { mode: "chat", autoSwitched: requestedMode !== "chat", reason: "discussion" };
  }
  if (requestedMode === "chat" && options.autoDispatch !== false && command.actionable) {
    return { mode: "task", autoSwitched: true, reason: "execution" };
  }
  return { mode: requestedMode, autoSwitched: false };
}
