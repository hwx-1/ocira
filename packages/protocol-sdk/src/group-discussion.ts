import { z } from "zod";

export const GroupBoardPlanSchema = z.object({
  goal: z.string().trim().min(1).max(500),
  work: z.string().trim().min(1).max(8000),
  deliverables: z.string().trim().min(1).max(2000),
  acceptanceCriteria: z.string().trim().min(1).max(2000),
  suggestedBotId: z.string().trim().min(1).max(120).nullable(),
  /** 群任务板 ID。不能唯一匹配的依赖原文保留供修订，审批时必须全部解析。 */
  dependsOn: z.array(z.string().trim().min(1).max(200)).max(32)
}).strict();

export type GroupBoardPlan = z.infer<typeof GroupBoardPlanSchema>;

export interface GroupBoardProposal {
  /** 发起本轮讨论的用户消息。同轮并发回复最多生成一张单。 */
  sourceMessageId: number;
  conclusionMessageId: number;
  revision: number;
  plan: GroupBoardPlan;
  feedback: { revision: number; problem: string; suggestion: string; at: number }[];
  approvedAt: number | null;
}

const reviewTarget = {
  groupId: z.string().min(1),
  boardTaskId: z.string().min(1),
  revision: z.number().int().positive()
};

export const GroupBoardReviewSchema = z.discriminatedUnion("action", [
  z.object({ ...reviewTarget, action: z.literal("approve") }).strict(),
  z.object({
    ...reviewTarget, action: z.literal("request_changes"),
    problem: z.string().trim().max(2000).default(""),
    suggestion: z.string().trim().max(2000).default("")
  }).strict(),
  z.object({ ...reviewTarget, action: z.literal("revise"), plan: GroupBoardPlanSchema }).strict()
]);

export type GroupBoardReview = z.infer<typeof GroupBoardReviewSchema>;
export type GroupMessageIntent = "discussion" | "conclusion" | "progress" | "direct" | "board";

export interface GroupSendInput {
  groupId: string;
  threadId?: string;
  content: string;
  mode?: "chat" | "task" | "board";
  replyToId?: number;
  skillIds?: string[];
  /** 一次性多选的目标成员。设有总控时，@所有人 开工仍由总控先分析，多选限制候选执行人。 */
  targetBotIds?: string[];
  /** 同一次发送重试必须沿用此值。 */
  requestId?: string;
}

export interface GroupSendResult {
  groupId: string;
  threadId?: string;
  messageId: number;
  mode: "chat" | "task" | "board";
  intent: GroupMessageIntent;
  boardTaskId?: string;
  duplicated?: boolean;
  dispatchUnknown?: boolean;
  dispatches: { botId: string; botName: string; workerId: string; taskId: string; status: string; error?: string }[];
}

type Member = { id: string; name: string; enabled: boolean | number; persona?: string };
type BoardItem = { id: string; title: string };
export interface DiscussionContext {
  members: Member[];
  tasks: BoardItem[];
}

const decision = /(?:^|[。！\n，,])\s*(?:(?:我们|大家|那就|现在)\s*)?(?:(?:最终|讨论|会议|任务|明确|达成的)?结论|(?:最终|一致)?决定|已达成一致|达成共识|最终方案|确定方案|实施方案|执行方案|分工方案|分工如下|就这么定了?|定稿|确认执行|行动项|决定如下|decision|action items?)(?:如下)?\s*[：:,，。!！\s-]*/i;
const action = /实现|开发|修复|解决|优化|新增|添加|补充|补齐|补上|完成|修改|更新|调整|重构|迁移|接入|改[成为造]|编写|写[一出好份个]|整理|交付|输出|生成|制作|设计|搭建|创建|上线|发布|部署|验证|测试|回归|检查|审查|排查|分析|调研|移除|删除|支持|替换|适配|集成|构建|提供|导出|提交|落地|推进|\b(?:implement|build|add|fix|write|test|update|deliver|deploy|create|remove|refactor)\b/i;

/** 明确的暂缓、拒绝或未定案语气（无论出现在哪里都禁止自动派活）。 */
const explicitDeferral = /(?:暂不|先不|先别|不再|不要|别|无需|不用|禁止|取消|暂停)(?:自动)?(?:建单|创建任务|执行|下发|派发|派活|开工|做|改|开发|实现|动手|落实)|尚未确定|没有结论|未达成|还没定|待讨论|待确认|仅讨论|只[是做]?讨论|建议先讨论|纯属举例|\b(?:do not execute|don't implement|discussion only)\b/i;

/** 真正要求用户做决定或暂停确认的疑问句（不再因技术说明里的“如果/例如”误杀）。 */
const blockingQuestion = /(?:要不要|是否(?:需要|现在|直接|立刻|先)?(?:动手|开工|执行|改|实现|派发|派活|继续)|行吗|可以吗|同意吗|确认一下|你觉得呢|你怎么看|请确认|需要先讨论吗)[？?]?|(?:^|\n)[^\n]*[？?]\s*$/i;

/** 用户在对话中明确发出“开工/按方案落地”指令。 */
const userExecutionGoAhead = /(?:^|[\s，,。!！：:])(?:(?:那|就|好|好的|可以|没问题|行|嗯|请|麻烦|现在|立即|立刻|马上|直接|赶紧|你|你们|大家|一起|来|去)[，,\s]*)*(?:开始(?:进行)?(?:执行实现|执行落地|实现开发|干活|你的工作|工作|做|改|干|执行|实现|开发|动手|落实|落地|重构|修复|改造|优化|编写|测试|验证|调试|部署|运行|启动|开工|推进|吧)|直接(?:进行)?(?:开工|执行|实现|开发|修改|改|修|修复|派活|动手|落地|做|重构|验证|测试|运行|启动|推进)|按(?:照)?(?:(?:这个|上面|刚才|刚刚|讨论|上述|此|最终|该)的?)?(?:方案|结论|计划|思路|设计|分工|要求|说的)?(?:直接|开始|立即|立刻|马上|来|去)?(?:做|改|执行|实现|开工|落地|开发|修复|办|来)|就这么(?:定|做|改|办)|可以(?:开工|开始|执行|实现|动手)了?|开工吧?|执行吧|实现吧|落实吧|落地吧|动手吧|推进吧|去(?:做|改|实现|执行|开发|修复|验证|测试|运行|启动)吧?|开始派活|自动派活|帮我(?:直接)?(?:改|修复|实现|重构|开发|优化|补齐)(?:$|[\s，,。!！～~吧了呀啊]))(?:$|[\s，,。!！～~吧了呀啊]|(?:实现|开发|落地|改造|修复|优化|测试|验证|运行|启动|执行|工作|推进|吧|了))/i;

/** 匹配 Bot 回复中显式输出的结构化派活代码块：```dispatch ... ``` */
const DISPATCH_BLOCK_RE = /```(?:dispatch|group-dispatch)\s*\n([\s\S]*?)```/gi;

/** 匹配 Bot 回复中显式输出的 A/B/C/D 方案选项代码块：```options ... ``` */
const OPTIONS_BLOCK_RE = /```(?:options|choices|group-options)\s*\n([\s\S]*?)```/gi;

export interface GroupPlanOption {
  /** 选项编号，如 A / B / C / D */
  key: string;
  title: string;
  summary?: string;
  recommended?: boolean;
  /** 选定该方案后建议派发的成员名或 ID（支持多人并行） */
  bots?: string[];
  /** 选定该方案后用于直接派活的详细执行说明 */
  instruction?: string;
}

export interface GroupPlanOptionsProposal {
  question?: string;
  options: GroupPlanOption[];
}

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
const startWork = /(?:^|[\s，,。!！：:])(?:那|就|好|好的|现在|请|帮我|你|你们|大家|一起|立即|立刻|马上|直接|去|来)*(?:开始(?:进行)?(?:实现|开发|修复|优化|执行|改造|干活|工作|动手|编写|做|改|推进|按(?:照)?.{0,24}(?:干活|执行|开发|实施|实现))|直接(?:进行)?(?:实现|开发|修复|执行|开工|推进)|进行(?:开发|实现|实施|改造|修复|重构|测试|验证|落地)|按.{0,20}(?:落地|执行|实现|开发))|(?:根据|按照?).{1,32}(?:分工|任务|方案|计划)(?:来|开始|进行|继续)?(?:开发|执行|落实|实现|干活)/;
const asksForAdvice = /(?:要不要|能不能|可不可以|是否(?:需要|现在|可以)?|如何|怎么)(?:开始|开工|执行|开发|实现|改造|修复|优化|派活|派发)|你怎么看|你觉得(?:怎么样|如何|行不行|合适吗|呢)|(?:有哪些|怎么样|是否可行|可以吗|能做吗|可行吗|要多久|行不行|有什么(?:建议|风险|方案|区别|思路)|该怎么做|如何做|怎么做|如何实现|怎么实现|了吗|吗|呢)[。！!]*$|[?？]$/u;
const explicitActionVerb = /(?:^|[\s，,。!！：:])(?:(?:那|就|好|好的|请|麻烦|帮我|帮忙|需要|给我|立刻|马上|现在|直接|先|开始|继续|进行|你|你们|大家|去|来)[，,\s]*)*(?:实现|改造|开发|修复|优化|添加|新增|完成|编写|重构|落地|创建|生成|执行|制作|构建|写一个|干活|开工|改一下|修一下|解决|修改|做一个|启动|运行|操作|调试|部署|跑一下|测试一下|验证一下|打开(?:应用|页面|浏览器|服务|本地))|\b(?:implement|fix|build|create|start work|run|deploy|verify|test)\b/i;

export function isGroupDiscussionOnly(content: string): boolean {
  // Strip quoted text / code blocks first so pasted logs or examples never forge a hold or override.
  // A file-scope constraint is not a veto on the requested change. Keep the
  // original text for execution, and preserve any other hold in the same message.
  const text = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content))).replace(
    /(?:不要|不得|禁止|别|不能|不允许)(?:修改|改动?|动)(?:任何)?(?:无关|不相关|其他|其它)的?(?:文件|代码|模块|功能|目录)/g, " "
  );
  if (!text) return false;
  if (explicitDeferral.test(text) || holdWork.test(text) || waitForApproval.test(text) || asksForAdvice.test(text)) return true;
  return analysisFirst.test(text) && !stagedWork.test(text) && !startWork.test(text) && !userExecutionGoAhead.test(text);
}

/** A keyword inside a question, code example or quoted plan is not authorization. */
export function isUserExecutionGoAhead(content: string): boolean {
  const text = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content)));
  if (!text || isGroupProgressQuery(text) || isGroupDiscussionOnly(text)) return false;
  return userExecutionGoAhead.test(text) || startWork.test(text) || (analysisFirst.test(text) && stagedWork.test(text));
}

/**
 * 判断用户消息是否表达了明确的执行/落地/操作意图（非纯讨论、非查进度、非暂缓）。
 * daemon 路由与桌面端输入区共用此判定，确保「群内讨论 ↔ 立即开工」自动切换行为一致。
 */
export function isGroupActionableInstruction(content: string): boolean {
  const text = stripLeadingGroupMentions(stripQuotedAndCode(withoutGroupAddress(content)));
  if (!text || isGroupProgressQuery(content) || isGroupDiscussionOnly(content)) return false;
  return isUserExecutionGoAhead(content) || isGroupResume(content) || explicitActionVerb.test(text);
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
  const instruction = withoutGroupAddress(trimmed);
  if (isGroupProgressQuery(instruction)) {
    return { mode: "chat", autoSwitched: requestedMode !== "chat", reason: "progress" };
  }
  if (isGroupDiscussionOnly(instruction)) {
    return { mode: "chat", autoSwitched: requestedMode !== "chat", reason: "discussion" };
  }
  if (requestedMode === "chat" && options.autoDispatch !== false && isGroupActionableInstruction(trimmed)) {
    return { mode: "task", autoSwitched: true, reason: "execution" };
  }
  return { mode: requestedMode, autoSwitched: false };
}

// Keep the original user message intact, including the exact text used for request replay.
const groupAddress = /(^|[^a-zA-Z0-9_.+@-])[@＠][ \t]*(?:all|所有人|全体成员|全体)(?=[^\p{L}\p{N}_]|开始|开工|请|先讨论|讨论|先分析|查看进度|继续|$)/iu;
export function mentionsAll(content: string): boolean {
  return groupAddress.test(content);
}

export function withoutGroupAddress(content: string): string {
  return content.replace(groupAddress, "$1 ").trim();
}

export function resolveGroupCoordinator<T extends { id: string; name: string }>(
  members: readonly T[], setting?: string | null
): T | undefined {
  if (setting != null) return members.find(b => b.id === setting);
  const leads = members.filter(b => /^(?:总控(?:\s*(?:agent|机器人))?|coordinator)$/i.test(b.name.trim()));
  return leads.length === 1 ? leads[0] : undefined;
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

/** 从展示文本中移除 ```dispatch / ```options 机读块（保留人类可读的正文；若全文仅代码块则保留原文避免空消息）。 */
export function stripGroupDispatchBlocks(content: string): string {
  const stripped = content
    .replace(DISPATCH_BLOCK_RE, "")
    .replace(OPTIONS_BLOCK_RE, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return stripped || content.trim();
}

const OPTION_KEYS = ["A", "B", "C", "D", "E", "F"] as const;
const CN_NUM_TO_INDEX: Record<string, number> = { "一": 0, "二": 1, "三": 2, "四": 3, "五": 4, "六": 5 };

/**
 * 从 Bot 讨论回复中提取 A/B/C/D 备选方案卡片：
 * 1. 优先解析显式 ```options JSON 块；
 * 2. 回退识别 Markdown 中的「方案 A / 方案 B」「方案一 / 方案二」「A. / B.」等结构化选项（至少 2 项、最多 6 项）。
 */
export function extractGroupPlanOptions(content: string): GroupPlanOptionsProposal | null {
  const blockMatches = [...content.matchAll(OPTIONS_BLOCK_RE)];
  for (const match of blockMatches) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      const question = parsed && typeof parsed === "object" && !Array.isArray(parsed) && typeof (parsed as { question?: unknown }).question === "string"
        ? (parsed as { question: string }).question.trim()
        : undefined;
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { options?: unknown }).options)
          ? (parsed as { options: unknown[] }).options
          : [];
      const options: GroupPlanOption[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const obj = item as Record<string, unknown>;
        const title = typeof obj.title === "string" ? obj.title.trim()
          : typeof obj.label === "string" ? obj.label.trim() : "";
        if (!title) continue;
        const rawKey = typeof obj.key === "string" ? obj.key.trim().toUpperCase() : "";
        const key = /^[A-F]$/.test(rawKey) ? rawKey : OPTION_KEYS[options.length] ?? String(options.length + 1);
        const summary = typeof obj.summary === "string" ? obj.summary.trim()
          : typeof obj.description === "string" ? obj.description.trim() : undefined;
        const instruction = typeof obj.instruction === "string" ? obj.instruction.trim()
          : typeof obj.work === "string" ? obj.work.trim() : undefined;
        const rawBots = Array.isArray(obj.bots) ? obj.bots
          : typeof obj.bot === "string" ? [obj.bot] : [];
        const bots = rawBots.filter((b): b is string => typeof b === "string" && b.trim().length > 0).map((b) => b.trim());
        options.push({
          key,
          title: title.slice(0, 140),
          ...(summary ? { summary: summary.slice(0, 320) } : {}),
          ...(obj.recommended === true ? { recommended: true } : {}),
          ...(bots.length > 0 ? { bots } : {}),
          ...(instruction ? { instruction: instruction.slice(0, 2000) } : {})
        });
        if (options.length >= OPTION_KEYS.length) break;
      }
      if (options.length >= 2) return { ...(question ? { question } : {}), options };
    } catch {
      continue;
    }
  }

  // 自然语言回退：识别 Markdown 中的「方案 A / 方案 B」「选项 A / 选项 B」「方案一 / 方案二」「A. / B.」
  const withoutCode = content.replace(/```[\s\S]*?```/g, "");
  const lines = withoutCode.split(/\r?\n/);
  const headingRe = /^\s*(?:#{1,6}\s+|[-*•]\s+)?\*{0,2}(?:(?:方案|选项|路径|策略|Option)\s*([A-F]|[1-6]|[一二三四五六])|([A-F])\s*[.、)])\*{0,2}\s*[：:.\-—]?\s*(.+?)\s*$/i;
  const parsed: Array<{ idx: number; key: string; title: string; summaryLines: string[]; recommended: boolean }> = [];
  let current: { idx: number; key: string; title: string; summaryLines: string[]; recommended: boolean } | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const m = headingRe.exec(trimmed);
    if (m) {
      const token = (m[1] ?? m[2] ?? "").toUpperCase();
      let keyIndex = -1;
      if (/^[A-F]$/.test(token)) keyIndex = token.charCodeAt(0) - 65;
      else if (/^[1-6]$/.test(token)) keyIndex = Number(token) - 1;
      else if (token in CN_NUM_TO_INDEX) keyIndex = CN_NUM_TO_INDEX[token];
      if (keyIndex >= 0 && keyIndex < OPTION_KEYS.length) {
        const rawTitle = m[3].replace(/^\*{1,2}|\*{1,2}$/g, "").replace(/[：:]\s*$/, "").trim();
        if (rawTitle.length >= 2 && rawTitle.length <= 160) {
          const recommended = /(?:^|[\s(（【\[])推荐(?:[\s)）】\]]|$)/.test(rawTitle);
          const cleanTitle = rawTitle.replace(/\s*[(（【\[]\s*推荐\s*[)）】\]]/g, "").trim();
          current = {
            idx: keyIndex,
            key: OPTION_KEYS[keyIndex],
            title: cleanTitle || rawTitle,
            summaryLines: [],
            recommended
          };
          parsed.push(current);
          continue;
        }
      }
    }
    if (current) {
      if (!trimmed) {
        if (current.summaryLines.length > 0) current = null;
        continue;
      }
      if (/^#{1,6}\s+/.test(trimmed) || /^(?:总结|建议|结论|请(?:选择|回复|确认))/.test(trimmed)) {
        current = null;
        continue;
      }
      if (current.summaryLines.length < 2) {
        const clean = trimmed.replace(/^[-*•]\s+/, "").replace(/\*\*/g, "").trim();
        if (clean) current.summaryLines.push(clean);
      }
    }
  }

  // 必须至少有 A、B 两个不同选项，且从 A（索引 0）起步，避免把随机编号误判为方案选择
  const unique = new Map<string, GroupPlanOption>();
  for (const item of parsed) {
    if (unique.has(item.key)) continue;
    const summary = item.summaryLines.join(" ").trim();
    unique.set(item.key, {
      key: item.key,
      title: item.title.slice(0, 140),
      ...(summary ? { summary: summary.slice(0, 260) } : {}),
      ...(item.recommended ? { recommended: true } : {})
    });
  }
  if (unique.size < 2 || !unique.has("A") || !unique.has("B")) return null;
  const ordered = OPTION_KEYS.map((k) => unique.get(k)).filter((item): item is GroupPlanOption => Boolean(item));
  return { options: ordered };
}

function plain(text: string) {
  return text.replace(/```[\s\S]*?```/g, "").replace(/^\s*>.*$/gm, "")
    .replace(/^[ \t]*(?:#{1,6}|[-*•])\s+/gm, "").replace(/\*\*|[【】`]/g, "").trim();
}

const fields = {
  goal: ["任务目标", "目标", "任务名称", "标题", "goal"],
  work: ["具体工作", "工作内容", "执行内容", "任务内容", "工作", "执行步骤", "分工", "work"],
  deliverables: ["交付物", "交付成果", "产出物", "产出", "交付", "deliverables?"],
  acceptanceCriteria: ["验收要求", "验收标准", "验收条件", "验收", "acceptance(?: criteria)?"],
  suggestedBotId: ["建议执行机器人", "建议机器人", "执行机器人", "负责人", "执行人", "指派给", "机器人", "执行者", "assignee", "bot"],
  dependsOn: ["前置任务", "任务依赖", "前置依赖", "依赖任务", "依赖", "depends on", "dependencies"]
};
const labels = new RegExp('(' + Object.values(fields).flat().join('|') + ')\\s*[：:]\\s*', 'gi');

function splitFields(text: string) {
  const matches = [...text.matchAll(labels)];
  const values: Partial<Record<keyof GroupBoardPlan, string>> = {};
  for (const [index, match] of matches.entries()) {
    const key = (Object.keys(fields) as (keyof GroupBoardPlan)[]).find((k) =>
      fields[k].some((label) => new RegExp('^' + label + '$', 'i').test(match[1]))
    );
    const value = text.slice(match.index! + match[0].length, matches[index + 1]?.index).trim().replace(/[，,。;；\s]+$/, "");
    if (key && value) values[key] = [values[key], value].filter(Boolean).join("\n");
  }
  return { values, intro: text.slice(0, matches[0]?.index).trim().replace(/[，,。;；\s]+$/, "") };
}

function resolveDependencies(raw: string, tasks: BoardItem[]) {
  const refs = raw.split(/[，,、;；\n]+/).map(s => s.trim().replace(/^[#「【\[]|[」】\]]$/g, ""))
    .filter(s => s && !/^(无|无依赖|没有|无需|none|null|-)$/i.test(s));
  return [...new Set(refs.flatMap(ref => {
    const ids = ref.match(/\bbt_[\w-]+/g);
    if (ids) return ids;
    const matches = tasks.filter(task => task.title === ref || task.id === ref);
    return matches.length === 1 ? matches[0].id : ref;
  }))];
}

function resolveExplicitBots(explicit: string, members: Member[]): Member[] {
  const tokens = explicit
    .split(/[、,，;；/\s]+/)
    .map((s) => s.replace(/^@/, "").trim())
    .filter(Boolean);
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const matched: Member[] = [];
  const seen = new Set<string>();
  // 优先整段匹配（兼容含空格的 Bot 名称，如 "review.c++ pro"）
  const wholeClean = explicit.replace(/^@/, "").trim();
  const wholeHit = sorted.find((bot) => bot.name === wholeClean || bot.id === wholeClean);
  if (wholeHit) return [wholeHit];

  for (const token of tokens) {
    const hit = sorted.find((bot) => bot.name === token || bot.id === token);
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      matched.push(hit);
    }
  }
  if (matched.length > 0) return matched;
  // 再按子串顺序命中（兼容 "由研发和质检协作" 等自然语言写法）
  for (const bot of sorted) {
    if (bot.name && explicit.includes(bot.name) && !seen.has(bot.id)) {
      seen.add(bot.id);
      matched.push(bot);
    }
  }
  return matched;
}

function suggestBot(explicit: string | undefined, text: string, members: Member[]) {
  const enabled = members.filter(bot => bot.enabled);
  if (explicit) {
    const hits = resolveExplicitBots(explicit, members);
    if (hits.length > 0) return hits.find((bot) => bot.enabled)?.id ?? null;
    return null;
  }
  const named = [...members].sort((a, b) => b.name.length - a.name.length).find(bot =>
    text.includes("@" + bot.name) || text.includes(bot.name + "负责")
  );
  if (named) return named.enabled ? named.id : null;
  const roles = [/测试|回归|QA/i, /前端|界面|UI/i, /后端|数据库|API/i, /文档|写作|文案/i, /设计|视觉/i, /运维|部署/i];
  for (const role of roles) {
    if (!role.test(text)) continue;
    const match = enabled.find(bot => role.test(bot.name + " " + (bot.persona ?? "")));
    if (match) return match.id;
  }
  return enabled[0]?.id ?? null;
}

const DEFAULT_DELIVERABLES = "与目标对应的实际成果及变更说明";
const DEFAULT_ACCEPTANCE = "逐项核对工作内容，提供可复核的验证步骤和结果";

/** 解析 Bot 回复中的 ```dispatch ... ``` 结构化派活清单（支持单条或多人并行）。 */
export function extractStructuredDispatchPlans(content: string, context: DiscussionContext): GroupBoardPlan[] {
  const results: GroupBoardPlan[] = [];
  const matches = [...content.matchAll(DISPATCH_BLOCK_RE)];
  if (matches.length === 0) return results;

  for (const match of matches) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      continue;
    }
    const rawItems = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { tasks?: unknown }).tasks)
        ? (parsed as { tasks: unknown[] }).tasks
        : parsed && typeof parsed === "object"
          ? [parsed]
          : [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const pickStr = (...keys: string[]) => {
        for (const key of keys) {
          if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
        }
        return "";
      };
      const goal = pickStr("goal", "title", "task");
      const work = pickStr("work", "instruction", "details", "description") || goal;
      if (!goal || work.length < 2) continue;
      const deliverables = pickStr("deliverables", "deliverable", "output") || DEFAULT_DELIVERABLES;
      const acceptanceCriteria = pickStr("acceptanceCriteria", "acceptance", "verification") || DEFAULT_ACCEPTANCE;
      const explicitBot = pickStr("bot", "botId", "suggestedBotId", "assignee", "member");
      const rawDeps = Array.isArray(obj.dependsOn)
        ? obj.dependsOn.filter((d): d is string => typeof d === "string").join(",")
        : pickStr("dependsOn");
      const validated = GroupBoardPlanSchema.safeParse({
        goal,
        work,
        deliverables,
        acceptanceCriteria,
        suggestedBotId: suggestBot(explicitBot || undefined, `${goal}\n${work}`, context.members),
        dependsOn: resolveDependencies(rawDeps, context.tasks)
      });
      if (validated.success) results.push(validated.data);
    }
  }
  return results;
}

/** 识别多成员分工列表（如 `- @前端主程：重构输入区` / `1. 后端主程负责：修复接口`）。 */
function extractPerMemberPlans(body: string, context: DiscussionContext): GroupBoardPlan[] {
  const sortedMembers = [...context.members].filter((m) => m.name).sort((a, b) => b.name.length - a.name.length);
  if (sortedMembers.length < 2) return [];
  const escaped = sortedMembers.map((m) => m.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const lineRe = new RegExp(
    `^\\s*(?:(?:[-*•]|\\d+[.、)])\\s*)?@?(${escaped.join("|")})(?:\\s*(?:负责|处理|执行|来))?\\s*[：:]\\s*(.+)$`,
    "u"
  );
  const plans: GroupBoardPlan[] = [];
  const seenBots = new Set<string>();
  for (const rawLine of body.split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/\*\*|[【】`]/g, "").trim();
    const m = lineRe.exec(cleanLine);
    if (!m) continue;
    const member = sortedMembers.find((bot) => bot.name === m[1]);
    const taskText = m[2].trim().replace(/[。；;]+$/, "");
    if (!member || !member.enabled || seenBots.has(member.id) || taskText.length < 4 || !action.test(taskText)) continue;
    seenBots.add(member.id);
    const goal = taskText.split(/[，,。；;]/)[0]?.trim() || taskText;
    const validated = GroupBoardPlanSchema.safeParse({
      goal: goal.slice(0, 120),
      work: taskText,
      deliverables: DEFAULT_DELIVERABLES,
      acceptanceCriteria: DEFAULT_ACCEPTANCE,
      suggestedBotId: member.id,
      dependsOn: []
    });
    if (validated.success) plans.push(validated.data);
  }
  return plans.length >= 2 ? plans : [];
}

/** 只读最终文本，不解析思考流、引用或示例代码。机器人需要给出明确结论或结构化派活块。 */
export function extractGroupConclusion(
  content: string,
  context: DiscussionContext,
  fromBot = false,
  options?: { userConfirmedExecution?: boolean }
): GroupBoardPlan | null {
  const structured = extractStructuredDispatchPlans(content, context);
  if (structured.length > 0 && allowsGroupConclusion(plain(content))) return structured[0];

  const text = plain(content);
  const marker = decision.exec(text);
  const body = marker ? text.slice(marker.index + marker[0].length).trim() : text;
  if (!allowsGroupConclusion(body) || (!fromBot && !allowsGroupConclusion(text))) return null;
  const { intro, values } = splitFields(body);
  const userConfirmed = options?.userConfirmedExecution === true;
  if (!marker && !userConfirmed && !(values.goal && values.work && (values.deliverables || values.acceptanceCriteria))) return null;
  if (fromBot && !values.deliverables && !values.acceptanceCriteria && !marker && !userConfirmed) return null;
  const work = values.work || intro || values.goal || "";
  const goal = values.goal || intro.split(/[。\n；;]/)[0] || work.split(/[。\n；;]/)[0];
  if (!goal || work.length < 3 || /^(?:建议|考虑|也许|可能|可以先|可选|比如)/.test(work)) return null;
  if (!action.test(goal + " " + work) && !(values.work && values.deliverables && values.acceptanceCriteria)) return null;
  const plan = GroupBoardPlanSchema.safeParse({
    goal, work,
    deliverables: values.deliverables || DEFAULT_DELIVERABLES,
    acceptanceCriteria: values.acceptanceCriteria || DEFAULT_ACCEPTANCE,
    suggestedBotId: suggestBot(values.suggestedBotId, text, context.members),
    dependsOn: resolveDependencies(values.dependsOn || "", context.tasks)
  });
  return plan.success ? plan.data : null;
}

/**
 * 提取一轮回复中所有可自动派活的任务（支持 1 到多位成员并行派活）：
 * 1. 优先读取 ```dispatch ... ``` 结构化块；
 * 2. 其次识别多成员分工列表（每位成员一条独立任务）；
 * 3. 最后走单条结论提取（若建议执行机器人点了多位成员，则展开为并行任务）。
 */
export function extractGroupDispatchPlans(
  content: string,
  context: DiscussionContext,
  fromBot = false,
  options?: { userConfirmedExecution?: boolean }
): GroupBoardPlan[] {
  const text = plain(content);
  if (!allowsGroupConclusion(text)) return [];

  const structured = extractStructuredDispatchPlans(content, context);
  if (structured.length > 0) return structured;

  // 若回复显式给出了 A/B/C/D 备选方案块且没有 dispatch 块，说明正等待用户点选方案，不抢先自动派活
  if (OPTIONS_BLOCK_RE.test(content)) {
    OPTIONS_BLOCK_RE.lastIndex = 0;
    return [];
  }

  const marker = decision.exec(text);
  const body = marker ? text.slice(marker.index + marker[0].length).trim() : text;
  if (marker || options?.userConfirmedExecution) {
    const perMember = extractPerMemberPlans(body, context);
    if (perMember.length >= 2) return perMember;
  }

  const single = extractGroupConclusion(content, context, fromBot, options);
  if (!single) return [];

  // 单个结论若显式指定了多位成员（例如「建议执行机器人：前端、后端」），自动展开并行派活
  const { values } = splitFields(body);
  if (values.suggestedBotId) {
    const multi = resolveExplicitBots(values.suggestedBotId, context.members).filter((m) => m.enabled);
    if (multi.length >= 2) {
      return multi.map((member) => ({ ...single, suggestedBotId: member.id }));
    }
  }
  return [single];
}

/** 明确指定的字段覆盖旧值，其余意见作为补充要求进入可编辑草稿。 */
export function reviseGroupPlan(plan: GroupBoardPlan, suggestion: string, context: DiscussionContext): GroupBoardPlan {
  const { intro, values } = splitFields(plain(suggestion));
  const { suggestedBotId, dependsOn, ...changes } = values;
  const next = { ...plan, ...changes };
  if (intro) next.work += "\n补充要求：" + intro;
  if (suggestedBotId) next.suggestedBotId = suggestBot(suggestedBotId, "", context.members);
  if (dependsOn) next.dependsOn = resolveDependencies(dependsOn, context.tasks);
  return GroupBoardPlanSchema.parse(next);
}

export function groupPlanInstruction(plan: GroupBoardPlan): string {
  return [
    "任务目标：" + plan.goal, "具体工作：" + plan.work, "交付物：" + plan.deliverables, "验收要求：" + plan.acceptanceCriteria,
    ...(plan.dependsOn.length ? ["前置任务：" + plan.dependsOn.join("、")] : [])
  ].join("\n");
}

export function groupMentions(members: readonly { name: string }[], content: string) {
  const names = [...new Set(members.map((bot) => bot.name).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return names.length
    ? new Set([...content.matchAll(new RegExp(
      `(?:^|[^a-zA-Z0-9_.+@-])[@＠][ \t]*(${names.join("|")})(?![\\p{L}\\p{N}_])`, "gu"
    ))].map((match) => match[1]))
    : new Set<string>();
}

/**
 * A single unaddressed message should not start one independent job per member.
 * Explicit mentions preserve collaboration; task-board workers claim distinct items.
 * Input member order is the group's default responder order.
 */
export function routeGroupTargets<T extends { id: string; name: string; enabled: boolean | number }>(
  members: readonly T[],
  content: string,
  mode: GroupSendInput["mode"],
  options: {
    replyBotId?: string;
    /** 界面一次性选中的目标成员；给出非空列表时以它为准，忽略正文里的 @ */
    targetIds?: readonly string[];
    busyIds?: ReadonlySet<string>;
    boardSlots?: number;
    boardItems?: readonly { status: string; assigneeBotId?: string | null }[];
    claimingIds?: ReadonlySet<string>;
  } = {}
): T[] {
  const mentionAll = mentionsAll(content);
  const mentions = groupMentions(members, content);
  const enabled = members.filter((bot) => bot.enabled);
  const explicit = options.targetIds?.length ? new Set(options.targetIds) : null;
  const targets = explicit
    ? enabled.filter((bot) => explicit.has(bot.id))
    : enabled.filter((bot) => mentionAll || !mentions.size || mentions.has(bot.name));
  if (mode === "board") {
    const idle = targets.filter(bot => !options.busyIds?.has(bot.id) && !options.claimingIds?.has(bot.id));
    const cap = Math.max(0, options.boardSlots ?? 0);
    if (!options.boardItems) return idle.slice(0, cap);
    // Reserve directed work first. A claimant covers at most one eligible item;
    // a busy/paused assignee is never silently replaced by a different member.
    const open = options.boardItems.filter(item => item.status === "open");
    const reserved = new Set(open.flatMap(item => item.assigneeBotId ? [item.assigneeBotId] : []));
    let free = open.filter(item => !item.assigneeBotId).length;
    for (const id of options.claimingIds ?? []) if (!reserved.has(id)) free--;
    const directed = idle.filter(bot => reserved.has(bot.id));
    const shared = idle.filter(bot => !reserved.has(bot.id)).slice(0, Math.max(0, free));
    return [...directed, ...shared].slice(0, cap);
  }
  if (explicit || mentionAll || mentions.size) return targets;
  const replyBot = targets.find((bot) => bot.id === options.replyBotId);
  return replyBot ? [replyBot] : targets.slice(0, 1);
}
