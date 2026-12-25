import { planDocuments } from "../documents/document-intent.js";

/** 每轮只根据当前真实输入和本轮显式选中的 Skill 决定路由，历史消息只供参考。 */
export type TaskTurnIntent = "default" | "clarify" | "edit" | "resume_edit";

const SUMMONED_SKILL_HEADER = "【用户通过 / 显式召唤的 Skill";

export function isInteractiveClarificationPrompt(skillBlock: string): boolean {
  if (!skillBlock.trimStart().startsWith(SUMMONED_SKILL_HEADER)) return false;
  const spec = skillBlock.split(/【(?:任务指令|初始需求|本轮新指令)/, 1)[0];
  // 普通技能也可能提到 ask the user（例如遇到危险操作先确认），不能据此禁止整个任务执行。
  return /^### Skill: \/(?:grill-me|grilling)(?:[（\s]|$)|\binterview the user\b|\bwait for the user['’]s answers?\b|等待用户回答|(?:访谈|盘问)用户/im.test(spec);
}

const READ_ONLY = /(?:不要|不许|不能|无需|不需要|禁止|不得|先不|暂不|不用|别|仅供|只需|只做|仅做).{0,12}(?:修改|改动|更改|写入|实现|代码|执行|动手|改|写)|(?:只|仅)(?:做|进行|给|输出)?(?:分析|审查|审计|评审|核查|核对|定位|排查|解释|讨论|建议|方案|计划|看看|提问)|只读(?:核查|核对|审查|审计|排查|验收|检查)|\b(?:do not|don't|without)\s+(?:modify|edit|change|implement|write)\b|\b(?:review|explain|analy[sz]e|plan|read)[ -]only\b/i;
const PROPOSAL_NOUN_RE = /(?:修改|修复|实现|重构|优化|改造|改动|补丁)(?:建议|方案|思路|计划|报告|清单|说明)/g;
const QUESTION = /^(?:(?:请问|如何|怎么|为什么|能否解释)|(?:what|how|why)\b)/i;

// The editor wraps a single file instruction with negative constraints ("不要顺带
// 重构无关代码") and possibly a code sample. Neither is the user's intent.
function inlineEditRequest(input: string): string | undefined {
  const match = /^请在当前项目里直接修改文件：[^\n]+\n\n修改要求：\n([\s\S]*?)\n\n(?:下面是当前选中的第 \d+-\d+ 行，作为改动范围的参考：|执行约束：)/u.exec(input.trim());
  return match?.[1].trim();
}

/**
 * Auto-routing is an allow-list, not a shorter-prompt = easier-task heuristic.
 * The original prompt and all tools/approval checks still reach the executor.
 */
export function isDirectTask(input: string, intent: TaskTurnIntent): boolean {
  const rewrite = inlineEditRequest(input);
  const request = rewrite ?? input.trim();
  if (!request || request.length > 220 || /[\n；;、]|\b(?:and|then|multiple|all|entire|restructure|migrate|deploy|release|commit|push|agent[s]?|parallel|plan|audit|refactor)\b|(?:两件|多[个项步端]|全部|所有|整个|全[局面]|整体|先.+再|然后|以及|同时|分别|并[且行发]|协[同作]|分工|规划|计划|重构|迁移|部署|发布|提交|推送|审计|安全|鉴权|权限|删除)/iu.test(request)) return false;
  if (rewrite !== undefined) return intent === "edit";
  const sentence = request.replace(/^(?:请帮我|请|麻烦|帮我)\s*/u, "");
  if (intent === "edit") {
    // A named file and a small local change, not an unbounded implementation.
    const files = sentence.match(/[\w./-]+\.[a-z][a-z0-9]{0,8}\b/gi);
    return files?.length === 1 && /^(?:修改|修复|更改|调整|优化|改[为成]|fix\b|edit\b|modify\b|change\b)/iu.test(sentence);
  }
  return intent === "default"
    && !/(?:改动|修复|修改|更改|实现|增加|新增|写入|执行|运行|优化|构建|生成|\b(?:edit|modify|fix|build|run|implement|create|generate|update|write)\b)/iu.test(sentence)
    && /^(?:解释|说明|分析一下|查看|查找|找出|列出|概括|总结|翻译|怎么|为什么|如何|什么是|请问|what\b|why\b|how\b|explain\b|show\b|list\b|find\b|summari[sz]e\b|describe\b|translate\b)/iu.test(sentence);
}

/** Conservative evidence requirement for the user request, never for injected history or model text. */
export function requiresWorkspaceChangeEvidence(prompt: string): boolean {
  const rewrite = inlineEditRequest(prompt);
  if (rewrite !== undefined) return Boolean(rewrite && !READ_ONLY.test(rewrite) && !QUESTION.test(rewrite));
  if (isInteractiveClarificationPrompt(prompt) || READ_ONLY.test(prompt) || QUESTION.test(prompt.trim())) return false;
  // 剥离“修复建议 / 补丁方案 / 优化方案”等名词短语，避免把纯诊断/审计/出方案任务误判为必须改文件。
  // "编写项目设计文档" targets the local deliverable, not a source change.
  // Keep every independent edit verb for mixed implementation + document requests.
  const request = prompt.replace(PROPOSAL_NOUN_RE, "");
  const normalized = request.includes("编写") && planDocuments(request)
    ? request.replace(/编写(?=[^，。；\n]{0,40}(?:文档|说明|指南|手册|报告|方案|纪要|PRD|PDF|Word|PPT|Markdown))/giu, "")
    : request;
  const action = /(修改|修复|实现|重构|新增|编写|完善|改造|解决|优化|改代码|写代码|改成|改为|打通|落地|\b(?:fix|implement|refactor|patch|modify|edit|build|add)\b)/i;
  const scope = /(代码|源码|程序|项目|工程|仓库|功能|组件|按钮|界面|页面|布局|弹窗|接口|记忆|菜单|面板|列表|架构|逻辑|链路|工具|模型|配置|设置|bug|code|software|project|repo|feature|component|app|application|memory|tool|panel|modal)/i;
  return action.test(normalized) && scope.test(normalized);
}

// Short replies may select an earlier proposal. Never infer permission from an assistant message.
export function isDecisionReply(input: string): boolean {
  if (input.length > 160) return false;
  const reply = input.trim().replace(/[，。！,.!、？?/\s]+/g, "");
  return /^(?:好的?|行|可以|同意|确认|请|那就|嗯)?(?:全部|全都|都|就|直接)?(?:按照?|根据|采纳|用)(?:你的?|上述|上面|这个|这版)?(?:推荐|建议|方案|默认|说的)?(?:的?方案|选项|办)?(?:来|进行|去)?(?:开始|直接)?(?:动手)?(?:修改|执行|做|实施|实现|改代码|写代码|落地|推荐|吧)?$/.test(reply)
    || /^(?:请|现在|可以|那就|好的?|行|同意)?(?:直接|继续|立即|马上|赶紧|快)?(?:开始)?(?:动手|干吧)?(?:修改|执行|实施|实现|改代码|写代码|落地|改吧|做吧|吧)?$/.test(reply) && reply.length >= 2 && /(?:动手|修改|执行|实施|实现|改代码|写代码|落地|改吧|做吧|干吧)/.test(reply)
    || /^(?:开始动手|继续|继续做|继续执行|动手吧|goahead|proceed|implementit|doit|lgtm|soundsgood|yesproceed|use(?:all|your)?recommendations)$/i.test(reply)
    || /^(?:Q\d+(?:[a-z0-9]+|同意|推荐|选[a-z0-9]+))+$/i.test(reply)
    || /什么时候才?动手(?:改代码|实现|执行|修改)?/.test(reply);
}

export function resolveTurnIntent(prompt: string, skillBlock = "", previousInputs: string[] = []): TaskTurnIntent {
  if (isInteractiveClarificationPrompt(skillBlock)) return "clarify";
  const input = prompt.trim();
  if (inlineEditRequest(input) !== undefined) return requiresWorkspaceChangeEvidence(input) ? "edit" : "default";
  if (READ_ONLY.test(input) || QUESTION.test(input)) return "default";
  if (previousInputs.length && isDecisionReply(input)) {
    const goal = [...previousInputs].reverse().find((p) => !isDecisionReply(p));
    if (requiresWorkspaceChangeEvidence(input) || (goal && requiresWorkspaceChangeEvidence(goal))) return "resume_edit";
  }
  return requiresWorkspaceChangeEvidence(input) ? "edit" : "default";
}

export const INTERACTIVE_CLARIFICATION_CONSTRAINT =
  "【本轮访谈】先用可用的只读工具查证事实，只问影响决策且无法自行核实的问题。可用时调用 user.ask，给出简短选项和推荐理由，等待用户回答。" +
  "禁止自行假设用户答案，禁止在本轮开始实现或修改代码。已回答的问题不要重复。";

export const EXECUTION_GUIDE =
  "以本轮用户指令为准。沿用已确认的决定，不要重复征询同意。能从代码或工具查明的事实请自行核实。" +
  "在授权范围内完成要求的工作和验证，只有缺少无法自行获得且阻碍继续执行的信息时才提问。尊重只读要求、审批和权限限制。";

/**
 * 最终答复契约（对齐 Codex 对话规范）：最后一步的正文就是用户唯一看到的答案。
 * 刻意保持高信息密度，要求结论先行、篇幅匹配复杂度、避免冗余模板与客套。
 */
export const ANSWER_CONTRACT =
  "【最终答复】最后一条正文就是用户唯一看到的答案：" +
  "1) 结论先行、简洁直给，篇幅与问题复杂度匹配（简单问答或单点修改用 1-3 句或简短要点即可，复杂任务再分小节）；" +
  "2) 仅在确有代码改动或命令验证时简要说明改动点与真实结果，无改动或无风险时直接省略对应小节，不要套用固定报告模板；" +
  "3) 不要复述用户原话、不要罗列过程旁白/工具调用流水/整段文件源码、不要加寒暄开场或“如需继续请告诉我”等客套收尾；" +
  "4) 纯 Markdown，层级从 ## 起，不用 H1，不加 emoji 装饰，不出现节点 ID、step 序号、事件名或系统横幅。";

/** 按本轮意图生成简洁完成要求：问答/分析直给结论，不强塞“改动/验证/风险”模板。 */
export function buildNodeCompletionRequirement(intent: TaskTurnIntent | undefined): string {
  const scope = intent === "edit" || intent === "resume_edit"
    ? "【完成要求】完成后简明交代实际改动与验证结果，仅在确有未解风险或限制时提及，不要填充空小节或声称调用过不可用的工具。"
    : "【完成要求】直接准确回答当前问题或给出分析结论，不要强行附加「改动摘要/验证结果/剩余风险」等空洞小节，不要声称调用过不可用的工具。";
  return `${scope}${EXECUTION_GUIDE}\n${ANSWER_CONTRACT}`;
}
