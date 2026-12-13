/** 每轮只根据当前真实输入和本轮显式选中的 Skill 决定路由，历史消息只供参考。 */
export type TaskTurnIntent = "default" | "clarify" | "edit" | "resume_edit";

const SUMMONED_SKILL_HEADER = "【用户通过 / 显式召唤的 Skill";

export function isInteractiveClarificationPrompt(skillBlock: string): boolean {
  if (!skillBlock.trimStart().startsWith(SUMMONED_SKILL_HEADER)) return false;
  const spec = skillBlock.split(/【(?:任务指令|初始需求|本轮新指令)/, 1)[0];
  // 普通技能也可能提到 ask the user（例如遇到危险操作先确认），不能据此禁止整个任务执行。
  return /^### Skill: \/(?:grill-me|grilling)(?:[（\s]|$)|\binterview the user\b|\bwait for the user['’]s answers?\b|等待用户回答|(?:访谈|盘问)用户/im.test(spec);
}

const READ_ONLY = /(?:不要|不许|不能|无需|不需要|禁止|不得|先不|暂不|不用|别|仅供|只需|只做|仅做).{0,12}(?:修改|改动|更改|写入|实现|代码|执行|动手|改|写)|(?:只|仅)(?:做|进行|给|输出)?(?:分析|审查|评审|解释|讨论|建议|方案|计划|看看|提问)|\b(?:do not|don't|without)\s+(?:modify|edit|change|implement|write)\b|\b(?:review|explain|analy[sz]e|plan|read)[ -]only\b/i;
const QUESTION = /^(?:(?:请问|如何|怎么|为什么|能否解释)|(?:what|how|why)\b)/i;

/** Conservative evidence requirement for the user request, never for injected history or model text. */
export function requiresWorkspaceChangeEvidence(prompt: string): boolean {
  if (isInteractiveClarificationPrompt(prompt) || READ_ONLY.test(prompt) || QUESTION.test(prompt.trim())) return false;
  const action = /(修改|修复|实现|重构|新增|编写|完善|改造|解决|优化|改代码|写代码|改成|改为|打通|落地|fix|implement|refactor|patch|modify|edit|build|add)/i;
  const scope = /(代码|源码|程序|项目|工程|仓库|功能|组件|按钮|界面|页面|布局|弹窗|接口|记忆|菜单|面板|列表|架构|逻辑|链路|工具|模型|配置|设置|bug|code|software|project|repo|feature|component|app|application|memory|tool|panel|modal)/i;
  return action.test(prompt) && scope.test(prompt);
}

// Short replies may select an earlier proposal. Never infer permission from an assistant message.
function isDecisionReply(input: string): boolean {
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
  if (READ_ONLY.test(input) || QUESTION.test(input)) return "default";
  if (previousInputs.length && isDecisionReply(input)) {
    const goal = [...previousInputs].reverse().find((p) => !isDecisionReply(p));
    if (requiresWorkspaceChangeEvidence(input) || (goal && requiresWorkspaceChangeEvidence(goal))) return "resume_edit";
  }
  return requiresWorkspaceChangeEvidence(input) ? "edit" : "default";
}

export const INTERACTIVE_CLARIFICATION_CONSTRAINT =
  "【本轮访谈】先用可用的只读工具查证事实，只问影响决策且无法自行核实的问题，给出推荐答案并等待用户回答。" +
  "禁止自行假设用户答案，禁止在本轮开始实现或修改代码。已回答的问题不要重复。";

export const EXECUTION_GUIDE =
  "以本轮用户指令为准。沿用已确认的决定，不要重复征询同意。能从代码或工具查明的事实请自行核实。" +
  "在授权范围内完成要求的工作和验证，只有缺少无法自行获得且阻碍继续执行的信息时才提问。尊重只读要求、审批和权限限制。";
