/**
 * Facade over the unified `src/intent/` kernel plus prompt-level answer &
 * execution contracts. All intent classification, negative constraints, and
 * orchestration routing live in `src/intent/` as the single source of truth.
 */

export {
  analyzeTurnIntent,
  decideOrchestration,
  isDecisionReply,
  isDirectTask,
  isInteractiveClarificationPrompt,
  requiresWorkspaceChangeEvidence,
  resolveTurnIntent,
  type IntentComplexity,
  type OrchestrationStrategy,
  type TaskTurnIntent,
  type TurnIntentInput,
  type TurnIntentSnapshot
} from "../intent/index.js";

import type { TaskTurnIntent } from "../intent/index.js";

export const INTERACTIVE_CLARIFICATION_CONSTRAINT =
  "【本轮访谈】先用可用的只读工具查证事实，只问影响决策且无法自行核实的问题。可用时调用 user.ask，给出简短选项和推荐理由，等待用户回答。" +
  "禁止自行假设用户答案，禁止在本轮开始实现或修改代码。已回答的问题不要重复。";

export const EXECUTION_GUIDE =
  "按本轮指令和已确认的决定执行并验证，遵守只读、审批和权限限制。自行查证，仅在关键信息无法取得时提问。";

/** A coordinator already owns review and subsequent dispatch. Do not prompt each worker for another start. */
export const GROUP_STEP_DELIVERY =
  EXECUTION_GUIDE + "仅交付本步结果、真实验证证据和剩余阻塞。后续步骤和验收由总控推进，不要再问是否开始或输出阶段选项。";

/** Keep interactive follow-ups compact so they leave room for actual evidence on small models. */
export const ANSWER_CONTRACT =
  "【最终答复】结论先行，简单任务用一至三句。标题从 ## 起，省去复述、流水账、整段源码、内部编号、横幅、表情和客套。末尾另起一行附隐藏注释，勿用代码块。\n" +
  "<!-- ocira:next\n" +
  "{\"stage\":{\"title\":\"成果\",\"completed\":[\"已完成项\"],\"remaining\":\"待办\",\"paused\":false},\"question\":\"下一步问题\",\"nextSteps\":[{\"label\":\"简短按钮\",\"prompt\":\"具体指令\",\"kind\":\"continue\"}]}\n" +
  "-->\n" +
  "建议 2-4 项，推荐在前。kind 选 continue、verify、question 或 explore。短问答可省略 stage，改动或多阶段须填 completed。暂停时填 paused 和 remaining，首选继续。需决策用 user.ask 附 completed、remaining。";

/** 按本轮意图生成简洁完成要求：问答/分析直给结论，不强塞“改动/验证/风险”模板。 */
export function buildNodeCompletionRequirement(intent: TaskTurnIntent | undefined, textOnly = false): string {
  // A text-only turn must be able to honor a literal output format without
  // competing instructions for headings or workflow suggestions.
  if (textOnly) return "【最终答复】严格按照用户指定的内容、格式和行数直接作答。不要额外添加标题、注释或后续建议。";
  const scope = intent === "edit" || intent === "resume_edit"
    ? "简述实际改动与验证结果，有风险才说明。不要填充空小节或虚报工具调用。"
    : "直答问题，不要强行附加空小节或虚报工具调用。";
  return `${scope}${EXECUTION_GUIDE}\n${ANSWER_CONTRACT}`;
}
