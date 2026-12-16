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
  content: string;
  mode?: "chat" | "task" | "board";
  replyToId?: number;
  skillIds?: string[];
  /** 同一次发送重试必须沿用此值。 */
  requestId?: string;
}

export interface GroupSendResult {
  groupId: string;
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

const decision = /(?:^|[。！\n，,])\s*(?:(?:我们|大家|那就|现在)\s*)?(?:(?:最终|讨论|会议|任务|明确|达成的)?结论|(?:最终|一致)?决定|已达成一致|达成共识|最终方案|确定方案|就这么定了?|定稿|确认执行|行动项|决定如下|decision|action items?)(?:如下)?\s*[：:,，。!！\s-]*/i;
const action = /实现|开发|修复|解决|优化|新增|添加|补充|补齐|补上|完成|修改|更新|调整|重构|迁移|接入|改[成为造]|编写|写[一出好份个]|整理|交付|输出|生成|制作|设计|搭建|创建|上线|发布|部署|验证|测试|回归|检查|审查|排查|分析|调研|移除|删除|支持|替换|适配|集成|构建|提供|导出|提交|落地|推进|\b(?:implement|build|add|fix|write|test|update|deliver|deploy|create|remove|refactor)\b/i;
const tentative = /[？?]|(?:暂不|先不|不再|不要|别|无需|不用|禁止|取消|暂停)(?:自动)?(?:建单|创建任务|执行|下发|派发|做|改|开发|实现|动手|落实)|尚未确定|没有结论|未达成|还没定|待讨论|待确认|仅讨论|只[是做]?讨论|如果|假如|是否|要不要|可以考虑|建议先讨论|纯属举例|举个例子|例如[：:]|\b(?:maybe|what if|do not|don't)\b/i;

/** 只把查询进度的短句当作查询，避免把“实现进度查询功能”误判为查询。 */
export function isGroupProgressQuery(content: string): boolean {
  const text = content.replace(/@[^\s，,。]+/g, "").trim().replace(/[？?！!。]+$/, "");
  return /^(?:(?:请|帮我|麻烦|看下|看看|查一下|查看|查询|汇报|同步|说下|告诉我|现在|目前|当前|一下|这个|那个|刚才的|群里|所有|各个|你们|的|任务板|任务|项目|工作|执行|开发|整体|最新|\s)*)(?:进度|进展|状态|完成情况|执行情况|做到哪|到哪一步|怎么样了|完成了吗|做好了吗|做完了吗|还有哪些任务)(?:如何|怎么样|怎样|到哪|到哪一步|多少|是什么|呢|了|吗|啊|呀|一下|最新情况|\s)*$/u.test(text)
    || /^(?:.{1,64}(?:进度如何|进展如何|进度怎么样了?|处理得怎么样了|做到哪一步了|做完了吗|完成了吗|有进展吗)|(?:status|progress)(?: update)?)$/i.test(text);
}

export function allowsGroupConclusion(content: string): boolean {
  return !tentative.test(content) && !isGroupProgressQuery(content);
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

function suggestBot(explicit: string | undefined, text: string, members: Member[]) {
  const enabled = members.filter(bot => bot.enabled);
  const named = [...members].sort((a, b) => b.name.length - a.name.length).find(bot =>
    explicit ? [bot.name, bot.id].includes(explicit.replace(/^@/, "").trim()) : text.includes("@" + bot.name) || text.includes(bot.name + "负责")
  );
  if (named || explicit) return named?.enabled ? named.id : null;
  const roles = [/测试|回归|QA/i, /前端|界面|UI/i, /后端|数据库|API/i, /文档|写作|文案/i, /设计|视觉/i, /运维|部署/i];
  for (const role of roles) {
    if (!role.test(text)) continue;
    const match = enabled.find(bot => role.test(bot.name + " " + (bot.persona ?? "")));
    if (match) return match.id;
  }
  return enabled[0]?.id ?? null;
}

/** 只读最终文本，不解析思考流、引用或示例代码。机器人需要给出可核对的交付或验收项。 */
export function extractGroupConclusion(content: string, context: DiscussionContext, fromBot = false): GroupBoardPlan | null {
  const text = plain(content);
  const marker = decision.exec(text);
  const body = marker ? text.slice(marker.index + marker[0].length).trim() : text;
  if (!allowsGroupConclusion(body) || (!fromBot && !allowsGroupConclusion(text))) return null;
  const { intro, values } = splitFields(body);
  if (!marker && !(values.goal && values.work && (values.deliverables || values.acceptanceCriteria))) return null;
  if (fromBot && !values.deliverables && !values.acceptanceCriteria) return null;
  const work = values.work || intro || values.goal || "";
  const goal = values.goal || intro.split(/[。\n；;]/)[0] || work.split(/[。\n；;]/)[0];
  if (!goal || work.length < 3 || /^(?:建议|考虑|也许|可能|可以先|可选|比如)/.test(work)) return null;
  if (!action.test(goal + " " + work) && !(values.work && values.deliverables && values.acceptanceCriteria)) return null;
  const plan = GroupBoardPlanSchema.safeParse({
    goal, work,
    deliverables: values.deliverables || "与目标对应的实际成果及变更说明",
    acceptanceCriteria: values.acceptanceCriteria || "逐项核对工作内容，提供可复核的验证步骤和结果",
    suggestedBotId: suggestBot(values.suggestedBotId, text, context.members),
    dependsOn: resolveDependencies(values.dependsOn || "", context.tasks)
  });
  return plan.success ? plan.data : null;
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
    busyIds?: ReadonlySet<string>;
    boardSlots?: number;
    boardItems?: readonly { status: string; assigneeBotId?: string | null }[];
    claimingIds?: ReadonlySet<string>;
  } = {}
): T[] {
  const mentionAll = /(?:^|[^a-zA-Z0-9_.+@-])@(?:all|全体成员|全体)(?![\p{L}\p{N}_])/iu.test(content);
  const names = [...new Set(members.map((bot) => bot.name).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const mentions = names.length
    ? new Set([...content.matchAll(new RegExp(
      `(?:^|[^a-zA-Z0-9_.+@-])@(${names.join("|")})(?![\\p{L}\\p{N}_])`, "gu"
    ))].map((match) => match[1]))
    : new Set<string>();

  const enabled = members.filter((bot) => bot.enabled);
  const targets = enabled.filter((bot) => mentionAll || !mentions.size || mentions.has(bot.name));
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
  if (mentionAll || mentions.size) return targets;
  const replyBot = targets.find((bot) => bot.id === options.replyBotId);
  return replyBot ? [replyBot] : targets.slice(0, 1);
}
