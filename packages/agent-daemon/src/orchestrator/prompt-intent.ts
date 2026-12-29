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
  "以本轮用户指令为准。沿用已确认的决定，不要重复征询同意。能从代码或工具查明的事实请自行核实。" +
  "在授权范围内完成要求的工作和验证，只有缺少无法自行获得且阻碍继续执行的信息时才提问。尊重只读要求、审批和权限限制。";

/**
 * 最终答复契约（对齐 Codex 对话规范）：最后一步的正文就是用户唯一看到的答案。
 * 刻意保持高信息密度，要求结论先行、篇幅匹配复杂度、避免冗余模板与客套，
 * 并在末尾附带机器可解析的阶段完成摘要与下一步问题提示（由宿主剥离并渲染为交互卡片）。
 */
export const ANSWER_CONTRACT =
  "【最终答复】最后一条正文就是用户唯一看到的答案：" +
  "1) 结论先行、简洁直给，篇幅与问题复杂度匹配（简单问答或单点修改用 1-3 句或简短要点即可，复杂任务再分小节）；" +
  "2) 仅在确有代码改动或命令验证时简要说明改动点与真实结果，无改动或无风险时直接省略对应小节，不要套用固定报告模板；" +
  "3) 不要复述用户原话、不要罗列过程旁白/工具调用流水/整段文件源码、不要加寒暄开场或“如需继续请告诉我”等客套收尾；" +
  "4) 纯 Markdown，层级从 ## 起，不用 H1，不加 emoji 装饰，不出现节点 ID、step 序号、事件名或系统横幅；" +
  "5) 【阶段摘要与下一步提示】在正文完全结束后，另起一行输出隐藏元信息块（系统会自动剥离并展示为阶段进度与可点击下一步提示，不得放在代码块内，其后不要再写正文）：\n" +
  "<!-- ocira:next\n" +
  "{\"stage\":{\"title\":\"本阶段一句话成果\",\"completed\":[\"已完成项1\",\"已完成项2\"],\"remaining\":\"后续待做（有剩余阶段时填，无则省略）\",\"paused\":false},\"question\":\"简短的下一步引导问题\",\"nextSteps\":[{\"label\":\"简短按钮文案\",\"prompt\":\"点击后发送给你的完整具体指令\",\"kind\":\"continue|verify|question|explore\"}]}\n" +
  "-->\n" +
  "其中 nextSteps 提供 2-4 条紧扣当前完成内容的上下文下一步建议或问题（第 1 条优先为最合理的下一步推进）；纯短问答可省略 stage，有代码改动或多阶段任务务必填写 stage.completed；复杂多阶段任务完成一个自然里程碑阶段后，可将 stage.paused 设为 true、写清 stage.remaining 并在 nextSteps 首项给出“继续下一阶段：…”；若进入下一阶段前必须由用户拍板方向，请改用 user.ask 暂停并填写 completed 与 remaining。";

/** 按本轮意图生成简洁完成要求：问答/分析直给结论，不强塞“改动/验证/风险”模板。 */
export function buildNodeCompletionRequirement(intent: TaskTurnIntent | undefined): string {
  const scope = intent === "edit" || intent === "resume_edit"
    ? "【完成要求】完成后简明交代实际改动与验证结果，仅在确有未解风险或限制时提及，不要填充空小节或声称调用过不可用的工具。"
    : "【完成要求】直接准确回答当前问题或给出分析结论，不要强行附加「改动摘要/验证结果/剩余风险」等空洞小节，不要声称调用过不可用的工具。";
  return `${scope}${EXECUTION_GUIDE}\n${ANSWER_CONTRACT}`;
}
