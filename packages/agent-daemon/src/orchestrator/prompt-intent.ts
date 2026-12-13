/**
 * 交互/澄清型需求识别。
 *
 * 有些 Skill 的产物不是代码，而是一轮「问题清单」：/grilling、/grill-me 这类访谈式 Skill
 * 明确要求「问一轮 → 等用户回答 → 再问下一轮」。任务执行链默认把需求拆成多节点 DAG 并
 * 一口气跑完，后续节点拿不到用户答案，模型只能自问自答或直接开工，交互就失效了。
 *
 * 这里用保守的文本特征（必须同时出现「召唤 Skill 头」和交互语义）把这类需求固定成单节点，
 * 让本轮在「输出问题、结束」处收口，用户回答后再走 follow-up 续跑。
 */

const SUMMONED_SKILL_HEADER = "【用户通过 / 显式召唤的 Skill";

const INTERACTIVE_SKILL_RE = new RegExp(
  [
    "wait for the user",
    "wait for the user's answers",
    "interview the user",
    "ask the user",
    "relentlessly",
    "\\bfrontier\\b",
    "等待用户回答",
    "等待用户",
    "向用户提问",
    "访谈",
    "盘问",
    "grilling",
    "grill-me"
  ].join("|"),
  "i"
);

export function isInteractiveClarificationPrompt(prompt: string): boolean {
  if (!prompt.includes(SUMMONED_SKILL_HEADER)) return false;
  return INTERACTIVE_SKILL_RE.test(prompt);
}

export const INTERACTIVE_CLARIFICATION_CONSTRAINT =
  "【交互约束（覆盖上述技能的默认流程）】本轮只做两件事：1) 先用可用工具补齐提问所需的事实；" +
  "2) 输出本轮完整的问题清单（每个问题编号、给选项与推荐答案），然后结束本轮并等待用户回答。" +
  "禁止自行假设用户答案，禁止在本轮开始实现或修改代码；用户回答会作为下一轮指令续跑同一任务。";
